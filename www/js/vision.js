/* ============================================================
   vision.js — 高级扫描算法（对标扫描全能王核心链路）
   1. 光照校正：消除阴影/渐变，恢复均匀亮度
   2. Canny 边缘 + 形态学闭合：复杂背景鲁棒
   3. 多候选四边形 + 边缘覆盖度评分：精准文档检测
   4. Sauvola 局部自适应二值化：保留细节，去除阴影
   5. OCR 预处理：放大 300DPI + 去偏斜 + 二值化
   加载后覆盖 Core.enhance / Core.autoDetectCorners
   ============================================================ */
const Vision = (() => {
  'use strict';

  /* ---------- 基础：盒式模糊（三次近似高斯） ---------- */
  function boxBlur(src, w, h, r) {
    if (r < 1) return new Float32Array(src);
    let cur = new Float32Array(src);
    const tmp = new Float32Array(src.length);
    for (let pass = 0; pass < 3; pass++) {
      for (let y = 0; y < h; y++) {
        const row = y * w;
        let sum = 0;
        for (let k = -r; k <= r; k++) sum += cur[row + Math.max(0, Math.min(w - 1, k))];
        for (let x = 0; x < w; x++) {
          tmp[row + x] = sum / (2 * r + 1);
          sum += cur[row + Math.max(0, Math.min(w - 1, x + r + 1))]
               - cur[row + Math.max(0, Math.min(w - 1, x - r))];
        }
      }
      for (let x = 0; x < w; x++) {
        let sum = 0;
        for (let k = -r; k <= r; k++) sum += tmp[Math.max(0, Math.min(h - 1, k)) * w + x];
        for (let y = 0; y < h; y++) {
          cur[y * w + x] = sum / (2 * r + 1);
          sum += tmp[Math.max(0, Math.min(h - 1, y + r + 1)) * w + x]
               - tmp[Math.max(0, Math.min(h - 1, y - r)) * w + x];
        }
      }
    }
    return cur;
  }

  function toGray(src, w, h) {
    const g = new Float32Array(w * h);
    for (let i = 0, p = 0; i < g.length; i++, p += 4) {
      g[i] = src[p] * 0.299 + src[p + 1] * 0.587 + src[p + 2] * 0.114;
    }
    return g;
  }

  /* ---------- 光照校正 ---------- */
  function correctIllumination(gray, w, h, strength = 1) {
    const r = Math.max(5, Math.round(Math.min(w, h) / 12));
    const bg = boxBlur(gray, w, h, r);
    let meanBg = 0;
    for (let i = 0; i < bg.length; i++) meanBg += bg[i];
    meanBg /= bg.length;
    const out = new Float32Array(gray.length);
    for (let i = 0; i < gray.length; i++) {
      const corrected = gray[i] / Math.max(35, bg[i]) * meanBg;
      out[i] = Math.max(0, Math.min(255, gray[i] + (corrected - gray[i]) * strength));
    }
    return out;
  }

  /* ---------- 积分图 ---------- */
  function integral(src, w, h) {
    const ii = new Float64Array((w + 1) * (h + 1));
    for (let y = 1; y <= h; y++) {
      let rs = 0;
      for (let x = 1; x <= w; x++) {
        rs += src[(y - 1) * w + (x - 1)];
        ii[y * (w + 1) + x] = ii[(y - 1) * (w + 1) + x] + rs;
      }
    }
    return ii;
  }
  function rectSum(ii, iw, x0, y0, x1, y1) {
    return ii[y1 * iw + x1] - ii[y0 * iw + x1] - ii[y1 * iw + x0] + ii[y0 * iw + x0];
  }

  /* ---------- Sauvola 局部自适应二值化 ---------- */
  function sauvola(gray, w, h, win = 25, k = 0.18, R = 128) {
    const ii = integral(gray, w, h);
    const sq = new Float64Array(gray.length);
    for (let i = 0; i < gray.length; i++) sq[i] = gray[i] * gray[i];
    const ii2 = integral(sq, w, h);
    const out = new Uint8ClampedArray(gray.length);
    const half = win >> 1, iw = w + 1;
    for (let y = 0; y < h; y++) {
      const y0 = Math.max(0, y - half), y1 = Math.min(h - 1, y + half);
      for (let x = 0; x < w; x++) {
        const x0 = Math.max(0, x - half), x1 = Math.min(w - 1, x + half);
        const n = (y1 - y0 + 1) * (x1 - x0 + 1);
        const sum = rectSum(ii, iw, x0, y0, x1 + 1, y1 + 1);
        const sum2 = rectSum(ii2, iw, x0, y0, x1 + 1, y1 + 1);
        const mean = sum / n;
        const std = Math.sqrt(Math.max(0, sum2 / n - mean * mean));
        const th = mean * (1 + k * (std / R - 1));
        out[y * w + x] = gray[y * w + x] >= th ? 255 : 0;
      }
    }
    return out;
  }

  /* ---------- Canny 边缘检测 ---------- */
  function canny(gray, w, h, lowRatio = 0.07, highRatio = 0.18) {
    const blur = boxBlur(gray, w, h, 1);
    const mag = new Float32Array(w * h);
    const dir = new Uint8Array(w * h);
    let maxMag = 0;
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        const gx = -blur[i - w - 1] - 2 * blur[i - 1] - blur[i + w - 1]
                 + blur[i - w + 1] + 2 * blur[i + 1] + blur[i + w + 1];
        const gy = -blur[i - w - 1] - 2 * blur[i - w] - blur[i - w + 1]
                 + blur[i + w - 1] + 2 * blur[i + w] + blur[i + w + 1];
        const m = Math.hypot(gx, gy);
        mag[i] = m;
        if (m > maxMag) maxMag = m;
        const a = Math.atan2(gy, gx);
        dir[i] = (a >= -Math.PI / 8 && a < Math.PI / 8) ? 0
               : (a >= Math.PI / 8 && a < 3 * Math.PI / 8) ? 1
               : (a >= 3 * Math.PI / 8 || a < -3 * Math.PI / 8) ? 2 : 3;
      }
    }
    const high = maxMag * highRatio, low = maxMag * lowRatio;
    const strong = new Uint8Array(w * h), weak = new Uint8Array(w * h);
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x, m = mag[i];
        if (m < low) continue;
        const d = dir[i];
        let a, b;
        if (d === 0) { a = mag[i - 1]; b = mag[i + 1]; }
        else if (d === 1) { a = mag[i - w + 1]; b = mag[i + w - 1]; }
        else if (d === 2) { a = mag[i - w]; b = mag[i + w]; }
        else { a = mag[i - w - 1]; b = mag[i + w + 1]; }
        if (m < a || m < b) continue;
        if (m >= high) strong[i] = 1; else weak[i] = 1;
      }
    }
    const out = new Uint8Array(w * h), stack = [];
    for (let i = 0; i < strong.length; i++) if (strong[i]) { out[i] = 1; stack.push(i); }
    while (stack.length) {
      const i = stack.pop(), x = i % w, y = (i / w) | 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
        const ni = ny * w + nx;
        if (weak[ni] && !out[ni]) { out[ni] = 1; stack.push(ni); }
      }
    }
    return out;
  }

  function morphClose(bin, w, h, r) {
    const dil = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let on = 0;
      for (let dy = -r; dy <= r && !on; dy++) for (let dx = -r; dx <= r; dx++) {
        const ny = y + dy, nx = x + dx;
        if (ny >= 0 && nx >= 0 && ny < h && nx < w && bin[ny * w + nx]) { on = 1; break; }
      }
      dil[y * w + x] = on;
    }
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let on = 1;
      for (let dy = -r; dy <= r && on; dy++) for (let dx = -r; dx <= r; dx++) {
        const ny = y + dy, nx = x + dx;
        if (ny >= 0 && nx >= 0 && ny < h && nx < w && !dil[ny * w + nx]) { on = 0; break; }
      }
      out[y * w + x] = on;
    }
    return out;
  }

  /* ---------- 轮廓法：Otsu 分割 → 最大连通域 → 近似多边形 ---------- */
  function detectByContour(gray, w, h) {
    // Otsu 阈值
    const hist = new Uint32Array(256);
    for (let i = 0; i < gray.length; i++) hist[gray[i] | 0]++;
    let total = 0, sum = 0;
    for (let t = 0; t < 256; t++) { total += hist[t]; sum += t * hist[t]; }
    let sumB = 0, wB = 0, maxVar = -1, otsu = -1;
    for (let t = 0; t < 256; t++) {
      wB += hist[t];
      if (!wB) continue;
      const wF = total - wB;
      if (!wF) break;
      sumB += t * hist[t];
      const mB = sumB / wB, mF = (sum - sumB) / wF;
      const between = wB * wF * (mB - mF) * (mB - mF);
      if (between > maxVar) { maxVar = between; otsu = t; }
    }
    if (otsu < 0) return null;
    // 判断文档是亮还是暗（比较中心与四角均值）
    let center = 0, cn = 0, corner = 0, kn = 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const v = gray[y * w + x];
      if (x > w * .3 && x < w * .7 && y > h * .3 && y < h * .7) { center += v; cn++; }
      else if ((x < w * .08 || x > w * .92) && (y < h * .08 || y > h * .92)) { corner += v; kn++; }
    }
    const brightDoc = (center / Math.max(1, cn)) > (corner / Math.max(1, kn));
    const bin = new Uint8Array(w * h);
    for (let i = 0; i < bin.length; i++) {
      bin[i] = brightDoc ? (gray[i] >= otsu ? 1 : 0) : (gray[i] <= otsu ? 1 : 0);
    }
    // 形态学闭运算连接断裂边缘
    const closed = morphClose(bin, w, h, 2);
    // 连通域标记（4 邻域），取最大面积
    const visited = new Uint8Array(w * h);
    let best = null, bestSize = 0;
    const stack = new Int32Array(w * h);
    for (let seed = 0; seed < closed.length; seed++) {
      if (!closed[seed] || visited[seed]) continue;
      let sp = 0, size = 0, minX = w, maxX = 0, minY = h, maxY = 0;
      stack[sp++] = seed; visited[seed] = 1;
      const pts = [];
      while (sp) {
        const p = stack[--sp]; size++;
        const px = p % w, py = (p / w) | 0;
        pts.push([px, py]);
        if (px < minX) minX = px; if (px > maxX) maxX = px;
        if (py < minY) minY = py; if (py > maxY) maxY = py;
        if (px > 0 && closed[p - 1] && !visited[p - 1]) { visited[p - 1] = 1; stack[sp++] = p - 1; }
        if (px < w - 1 && closed[p + 1] && !visited[p + 1]) { visited[p + 1] = 1; stack[sp++] = p + 1; }
        if (py > 0 && closed[p - w] && !visited[p - w]) { visited[p - w] = 1; stack[sp++] = p - w; }
        if (py < h - 1 && closed[p + w] && !visited[p + w]) { visited[p + w] = 1; stack[sp++] = p + w; }
      }
      const bw = maxX - minX, bh = maxY - minY;
      const fill = size / Math.max(1, bw * bh);
      if (size > bestSize && size > w * h * 0.12 && fill > 0.45) {
        bestSize = size;
        best = { pts, minX, maxX, minY, maxY, bw, bh };
      }
    }
    if (!best) return null;
    const { pts, minX, maxX, minY, maxY } = best;
    // 用凸包四个极点近似四边形
    const hull = convexHull(pts);
    if (hull.length < 3) return null;
    const c = { x: (minX + maxX) / 2, y: (minY + maxY) / 2 };
    let tl, tr, br, bl;
    let dTL = Infinity, dTR = -Infinity, dBR = -Infinity, dBL = Infinity;
    for (const p of hull) {
      const dx = p.x - c.x, dy = p.y - c.y;
      // TL: dx+dy 最小; BR: dx+dy 最大; TR: dx-dy 最大; BL: dx-dy 最小
      if (dx + dy < dTL) { dTL = dx + dy; tl = p; }
      if (dx - dy > dTR) { dTR = dx - dy; tr = p; }
      if (dx + dy > dBR) { dBR = dx + dy; br = p; }
      if (dx - dy < dBL) { dBL = dx - dy; bl = p; }
    }
    if (!tl || !tr || !br || !bl) return null;
    const quad = [tl, tr, br, bl];
    const area = Math.abs(
      quad[0].x * quad[1].y - quad[1].x * quad[0].y +
      quad[1].x * quad[2].y - quad[2].x * quad[1].y +
      quad[2].x * quad[3].y - quad[3].x * quad[2].y +
      quad[3].x * quad[0].y - quad[0].x * quad[3].y
    ) / 2;
    if (area < w * h * 0.15) return null;
    return quad;
  }

  /** Andrew monotone chain 凸包 */
  function convexHull(points) {
    if (points.length < 3) return points.map(p => ({ x: p[0], y: p[1] }));
    const pts = points.map(p => ({ x: p[0], y: p[1] })).sort((a, b) => a.x - b.x || a.y - b.y);
    const cross = (o, a, b) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
    const lower = [];
    for (const p of pts) {
      while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
      lower.push(p);
    }
    const upper = [];
    for (let i = pts.length - 1; i >= 0; i--) {
      const p = pts[i];
      while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
      upper.push(p);
    }
    lower.pop(); upper.pop();
    return lower.concat(upper);
  }

  /* ---------- 文档四边形检测 ---------- */
  function detectQuad(canvas) {
    const W = canvas.width, H = canvas.height;
    const scale = Math.min(1, 480 / Math.max(W, H));
    const w = Math.max(12, Math.round(W * scale)), h = Math.max(12, Math.round(H * scale));
    const small = document.createElement('canvas');
    small.width = w; small.height = h;
    const ctx = small.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(canvas, 0, 0, w, h);
    const raw = toGray(ctx.getImageData(0, 0, w, h).data, w, h);

    // 优先：轮廓包围盒法（对高对比度文档最鲁棒）
    const contourQuad = detectByContour(raw, w, h);
    if (contourQuad) {
      detectQuad._debug = { method: 'contour', w, h };
      return contourQuad.map(p => ({
        x: Math.max(0, Math.min(W, p.x / scale)),
        y: Math.max(0, Math.min(H, p.y / scale))
      }));
    }
    // 边缘检测使用原始灰度：光照校正会抹平文档与背景的边界对比度
    const edges = morphClose(canny(raw, w, h), w, h, 1);

    const pts = [];
    for (let y = 2; y < h - 2; y += 2)
      for (let x = 2; x < w - 2; x += 2)
        if (edges[y * w + x]) pts.push([x, y]);
    if (pts.length < 30) return Core.fullFrame(W, H);

    const diag = Math.ceil(Math.hypot(w, h)), rhoN = diag * 2 + 1;
    const dbg = { w, h, pts: pts.length };
    const NT = 360; // 0.5° 分辨率
    const acc = new Uint16Array(NT * rhoN);
    const cos = new Float32Array(NT), sin = new Float32Array(NT);
    for (let t = 0; t < NT; t++) {
      const a = t * Math.PI / NT;
      cos[t] = Math.cos(a);
      sin[t] = Math.sin(a);
    }
    for (const [x, y] of pts) {
      for (let t = 0; t < NT; t++) {
        const rho = Math.round(x * cos[t] + y * sin[t] + diag);
        if (rho >= 0 && rho < rhoN) acc[t * rhoN + rho]++;
      }
    }

    function topLines(thetas, count, gap) {
      const found = [];
      for (let k = 0; k < count; k++) {
        let best = -1, bt = -1, br = -1;
        for (const t of thetas) {
          for (let r = 0; r < rhoN; r++) {
            if (found.some(f => Math.abs(f.t - t) <= 6 && Math.abs(f.r - (r - diag)) < gap)) continue;
            const v = acc[t * rhoN + r];
            if (v > best) { best = v; bt = t; br = r; }
          }
        }
        if (bt < 0 || best < Math.max(12, pts.length * 0.025)) break;
        found.push({ t: bt, r: br - diag, votes: best });
      }
      return found;
    }

    // NT=360：索引 t 对应角度 t*0.5°。竖直边→t≈0/360，水平边→t≈180
    const vLines = topLines([...Array(31).keys()].concat([...Array(31).keys()].map(i => 329 + i)), 4, Math.round(w * 0.12));
    const hLines = topLines([...Array(81).keys()].map(i => 140 + i), 4, Math.round(h * 0.12));
    dbg.vLines = vLines; dbg.hLines = hLines;
    detectQuad._debug = dbg;
    if (vLines.length < 2 || hLines.length < 2) return Core.fullFrame(W, H);

    function intersect(l1, l2) {
      const t1 = l1.t * Math.PI / NT, t2 = l2.t * Math.PI / NT;
      const det = Math.sin(t2 - t1);
      if (Math.abs(det) < 1e-4) return null;
      return {
        x: (l1.r * Math.sin(t2) - l2.r * Math.sin(t1)) / det,
        y: (Math.cos(t1) * l2.r - Math.cos(t2) * l1.r) / det
      };
    }
    function area(q) {
      return Math.abs(q[0].x * q[1].y - q[1].x * q[0].y + q[1].x * q[2].y - q[2].x * q[1].y
                    + q[2].x * q[3].y - q[3].x * q[2].y + q[3].x * q[0].y - q[0].x * q[3].y) / 2;
    }
    function convex(q) {
      let sign = 0;
      for (let i = 0; i < 4; i++) {
        const a = q[i], b = q[(i + 1) % 4], c = q[(i + 2) % 4];
        const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
        if (Math.abs(cross) < 1e-6) continue;
        const s = cross > 0 ? 1 : -1;
        if (sign && s !== sign) return false;
        sign = s;
      }
      return true;
    }
    function coverage(q) {
      let hit = 0, total = 0;
      for (let e = 0; e < 4; e++) {
        const a = q[e], b = q[(e + 1) % 4];
        const len = Math.hypot(b.x - a.x, b.y - a.y);
        const steps = Math.min(70, Math.max(12, Math.floor(len / 3)));
        for (let s = 0; s <= steps; s++) {
          const t = s / steps;
          const x = Math.round(a.x + (b.x - a.x) * t);
          const y = Math.round(a.y + (b.y - a.y) * t);
          total++;
          let foundEdge = false;
          for (let dy = -2; dy <= 2 && !foundEdge; dy++) for (let dx = -2; dx <= 2; dx++) {
            const nx = x + dx, ny = y + dy;
            if (nx >= 0 && ny >= 0 && nx < w && ny < h && edges[ny * w + nx]) { foundEdge = true; break; }
          }
          if (foundEdge) hit++;
        }
      }
      return total ? hit / total : 0;
    }

    let bestQuad = null, bestScore = -1;
    for (const v1 of vLines) for (const v2 of vLines) {
      if (v1 === v2 || Math.abs(v1.r - v2.r) < w * 0.15) continue;
      for (const h1 of hLines) for (const h2 of hLines) {
        if (h1 === h2 || Math.abs(h1.r - h2.r) < h * 0.15) continue;
        const q = [intersect(v1, h1), intersect(v2, h1), intersect(v2, h2), intersect(v1, h2)];
        if (q.some(p => !p)) continue;
        if (q.some(p => p.x < -10 || p.y < -10 || p.x > w + 10 || p.y > h + 10)) continue;
        if (!convex(q)) continue;
        const a = area(q);
        const ratio = a / (w * h);
        if (ratio < 0.2 || ratio > 1.08) continue;
        const cov = coverage(q);
        const edgeW = Math.hypot(q[1].x - q[0].x, q[1].y - q[0].y);
        const edgeH = Math.hypot(q[3].x - q[0].x, q[3].y - q[0].y);
        const ar = edgeW / Math.max(1, edgeH);
        const arScore = ar > 0.3 && ar < 3.2 ? 1 : 0.5;
        const areaScore = ratio > 0.3 && ratio < 0.98 ? 1 : 0.7;
        const score = cov * 0.62 + areaScore * 0.22 + arScore * 0.16;
        if (score > bestScore) { bestScore = score; bestQuad = q; }
      }
    }
    dbg.bestScore = bestScore; dbg.bestQuad = bestQuad;
    detectQuad._debug = dbg;
    if (!bestQuad || bestScore < 0.42) return Core.fullFrame(W, H);
    return bestQuad.map(p => ({
      x: Math.max(0, Math.min(W, p.x / scale)),
      y: Math.max(0, Math.min(H, p.y / scale))
    }));
  }

  /* ---------- 图像增强（覆盖 Core.enhance） ---------- */
  function enhance(canvas, mode = 'auto') {
    const out = document.createElement('canvas');
    out.width = canvas.width; out.height = canvas.height;
    const ctx = out.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(canvas, 0, 0);
    const { width: w, height: h } = out;
    const id = ctx.getImageData(0, 0, w, h);
    const data = id.data;

    if (mode === 'color') {
      // 白平衡 + 局部对比度
      let rs = 0, gs = 0, bs = 0;
      for (let i = 0; i < data.length; i += 4) { rs += data[i]; gs += data[i + 1]; bs += data[i + 2]; }
      const n = data.length / 4;
      const ar = (rs + gs + bs) / (3 * n);
      const gains = [ar / Math.max(1, rs / n), ar / Math.max(1, gs / n), ar / Math.max(1, bs / n)];
      for (let i = 0; i < data.length; i += 4) {
        for (let c = 0; c < 3; c++) data[i + c] = Math.max(0, Math.min(255, data[i + c] * Math.min(1.6, gains[c])));
      }
      ctx.putImageData(id, 0, 0);
      return out;
    }

    const gray = toGray(data, w, h);
    const flat = correctIllumination(gray, w, h, mode === 'bw' ? 1 : 0.85);

    if (mode === 'bw') {
      const win = Math.max(15, Math.min(51, Math.round(Math.min(w, h) / 40) | 1));
      const bin = sauvola(flat, w, h, win, 0.2, 128);
      for (let i = 0, p = 0; i < bin.length; i++, p += 4) {
        data[p] = data[p + 1] = data[p + 2] = bin[i];
      }
      ctx.putImageData(id, 0, 0);
      return out;
    }

    // auto / gray：光照校正 + 百分比拉伸 + 轻度锐化
    let lo = 255, hi = 0;
    const sampleStep = Math.max(1, Math.floor(flat.length / 60000));
    const vals = [];
    for (let i = 0; i < flat.length; i += sampleStep) vals.push(flat[i]);
    vals.sort((a, b) => a - b);
    lo = vals[Math.floor(vals.length * 0.008)];
    hi = vals[Math.floor(vals.length * 0.992)];
    const range = Math.max(1, hi - lo);
    for (let i = 0, p = 0; i < flat.length; i++, p += 4) {
      const v = Math.max(0, Math.min(255, Math.round((flat[i] - lo) * 255 / range)));
      data[p] = data[p + 1] = data[p + 2] = v;
    }
    ctx.putImageData(id, 0, 0);
    if (mode === 'auto') {
      const sharp = ctx.getImageData(0, 0, w, h);
      ctx.putImageData(unsharp(sharp, w, h, 0.32), 0, 0);
    }
    return out;
  }

  function unsharp(id, w, h, amount) {
    const g = toGray(id.data, w, h);
    const blur = boxBlur(g, w, h, 1);
    const d = id.data;
    for (let i = 0, p = 0; i < g.length; i++, p += 4) {
      const delta = (g[i] - blur[i]) * amount;
      for (let c = 0; c < 3; c++) d[p + c] = Math.max(0, Math.min(255, d[p + c] + delta));
    }
    return id;
  }

  /* ---------- OCR 预处理：300DPI 等效 + 去偏斜 + 二值化 ---------- */
  function prepareForOcr(canvas) {
    const targetW = Math.min(2600, Math.max(1600, canvas.width));
    const scale = targetW / canvas.width;
    let c = canvas;
    if (scale > 1.01) {
      c = document.createElement('canvas');
      c.width = targetW; c.height = Math.round(canvas.height * scale);
      const cx = c.getContext('2d', { willReadFrequently: true });
      cx.imageSmoothingQuality = 'high';
      cx.drawImage(canvas, 0, 0, c.width, c.height);
    }
    const w = c.width, h = c.height;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    const id = ctx.getImageData(0, 0, w, h);
    const gray = toGray(id.data, w, h);
    const flat = correctIllumination(gray, w, h, 1);
    const smallW = Math.min(900, w);
    const sScale = smallW / w;
    const smallH = Math.round(h * sScale);
    const smallFlat = new Float32Array(smallW * smallH);
    for (let y = 0; y < smallH; y++) for (let x = 0; x < smallW; x++) {
      smallFlat[y * smallW + x] = flat[Math.min(h - 1, (y / sScale) | 0) * w + Math.min(w - 1, (x / sScale) | 0)];
    }
    const angle = estimateSkew(smallFlat, smallW, smallH);
    const appliedAngle = Math.abs(angle) > 0.35 ? angle : 0;
    if (appliedAngle) c = Core.rotateCanvas(c, appliedAngle);

    const cctx = c.getContext('2d', { willReadFrequently: true });
    const cid = cctx.getImageData(0, 0, c.width, c.height);
    const g2 = correctIllumination(toGray(cid.data, c.width, c.height), c.width, c.height, 1);
    const win = Math.max(21, Math.min(61, Math.round(Math.min(c.width, c.height) / 45) | 1));
    const bin = sauvola(g2, c.width, c.height, win, 0.22, 128);
    const border = Math.round(Math.min(c.width, c.height) * 0.02);
    const out = document.createElement('canvas');
    out.width = c.width + border * 2;
    out.height = c.height + border * 2;
    const octx = out.getContext('2d');
    octx.fillStyle = '#fff';
    octx.fillRect(0, 0, out.width, out.height);
    const tmp = document.createElement('canvas');
    tmp.width = c.width; tmp.height = c.height;
    const tid = tmp.getContext('2d').createImageData(c.width, c.height);
    for (let i = 0, p = 0; i < bin.length; i++, p += 4) {
      tid.data[p] = tid.data[p + 1] = tid.data[p + 2] = bin[i];
      tid.data[p + 3] = 255;
    }
    tmp.getContext('2d').putImageData(tid, 0, 0);
    octx.drawImage(tmp, border, border);
    // 记录逆变换参数，供 OCR 坐标映射回原始页面
    out._ocrTransform = { scale, border, angle: appliedAngle, cw: c.width, ch: c.height };
    return out;
  }

  /** 将 OCR 识别框坐标从预处理图映射回原始页面画布 */
  function mapBBoxBack(bbox, transform) {
    if (!transform) return { x0: bbox.x0, y0: bbox.y0, x1: bbox.x1, y1: bbox.y1 };
    const { scale, border, angle, cw, ch } = transform;
    let pts = [
      { x: bbox.x0 - border, y: bbox.y0 - border },
      { x: bbox.x1 - border, y: bbox.y1 - border }
    ];
    if (angle) {
      const rad = -angle * Math.PI / 180;
      const cx = cw / 2, cy = ch / 2;
      pts = pts.map(p => ({
        x: cx + (p.x - cx) * Math.cos(rad) - (p.y - cy) * Math.sin(rad),
        y: cy + (p.x - cx) * Math.sin(rad) + (p.y - cy) * Math.cos(rad)
      }));
    }
    const xs = pts.map(p => p.x / scale), ys = pts.map(p => p.y / scale);
    return {
      x0: Math.min(...xs), y0: Math.min(...ys),
      x1: Math.max(...xs), y1: Math.max(...ys)
    };
  }

  /** 基于投影剖面的偏斜角估计 */
  function estimateSkew(gray, w, h) {
    let bestAngle = 0, bestScore = -1;
    for (let deg = -8; deg <= 8; deg += 0.5) {
      const rad = deg * Math.PI / 180;
      const cos = Math.cos(rad), sin = Math.sin(rad);
      const bins = new Float32Array(h);
      for (let y = 0; y < h; y += 2) {
        for (let x = 0; x < w; x += 2) {
          const ry = Math.round(y * cos + x * sin);
          if (ry >= 0 && ry < h && gray[y * w + x] < 110) bins[ry]++;
        }
      }
      let score = 0;
      for (let y = 1; y < h - 1; y++) {
        const d = bins[y] - (bins[y - 1] + bins[y + 1]) / 2;
        if (d > 0) score += d * d;
      }
      if (score > bestScore) { bestScore = score; bestAngle = deg; }
    }
    return bestAngle;
  }

  /* ---------- 覆盖 Core ---------- */
  function install() {
    if (typeof Core === 'undefined') return;
    Core.enhance = enhance;
    Core.autoDetectCorners = detectQuad;
    Core.prepareForOcr = prepareForOcr;
    Core.mapBBoxBack = mapBBoxBack;
    Core.correctIllumination = (canvas, strength) => {
      const out = document.createElement('canvas');
      out.width = canvas.width; out.height = canvas.height;
      const ctx = out.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(canvas, 0, 0);
      const id = ctx.getImageData(0, 0, out.width, out.height);
      const g = correctIllumination(toGray(id.data, out.width, out.height), out.width, out.height, strength);
      for (let i = 0, p = 0; i < g.length; i++, p += 4) id.data[p] = id.data[p + 1] = id.data[p + 2] = g[i];
      ctx.putImageData(id, 0, 0);
      return out;
    };
  }
  install();

  return { enhance, detectQuad, prepareForOcr, estimateSkew, correctIllumination, boxBlur, canny, sauvola };
})();
