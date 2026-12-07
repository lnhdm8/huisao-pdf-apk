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
    // 稳健四边形：凸包 + 最大面积内接四边形（抗旋转，避免 dx±dy 极点法在斜放文档上错位）
    const hull = convexHull(pts);
    if (hull.length < 3) return null;
    const quad = orderQuad(hull);
    if (!quad) return null;
    const area = Math.abs(
      quad[0].x * quad[1].y - quad[1].x * quad[0].y +
      quad[1].x * quad[2].y - quad[2].x * quad[1].y +
      quad[2].x * quad[3].y - quad[3].x * quad[2].y +
      quad[3].x * quad[0].y - quad[0].x * quad[3].y
    ) / 2;
    if (area < w * h * 0.15) return null;
    return quad;
  }

  /** 多边形面积（顶点可任意顺序，取绝对值） */
  function polyArea(pts) {
    let a = 0;
    for (let i = 0; i < pts.length; i++) {
      const p = pts[i], q = pts[(i + 1) % pts.length];
      a += p.x * q.y - q.x * p.y;
    }
    return Math.abs(a) / 2;
  }

  /**
   * 从凸包点集选出一个几何正确的四边形，并按 TL → TR → BR → BL 排序。
   * 方法：枚举 4 点组合取最大面积 → 按质心极角排序 → 旋转使宽边朝上。
   * 面积最大保证四点恰好落在文档真实四角，而非边缘噪声点。
   */
  function orderQuad(hull) {
    const n = hull.length;
    if (n < 4) return null;
    let best = null, bestArea = -1;
    // 凸包点数通常很少，枚举 4 组合即可
    for (let i = 0; i < n - 3; i++)
      for (let j = i + 1; j < n - 2; j++)
        for (let k = j + 1; k < n - 1; k++)
          for (let l = k + 1; l < n; l++) {
            const q = [hull[i], hull[j], hull[k], hull[l]];
            const a = polyArea(q);
            if (a > bestArea) { bestArea = a; best = q; }
          }
    if (!best) return null;
    // 按质心极角排序（屏幕坐标 y 向下，极角递增即顺时针）
    const cx = best.reduce((s, p) => s + p.x, 0) / 4;
    const cy = best.reduce((s, p) => s + p.y, 0) / 4;
    let quad = best.slice().sort((a, b) =>
      Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx));
    // 极角排序（屏幕 y 向下、atan2 递增=顺时针）对竖版文档天然得到
    // TL(-135°)、TR(-45°)、BR(45°)、BL(135°) 顺序，无需旋转起点。
    // 只需校验绕向：确保 (TR-TL) × (BL-TL) > 0（屏幕系），否则反向。
    const cross = (quad[1].x - quad[0].x) * (quad[3].y - quad[0].y)
                - (quad[1].y - quad[0].y) * (quad[3].x - quad[0].x);
    if (cross < 0) quad = [quad[0], quad[3], quad[2], quad[1]];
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

  /* ---------- OCR 预处理：专业级清晰化 ----------
     流程：分辨率归一(200/300/400DPI) → 光照校正 → 中值去噪 →
     偏斜估计 → 扩展式旋正(不裁切) → 局部自适应二值化 → 白边留白 */
  function prepareForOcr(canvas, dpi = 300) {
    // A4 短边 210mm ≈ 8.27in；按 DPI 计算目标短边像素，长边按比例
    const mmShort = Math.min(canvas.width, canvas.height);
    const shortPx = Math.round(8.27 * dpi);
    const upScale = Math.min(2.4, Math.max(1, shortPx / Math.max(1, mmShort)));
    const targetLong = Math.min(4400, Math.round(Math.max(canvas.width, canvas.height) * upScale));
    const scale = targetLong / canvas.width;
    let c = canvas;
    if (scale > 1.01) {
      c = document.createElement('canvas');
      c.width = targetLong;
      c.height = Math.round(canvas.height * scale);
      const cx = c.getContext('2d', { willReadFrequently: true });
      cx.imageSmoothingEnabled = true;
      cx.imageSmoothingQuality = 'high';
      cx.drawImage(canvas, 0, 0, c.width, c.height);
    }
    const w = c.width, h = c.height;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    const id = ctx.getImageData(0, 0, w, h);
    let gray = toGray(id.data, w, h);
    // 中值去噪：去除椒盐噪点，保留笔画
    gray = medianFilter(gray, w, h);
    const flat = correctIllumination(gray, w, h, 1);

    const smallW = Math.min(900, w);
    const sScale = smallW / w;
    const smallH = Math.round(h * sScale);
    const smallFlat = new Float32Array(smallW * smallH);
    for (let y = 0; y < smallH; y++) for (let x = 0; x < smallW; x++) {
      smallFlat[y * smallW + x] = flat[Math.min(h - 1, (y / sScale) | 0) * w + Math.min(w - 1, (x / sScale) | 0)];
    }
    const angle = estimateSkew(smallFlat, smallW, smallH);
    const appliedAngle = Math.abs(angle) > 0.3 ? angle : 0;

    // 旋正后的画布（可能扩大），记录偏移用于还原坐标
    let rotated = c;
    let rotInfo = null;
    if (appliedAngle) {
      rotated = rotateExpand(c, -appliedAngle);
      rotInfo = rotated._rotate || null;
    }

    const rctx = rotated.getContext('2d', { willReadFrequently: true });
    const rid = rctx.getImageData(0, 0, rotated.width, rotated.height);
    const g2 = correctIllumination(medianFilter(toGray(rid.data, rotated.width, rotated.height), rotated.width, rotated.height),
                                   rotated.width, rotated.height, 1);
    // Sauvola 窗口随分辨率自适应：小窗口保留笔画细节
    const win = Math.max(17, Math.min(39, Math.round(Math.min(rotated.width, rotated.height) / 110) | 1));
    const bin = sauvola(g2, rotated.width, rotated.height, win, 0.16, 128);

    const border = Math.round(Math.min(rotated.width, rotated.height) * 0.025);
    const out = document.createElement('canvas');
    out.width = rotated.width + border * 2;
    out.height = rotated.height + border * 2;
    const octx = out.getContext('2d');
    octx.fillStyle = '#fff';
    octx.fillRect(0, 0, out.width, out.height);
    const tmp = document.createElement('canvas');
    tmp.width = rotated.width; tmp.height = rotated.height;
    const tid = tmp.getContext('2d').createImageData(rotated.width, rotated.height);
    for (let i = 0, p = 0; i < bin.length; i++, p += 4) {
      tid.data[p] = tid.data[p + 1] = tid.data[p + 2] = bin[i];
      tid.data[p + 3] = 255;
    }
    tmp.getContext('2d').putImageData(tid, 0, 0);
    octx.drawImage(tmp, border, border);
    // 记录逆变换参数，供 OCR 坐标映射回原始页面
    out._ocrTransform = {
      scale, border, angle: appliedAngle,
      cw: rotated.width, ch: rotated.height,
      rot: rotInfo, srcW: w, srcH: h
    };
    return out;
  }

  /** 3×3 中值滤波（Uint8/Float32 通用） */
  function medianFilter(src, w, h) {
    const out = new Float32Array(src.length);
    const win = new Float32Array(9);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        let n = 0;
        for (let dy = -1; dy <= 1; dy++) {
          const yy = Math.max(0, Math.min(h - 1, y + dy));
          for (let dx = -1; dx <= 1; dx++) {
            const xx = Math.max(0, Math.min(w - 1, x + dx));
            win[n++] = src[yy * w + xx];
          }
        }
        // 9 元素插入排序
        for (let i = 1; i < 9; i++) {
          const v = win[i];
          let j = i - 1;
          while (j >= 0 && win[j] > v) { win[j + 1] = win[j]; j--; }
          win[j + 1] = v;
        }
        out[y * w + x] = win[4];
      }
    }
    return out;
  }

  /** 将 OCR 识别框坐标从预处理图映射回原始页面画布（含扩展旋正逆变换） */
  function mapBBoxBack(bbox, transform) {
    if (!transform) return { x0: bbox.x0, y0: bbox.y0, x1: bbox.x1, y1: bbox.y1 };
    const { scale, border, angle, cw, ch, rot, srcW, srcH } = transform;
    let pts = [
      { x: bbox.x0 - border, y: bbox.y0 - border },
      { x: bbox.x1 - border, y: bbox.y1 - border }
    ];
    if (angle && rot) {
      // rotateExpand 以 rad=-angle 旋转；逆变换用 +angle，中心为扩展画布中心
      const rad = angle * Math.PI / 180;
      const cx = cw / 2, cy = ch / 2;
      const ox = (rot.w || srcW) / 2, oy = (rot.h || srcH) / 2;
      pts = pts.map(p => {
        const dx = p.x - cx, dy = p.y - cy;
        return {
          x: ox + dx * Math.cos(rad) - dy * Math.sin(rad),
          y: oy + dx * Math.sin(rad) + dy * Math.cos(rad)
        };
      });
    } else if (angle) {
      const rad = angle * Math.PI / 180;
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

  /* ========== 专业级：不变形透视校正 ==========
     关键：用几何平均 sqrt(上边×下边) 作为输出宽度，避免取 max 造成
     近大远 documents 被横向拉伸；可选吸附到标准纸张比例。
     插值使用 Catmull-Rom 双三次，文字边缘更清晰。 */
  function cubic(p0, p1, p2, p3, t) {
    return p1 + 0.5 * t * (p2 - p0 + t * (2 * p0 - 5 * p1 + 4 * p2 - p3 + t * (3 * (p1 - p2) + p3 - p0)));
  }
  function homography(src, dst) {
    const A = [], b = [];
    for (let i = 0; i < 4; i++) {
      const { x, y } = src[i], { x: u, y: v } = dst[i];
      A.push([x, y, 1, 0, 0, 0, -x * u, -y * u]); b.push(u);
      A.push([0, 0, 0, x, y, 1, -x * v, -y * v]); b.push(v);
    }
    // 高斯消元（带主元）
    const n = 8;
    const M = A.map((r, i) => [...r, b[i]]);
    for (let c = 0; c < n; c++) {
      let p = c;
      for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
      if (Math.abs(M[p][c]) < 1e-12) return null;
      [M[c], M[p]] = [M[p], M[c]];
      const inv = 1 / M[c][c];
      for (let k = c; k <= n; k++) M[c][k] *= inv;
      for (let r = 0; r < n; r++) {
        if (r === c) continue;
        const f = M[r][c];
        for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
      }
    }
    return [...M.map(r => r[n]), 1];
  }

  /** 不变形透视校正：quad 必须为 TL,TR,BR,BL */
  function warpPerspective(canvas, quad, maxDim = 2600, opts = {}) {
    const q = quad.map(p => ({ x: p.x, y: p.y }));
    const d01 = Math.hypot(q[1].x - q[0].x, q[1].y - q[0].y); // 上边
    const d32 = Math.hypot(q[2].x - q[3].x, q[2].y - q[3].y); // 下边
    const d03 = Math.hypot(q[3].x - q[0].x, q[3].y - q[0].y); // 左边
    const d12 = Math.hypot(q[2].x - q[1].x, q[2].y - q[1].y); // 右边
    // 几何平均是透视投影下真实矩形边长的无偏估计，杜绝近端拉伸
    let W = Math.max(1, Math.sqrt(Math.max(1, d01) * Math.max(1, d32)));
    let H = Math.max(1, Math.sqrt(Math.max(1, d03) * Math.max(1, d12)));

    // 纸张比例吸附：仅在偏差 < 6% 时吸附，避免误伤非标文档
    if (opts.snapRatio && opts.snapRatio > 0) {
      const target = opts.snapRatio;
      const ar = W / H;
      if (Math.abs(ar / target - 1) < 0.06) {
        if (ar > 1) H = W / target; else W = H * target;
      }
    }
    const cap = Math.min(1, maxDim / Math.max(W, H));
    W = Math.max(1, Math.round(W * cap));
    H = Math.max(1, Math.round(H * cap));

    const h = homography(q, [
      { x: 0, y: 0 }, { x: W - 1, y: 0 },
      { x: W - 1, y: H - 1 }, { x: 0, y: H - 1 }
    ]);
    if (!h) return canvas;

    const out = document.createElement('canvas');
    out.width = W; out.height = H;
    const octx = out.getContext('2d');
    const dst = octx.createImageData(W, H);
    const sw = canvas.width, sh = canvas.height;
    const sd = canvas.getContext('2d', { willReadFrequently: true })
                     .getImageData(0, 0, sw, sh).data;
    const dd = dst.data;
    const useCubic = opts.bicubic !== false;

    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const den = h[6] * x + h[7] * y + 1;
        const u = (h[0] * x + h[1] * y + h[2]) / den;
        const v = (h[3] * x + h[4] * y + h[5]) / den;
        const p = (y * W + x) * 4;
        if (u < 0 || v < 0 || u >= sw - 1 || v >= sh - 1) {
          dd[p] = dd[p + 1] = dd[p + 2] = 248; dd[p + 3] = 255;
          continue;
        }
        const x0 = u | 0, y0 = v | 0;
        const fx = u - x0, fy = v - y0;
        if (useCubic) {
          const xs = [x0 - 1, x0, x0 + 1, x0 + 2];
          const ys = [y0 - 1, y0, y0 + 1, y0 + 2];
          // Catmull-Rom 标准权重（t ∈ [0,1]）
          const cr = t => [
            -0.5 * t + t * t - 0.5 * t * t * t,
            1 - 2.5 * t * t + 1.5 * t * t * t,
            0.5 * t + 2 * t * t - 1.5 * t * t * t,
            -0.5 * t * t + 0.5 * t * t * t
          ];
          const wx = cr(fx), wy = cr(fy);
          const samp = [];
          for (let cy = 0; cy < 4; cy++) {
            const sy = Math.max(0, Math.min(sh - 1, ys[cy]));
            for (let cx = 0; cx < 4; cx++) {
              const sx = Math.max(0, Math.min(sw - 1, xs[cx]));
              samp.push((sy * sw + sx) * 4);
            }
          }
          for (let c = 0; c < 3; c++) {
            let sum = 0;
            for (let cy = 0; cy < 4; cy++) {
              let row = 0;
              for (let cx = 0; cx < 4; cx++) row += sd[samp[cy * 4 + cx] + c] * wx[cx];
              sum += row * wy[cy];
            }
            dd[p + c] = Math.max(0, Math.min(255, sum));
          }
        } else {
          const i00 = (y0 * sw + x0) * 4, i10 = (y0 * sw + x0 + 1) * 4;
          const i01 = ((y0 + 1) * sw + x0) * 4, i11 = ((y0 + 1) * sw + x0 + 1) * 4;
          for (let c = 0; c < 3; c++) {
            const top = sd[i00 + c] * (1 - fx) + sd[i10 + c] * fx;
            const bot = sd[i01 + c] * (1 - fx) + sd[i11 + c] * fx;
            dd[p + c] = top * (1 - fy) + bot * fy;
          }
        }
        dd[p + 3] = 255;
      }
    }
    octx.putImageData(dst, 0, 0);
    out._warp = { W, H, ratio: W / H };
    return out;
  }

  /* ========== 专业级：实时画质评估 ========== */
  function assessFrame(canvas, quad) {
    const maxSide = 256;
    const scale = Math.min(1, maxSide / Math.max(canvas.width, canvas.height));
    const w = Math.max(16, Math.round(canvas.width * scale));
    const h = Math.max(16, Math.round(canvas.height * scale));
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(canvas, 0, 0, w, h);
    const gray = toGray(ctx.getImageData(0, 0, w, h).data, w, h);
    // 清晰度：拉普拉斯能量（对焦/抖动）
    let lap = 0, lapN = 0;
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const l = 4 * gray[i] - gray[i - 1] - gray[i + 1] - gray[i - w] - gray[i + w];
      lap += l * l; lapN++;
    }
    const sharp = Math.sqrt(lap / Math.max(1, lapN));
    // 亮度与对比度
    let sum = 0, sum2 = 0;
    for (let i = 0; i < gray.length; i++) { sum += gray[i]; sum2 += gray[i] * gray[i]; }
    const bright = sum / gray.length;
    const contrast = Math.sqrt(Math.max(0, sum2 / gray.length - bright * bright));
    // 文档占比
    let areaRatio = 0, skew = 0;
    if (quad && quad.length === 4) {
      areaRatio = polyArea(quad.map(p => ({ x: p.x * scale, y: p.y * scale }))) / (w * h);
      const topEdge = Math.atan2(quad[1].y - quad[0].y, quad[1].x - quad[0].x);
      skew = Math.abs(topEdge * 180 / Math.PI);
      if (skew > 90) skew = 180 - skew;
    }
    const reasons = [];
    if (areaRatio > 0 && areaRatio < 0.28) reasons.push('文档太小，请靠近');
    if (areaRatio > 0.90) reasons.push('未检测到文档边缘');
    if (sharp < 9) reasons.push('画面模糊，请稳住');
    if (bright < 62) reasons.push('光线不足');
    if (bright > 225) reasons.push('光线过曝');
    if (skew > 8) reasons.push('文档倾斜');
    const score = Math.max(0, Math.min(100, Math.round(
      (sharp >= 9 ? 34 : Math.max(0, sharp * 3.2)) +
      Math.min(26, contrast * 0.9) +
      (bright > 70 && bright < 218 ? 22 : 6) +
      (areaRatio >= 0.28 && areaRatio < 0.90 ? 18 : 0)
    )));
    return { score, sharp, bright, contrast, areaRatio, skew, ok: reasons.length === 0 && score >= 62, reasons };
  }

  /* ========== 带尺寸扩展的去偏斜（不裁切文字） ========== */
  function rotateExpand(canvas, deg) {
    if (Math.abs(deg) < 0.05) return canvas;
    const rad = deg * Math.PI / 180;
    const w = canvas.width, h = canvas.height;
    const cw = Math.round(Math.abs(w * Math.cos(rad)) + Math.abs(h * Math.sin(rad)));
    const ch = Math.round(Math.abs(w * Math.sin(rad)) + Math.abs(h * Math.cos(rad)));
    const out = document.createElement('canvas');
    out.width = cw; out.height = ch;
    const ctx = out.getContext('2d', { willReadFrequently: true });
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, cw, ch);
    ctx.translate(cw / 2, ch / 2);
    ctx.rotate(rad);
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(canvas, -w / 2, -h / 2);
    out._rotate = { cw, ch, w, h, deg };
    return out;
  }

  /* ---------- 覆盖 Core ---------- */
  function install() {
    if (typeof Core === 'undefined') return;
    Core.enhance = enhance;
    Core.autoDetectCorners = detectQuad;
    Core.prepareForOcr = prepareForOcr;
    Core.mapBBoxBack = mapBBoxBack;
    Core.warpPerspective = warpPerspective;
    Core.assessFrame = assessFrame;
    Core.rotateExpand = rotateExpand;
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

  return { enhance, detectQuad, prepareForOcr, estimateSkew, correctIllumination,
           boxBlur, canny, sauvola, warpPerspective, assessFrame, rotateExpand, orderQuad };
})();
