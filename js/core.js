/* ============================================================
   core.js — 工具函数 / IndexedDB 存储 / 图像增强 / 透视校正
   ============================================================ */
/* 全局共享状态（各模块共同读写） */
const APP_STATE = {
  langs: ['chi_sim', 'eng'],
  enhance: 'auto',
  autoCrop: true,
  dpi: 300,
  scanMode: 'document'
};

const Core = (() => {
  'use strict';

  /* ---------- 通用工具 ---------- */
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

  function formatBytes(bytes) {
    if (!bytes || bytes < 0) return '0 MB';
    if (bytes < 1024) return bytes + ' B';
    if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
    return (bytes / 1024 / 1024).toFixed(1) + ' MB';
  }

  function formatDate(ts) {
    const d = new Date(ts);
    const p = n => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  let toastTimer = null;
  function toast(msg, type = '') {
    const el = $('#toast');
    if (!el) return;
    el.textContent = msg;
    el.className = 'toast show ' + type;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.className = 'toast'; }, 2600);
  }

  function downloadBlob(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 3000);
  }

  /* ---------- IndexedDB ---------- */
  const DB_NAME = 'huisao_pdf_db';
  const DB_VER = 1;
  const STORE = 'documents';
  let dbPromise = null;

  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VER);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE)) {
          const store = db.createObjectStore(STORE, { keyPath: 'id' });
          store.createIndex('createdAt', 'createdAt');
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }

  async function tx(mode, fn) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const t = db.transaction(STORE, mode);
      const store = t.objectStore(STORE);
      let result;
      try { result = fn(store); } catch (e) { reject(e); return; }
      t.oncomplete = () => resolve(result && result.result !== undefined ? result.result : result);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error);
    });
  }

  const DB = {
    put: doc => tx('readwrite', s => s.put(doc)),
    get: id => tx('readonly', s => s.get(id)),
    all: () => tx('readonly', s => s.getAll()),
    delete: id => tx('readwrite', s => s.delete(id)),
    clear: () => tx('readwrite', s => s.clear())
  };

  /* ---------- 图像基础 ---------- */
  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('图片加载失败'));
      if (typeof src === 'string') img.src = src;
      else img.src = URL.createObjectURL(src);
    });
  }

  function fileToCanvas(file, maxDim = 2400) {
    return loadImage(file).then(img => {
      const scale = Math.min(1, maxDim / Math.max(img.width, img.height));
      const w = Math.round(img.width * scale), h = Math.round(img.height * scale);
      const c = document.createElement('canvas');
      c.width = w; c.height = h;
      c.getContext('2d', { willReadFrequently: true }).drawImage(img, 0, 0, w, h);
      return c;
    });
  }

  function canvasToBlob(canvas, type = 'image/jpeg', quality = 0.92) {
    return new Promise(resolve => canvas.toBlob(b => resolve(b), type, quality));
  }

  function canvasToDataURL(canvas, type = 'image/jpeg', quality = 0.72) {
    return canvas.toDataURL(type, quality);
  }

  function rotateCanvas(canvas, deg) {
    const rad = deg * Math.PI / 180;
    const c = document.createElement('canvas');
    const ctx = c.getContext('2d');
    const w = canvas.width, h = canvas.height;
    if (Math.abs(deg % 180) === 90) { c.width = h; c.height = w; }
    else { c.width = w; c.height = h; }
    ctx.translate(c.width / 2, c.height / 2);
    ctx.rotate(rad);
    ctx.drawImage(canvas, -w / 2, -h / 2);
    return c;
  }

  /* ---------- 图像增强 ---------- */
  function toGrayData(imageData) {
    const d = imageData.data, n = d.length / 4;
    const g = new Uint8ClampedArray(n);
    for (let i = 0; i < n; i++) {
      const p = i * 4;
      g[i] = Math.round(d[p] * 0.299 + d[p + 1] * 0.587 + d[p + 2] * 0.114);
    }
    return g;
  }

  function histogram(gray) {
    const hist = new Uint32Array(256);
    for (let i = 0; i < gray.length; i++) hist[gray[i]]++;
    return hist;
  }

  function otsuThreshold(gray) {
    const hist = histogram(gray);
    const total = gray.length;
    let sum = 0;
    for (let t = 1; t < 256; t++) sum += t * hist[t];
    let sumB = 0, wB = 0, maxVar = -1, best = 127;
    for (let t = 0; t < 256; t++) {
      wB += hist[t];
      if (wB === 0) continue;
      const wF = total - wB;
      if (wF === 0) break;
      sumB += t * hist[t];
      const mB = sumB / wB, mF = (sum - sumB) / wF;
      const between = wB * wF * (mB - mF) * (mB - mF);
      if (between > maxVar) { maxVar = between; best = t; }
    }
    return best;
  }

  function percentileValue(gray, p) {
    const hist = histogram(gray);
    const target = gray.length * p;
    let acc = 0;
    for (let i = 0; i < 256; i++) { acc += hist[i]; if (acc >= target) return i; }
    return 255;
  }

  function applySharpen(imageData, strength = 0.35) {
    const { width: w, height: h, data } = imageData;
    const src = new Uint8ClampedArray(data);
    const kernel = [0, -1, 0, -1, 5, -1, 0, -1, 0];
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        for (let c = 0; c < 3; c++) {
          let sum = 0;
          for (let ky = -1; ky <= 1; ky++) {
            for (let kx = -1; kx <= 1; kx++) {
              sum += src[((y + ky) * w + (x + kx)) * 4 + c] * kernel[(ky + 1) * 3 + kx + 1];
            }
          }
          const idx = (y * w + x) * 4 + c;
          data[idx] = Math.max(0, Math.min(255, src[idx] * (1 - strength) + sum * strength));
        }
      }
    }
    return imageData;
  }

  /** 按模式增强画布，返回新画布 */
  function enhance(canvas, mode = 'auto') {
    const out = document.createElement('canvas');
    out.width = canvas.width; out.height = canvas.height;
    const ctx = out.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(canvas, 0, 0);
    if (mode === 'color') return out;

    const id = ctx.getImageData(0, 0, out.width, out.height);
    const gray = toGrayData(id);

    if (mode === 'bw') {
      const th = otsuThreshold(gray);
      for (let i = 0; i < gray.length; i++) {
        const v = gray[i] >= th ? 255 : 0;
        const p = i * 4;
        id.data[p] = id.data[p + 1] = id.data[p + 2] = v;
      }
      ctx.putImageData(id, 0, 0);
      return out;
    }

    // auto / gray：直方图拉伸 + 轻度锐化
    const lo = percentileValue(gray, 0.01), hi = percentileValue(gray, 0.99);
    const range = Math.max(1, hi - lo);
    for (let i = 0; i < gray.length; i++) {
      let v = Math.round((gray[i] - lo) * 255 / range);
      v = Math.max(0, Math.min(255, v));
      const p = i * 4;
      id.data[p] = id.data[p + 1] = id.data[p + 2] = v;
    }
    ctx.putImageData(id, 0, 0);
    if (mode === 'auto') {
      const sharpened = ctx.getImageData(0, 0, out.width, out.height);
      ctx.putImageData(applySharpen(sharpened, 0.3), 0, 0);
    }
    return out;
  }

  /* ---------- 自动边缘检测（Hough 变换） ---------- */
  function autoDetectCorners(canvas) {
    const W = canvas.width, H = canvas.height;
    const scale = Math.min(1, 420 / Math.max(W, H));
    const w = Math.max(8, Math.round(W * scale)), h = Math.max(8, Math.round(H * scale));
    const small = document.createElement('canvas');
    small.width = w; small.height = h;
    const sctx = small.getContext('2d', { willReadFrequently: true });
    sctx.drawImage(canvas, 0, 0, w, h);
    const gray = toGrayData(sctx.getImageData(0, 0, w, h));

    // Sobel 梯度
    const mag = new Float32Array(w * h);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        const gx = -gray[i - w - 1] - 2 * gray[i - 1] - gray[i + w - 1]
                 + gray[i - w + 1] + 2 * gray[i + 1] + gray[i + w + 1];
        const gy = -gray[i - w - 1] - 2 * gray[i - w] - gray[i - w + 1]
                 + gray[i + w - 1] + 2 * gray[i + w] + gray[i + w + 1];
        mag[i] = Math.hypot(gx, gy);
      }
    }
    // 自适应阈值：取 82 分位
    const sorted = Array.from(mag).filter(v => v > 0).sort((a, b) => a - b);
    if (sorted.length < 50) return fullFrame(W, H);
    const th = sorted[Math.floor(sorted.length * 0.82)] * 0.6;
    const pts = [];
    for (let y = 1; y < h - 1; y += 2) {
      for (let x = 1; x < w - 1; x += 2) {
        if (mag[y * w + x] > th) pts.push([x, y]);
      }
    }
    if (pts.length < 30) return fullFrame(W, H);

    // Hough 累加器
    const diag = Math.ceil(Math.hypot(w, h));
    const rhoN = diag * 2 + 1;
    const acc = new Uint16Array(180 * rhoN);
    const cos = new Float32Array(180), sin = new Float32Array(180);
    for (let t = 0; t < 180; t++) {
      cos[t] = Math.cos(t * Math.PI / 180);
      sin[t] = Math.sin(t * Math.PI / 180);
    }
    for (const [x, y] of pts) {
      for (let t = 0; t < 180; t++) {
        const rho = Math.round(x * cos[t] + y * sin[t] + diag);
        if (rho >= 0 && rho < rhoN) acc[t * rhoN + rho]++;
      }
    }

    function peaks(thetas, count, minRhoGap) {
      const found = [];
      for (let k = 0; k < count; k++) {
        let best = -1, bt = -1, br = -1;
        for (const t of thetas) {
          for (let r = 0; r < rhoN; r++) {
            if (found.some(f => f.t === t && Math.abs(f.r - r) < minRhoGap)) continue;
            const v = acc[t * rhoN + r];
            if (v > best) { best = v; bt = t; br = r; }
          }
        }
        if (bt < 0 || best < Math.max(8, pts.length * 0.03)) break;
        found.push({ t: bt, r: br - diag, votes: best });
      }
      return found;
    }

    const vLines = peaks([...Array(16).keys()].concat([...Array(15).keys()].map(i => 165 + i)), 2, Math.round(w * 0.2));
    const hLines = peaks([...Array(31).keys()].map(i => 75 + i), 2, Math.round(h * 0.2));
    if (vLines.length < 2 || hLines.length < 2) return fullFrame(W, H);

    vLines.sort((a, b) => a.r - b.r);
    hLines.sort((a, b) => a.r - b.r);

    function intersect(l1, l2) {
      const t1 = l1.t * Math.PI / 180, t2 = l2.t * Math.PI / 180;
      const det = Math.sin(t2 - t1);
      if (Math.abs(det) < 1e-4) return null;
      return {
        x: (l1.r * Math.sin(t2) - l2.r * Math.sin(t1)) / det,
        y: (Math.cos(t1) * l2.r - Math.cos(t2) * l1.r) / det
      };
    }

    const c1 = intersect(vLines[0], hLines[0]);
    const c2 = intersect(vLines[1], hLines[0]);
    const c3 = intersect(vLines[1], hLines[1]);
    const c4 = intersect(vLines[0], hLines[1]);
    if (!c1 || !c2 || !c3 || !c4) return fullFrame(W, H);

    const quad = [c1, c2, c3, c4].map(p => ({
      x: Math.max(0, Math.min(W, p.x / scale)),
      y: Math.max(0, Math.min(H, p.y / scale))
    }));

    // 面积合理性检查（至少占画面 18%，顶点需形成凸四边形）
    const area = Math.abs(
      quad[0].x * quad[1].y - quad[1].x * quad[0].y +
      quad[1].x * quad[2].y - quad[2].x * quad[1].y +
      quad[2].x * quad[3].y - quad[3].x * quad[2].y +
      quad[3].x * quad[0].y - quad[0].x * quad[3].y
    ) / 2;
    if (area < W * H * 0.18 || area > W * H * 1.05) return fullFrame(W, H);
    return quad;
  }

  function fullFrame(W, H) {
    const m = Math.round(Math.min(W, H) * 0.02);
    return [
      { x: m, y: m }, { x: W - m, y: m },
      { x: W - m, y: H - m }, { x: m, y: H - m }
    ];
  }

  function dist(a, b) { return Math.hypot(a.x - b.x, a.y - b.y); }

  /* ---------- 透视变换 ---------- */
  function solveLinear(A, b) {
    const n = b.length;
    const M = A.map((row, i) => [...row, b[i]]);
    for (let col = 0; col < n; col++) {
      let pivot = col;
      for (let r = col + 1; r < n; r++) if (Math.abs(M[r][col]) > Math.abs(M[pivot][col])) pivot = r;
      if (Math.abs(M[pivot][col]) < 1e-10) return null;
      [M[col], M[pivot]] = [M[pivot], M[col]];
      const pv = M[col][col];
      for (let c = col; c <= n; c++) M[col][c] /= pv;
      for (let r = 0; r < n; r++) {
        if (r === col) continue;
        const f = M[r][col];
        if (!f) continue;
        for (let c = col; c <= n; c++) M[r][c] -= f * M[col][c];
      }
    }
    return M.map(row => row[n]);
  }

  function computeHomography(src, dst) {
    // 求 dst -> src 的映射，便于反向采样
    const A = [], b = [];
    for (let i = 0; i < 4; i++) {
      const { x, y } = dst[i];
      const { x: u, y: v } = src[i];
      A.push([x, y, 1, 0, 0, 0, -x * u, -y * u]); b.push(u);
      A.push([0, 0, 0, x, y, 1, -x * v, -y * v]); b.push(v);
    }
    const h = solveLinear(A, b);
    if (!h) return null;
    return [...h, 1];
  }

  function warpPerspective(canvas, quad, maxDim = 2600) {
    const srcCtx = canvas.getContext('2d', { willReadFrequently: true });
    const srcData = srcCtx.getImageData(0, 0, canvas.width, canvas.height);

    let W = Math.round(Math.max(dist(quad[0], quad[1]), dist(quad[3], quad[2])));
    let H = Math.round(Math.max(dist(quad[0], quad[3]), dist(quad[1], quad[2])));
    const cap = Math.min(1, maxDim / Math.max(W, H));
    W = Math.max(1, Math.round(W * cap));
    H = Math.max(1, Math.round(H * cap));

    const h = computeHomography(quad, [
      { x: 0, y: 0 }, { x: W - 1, y: 0 },
      { x: W - 1, y: H - 1 }, { x: 0, y: H - 1 }
    ]);
    if (!h) return canvas;

    const out = document.createElement('canvas');
    out.width = W; out.height = H;
    const octx = out.getContext('2d');
    const dst = octx.createImageData(W, H);
    const sw = canvas.width, sh = canvas.height;
    const sd = srcData.data, dd = dst.data;

    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const den = h[6] * x + h[7] * y + 1;
        const u = (h[0] * x + h[1] * y + h[2]) / den;
        const v = (h[3] * x + h[4] * y + h[5]) / den;
        const p = (y * W + x) * 4;
        if (u < 0 || v < 0 || u >= sw - 1 || v >= sh - 1) {
          dd[p] = dd[p + 1] = dd[p + 2] = 245; dd[p + 3] = 255;
          continue;
        }
        const x0 = u | 0, y0 = v | 0;
        const fx = u - x0, fy = v - y0;
        const i00 = (y0 * sw + x0) * 4, i10 = (y0 * sw + x0 + 1) * 4;
        const i01 = ((y0 + 1) * sw + x0) * 4, i11 = ((y0 + 1) * sw + x0 + 1) * 4;
        for (let c = 0; c < 3; c++) {
          const top = sd[i00 + c] * (1 - fx) + sd[i10 + c] * fx;
          const bot = sd[i01 + c] * (1 - fx) + sd[i11 + c] * fx;
          dd[p + c] = top * (1 - fy) + bot * fy;
        }
        dd[p + 3] = 255;
      }
    }
    octx.putImageData(dst, 0, 0);
    return out;
  }

  return {
    $, $$, uid, formatBytes, formatDate, toast, downloadBlob,
    openDB, DB, loadImage, fileToCanvas, canvasToBlob, canvasToDataURL,
    rotateCanvas, enhance, autoDetectCorners, warpPerspective,
    fullFrame, dist
  };
})();
