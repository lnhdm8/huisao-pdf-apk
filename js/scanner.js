/* ============================================================
   scanner.js — 摄像头 / 裁剪交互 / 页面队列
   ============================================================ */
const Scanner = (() => {
  'use strict';
  const { $, $$ } = Core;

  /* Capacitor 原生相机（仅 APK 内启用，网页版不受影响） */
  let NativeCamera = null;
  let nativeMode = false;
  // 仅加载插件模块，不再有副作用（切换 nativeMode / 隐藏按钮等）。
  // nativeMode 只在真正走系统相机回退时显式设置，避免误切导致拍照失效。
  async function ensureNativeCamera() {
    if (NativeCamera) return NativeCamera;
    try {
      if (!window.Capacitor || !window.Capacitor.isNativePlatform ||
          !window.Capacitor.isNativePlatform()) return null;
      const mod = await import('https://cdn.jsdelivr.net/npm/@capacitor/camera@8.2.7/+esm');
      NativeCamera = mod;
    } catch (e) {
      console.warn('Native camera plugin load failed:', e);
      return null;
    }
    return NativeCamera;
  }

  let stream = null;
  let facing = 'environment';
  let torchSupported = false;
  let torchOn = false;
  let batchMode = false;
  let autoMode = false;          // 批量识别模式（一键批量拍多页 + OCR）
  let autoShotMode = false;      // 单页自动识别拍照模式（识别清晰即拍一张）
  let autoLoopId = null;
  let autoBusy = false;          // 拍照/处理后短暂锁定
  let stableFrames = 0;          // 连续稳定帧计数
  let lastQuadNorm = null;       // 上一帧四角（归一化）
  let detectFrame = null;        // 复用离屏画布
  let overlayCtx = null;
  let autoCooldownUntil = 0;

  /* ---------- 批量多页状态 ---------- */
  const BATCH_MAX_PAGES = 40;       // 单次批量上限，防止无限拍摄
  let batchWaitingTurn = false;     // 已拍一页，等待用户翻页
  let lastFrameSig = null;          // 上一页画面指纹（8×8 灰度）
  let turnChangeFrames = 0;         // 连续变化帧计数
  let batchIdleStart = 0;           // 等待翻页开始时间
  const BATCH_TURN_TIMEOUT = 15000; // 等待翻页超时（ms），超时后自动识别
  let targetPages = 0;              // 目标页数，0=不限

  // 待生成页面队列：{ id, canvas, dataUrl }
  const queue = [];
  let onQueueChange = () => {};

  // 裁剪状态
  let cropSource = null;      // 原始 canvas
  let cropQuad = [];          // 显示坐标下的四角
  let cropScale = 1;          // 显示坐标 → 源坐标
  let rotateSteps = 0;
  let dragging = -1;

  /* ---------- 摄像头 ---------- */
  async function startCamera() {
    const video = $('#cameraVideo');
    const placeholder = $('#cameraPlaceholder');
    stopCamera();
    // 优先使用 WebView 实时预览（支持自动识别拍照）
    if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
      try {
        // 关键：显式请求连续自动对焦 + 高分辨率，解决 WebView 默认定焦导致拍摄发虚
        const baseVideo = { facingMode: { ideal: facing }, width: { ideal: 4096 }, height: { ideal: 3072 } };
        try {
          stream = await navigator.mediaDevices.getUserMedia({
            audio: false,
            video: Object.assign({}, baseVideo, { focusMode: { ideal: 'continuous' } })
          });
        } catch (e1) {
          // 某些 WebView 不接受 focusMode 约束：回退到基础约束，保证摄像头一定能打开
          console.warn('focus constraint rejected, retry basic:', e1 && e1.name);
          stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: baseVideo });
        }
        video.srcObject = stream;
        await video.play();
        placeholder.style.display = 'none';
        nativeMode = false;
        const track = stream.getVideoTracks()[0];
        // 部分 WebView 忽略初始约束，再主动应用一次连续自动对焦
        try {
          const caps = track.getCapabilities ? track.getCapabilities() : {};
          if (caps.focusMode && caps.focusMode.indexOf('continuous') >= 0) {
            await track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] });
          } else if (track.applyConstraints) {
            await track.applyConstraints({ advanced: [{ focusMode: { ideal: 'continuous' } }] }).catch(() => {});
          }
          torchSupported = !!(caps.torch);
        } catch (e) {
          torchSupported = false;
        }
        $('#btnTorch').style.display = torchSupported ? 'flex' : 'none';
        if (autoMode || autoShotMode) startAutoLoop();
        return true;
      } catch (err) {
        console.warn('WebView camera failed:', err);
        if (err && (err.name === 'NotAllowedError' || err.name === 'SecurityError')) {
          Core.toast('相机权限被拒绝，请在系统设置中允许本应用使用相机', 'error');
        }
      }
    }
    // 回退：系统相机（不支持实时预览/自动对焦/批量，需明确告知）
    const native = await ensureNativeCamera();
    if (native) {
      nativeMode = true;
      const flip = $('#btnFlip'), torch = $('#btnTorch');
      if (flip) flip.style.display = 'none';
      if (torch) torch.style.display = 'none';
      placeholder.innerHTML = '<div style="text-align:center;padding:20px;color:#9fb0c8;line-height:1.8">'
        + '<div style="font-size:15px;font-weight:600;margin-bottom:8px">系统相机模式</div>'
        + '点击下方「拍照」按钮逐页拍摄<br><span style="font-size:11px;opacity:.7">（此模式不支持自动对焦/批量检测，建议允许相机权限以启用完整功能）</span></div>';
      placeholder.style.display = 'flex';
      Core.toast('已切换到系统相机（自动识别/批量不可用）', 'error');
      // 回退模式下若自动模式开着，改由用户手动逐页拍照，不自动结束
      if (autoMode) setAutoMode(false);
      if (autoShotMode) setAutoShot(false);
      return true;
    }
    Core.toast('无法开启摄像头，请用相册导入', 'error');
    placeholder.style.display = 'flex';
    return false;
  }

  function stopCamera() {
    stopAuto();
    if (stream) {
      stream.getTracks().forEach(t => t.stop());
      stream = null;
    }
    const ov = $('#detectOverlay');
    if (ov && overlayCtx) overlayCtx.clearRect(0, 0, ov.width, ov.height);
  }

  /* ---------- 一键批量识别引擎 ---------- */
  let batchStartCount = 0;      // 启动批量时队列中已有页数
  let onBatchDone = () => {};   // 批量完成回调（由 app.js 注入）

  function setBatchDoneHandler(fn) { if (typeof fn === 'function') onBatchDone = fn; }

  /** 8×8 灰度指纹：用于判断「已翻页」 */
  function frameSignature(ctx, fw, fh) {
    const N = 8, sig = new Float32Array(N * N);
    let data;
    try { data = ctx.getImageData(0, 0, fw, fh).data; } catch (e) { return null; }
    const cw = Math.max(1, Math.floor(fw / N)), ch = Math.max(1, Math.floor(fh / N));
    for (let gy = 0; gy < N; gy++) {
      for (let gx = 0; gx < N; gx++) {
        let sum = 0, n = 0;
        for (let y = gy * ch; y < Math.min(fh, (gy + 1) * ch); y += 2) {
          for (let x = gx * cw; x < Math.min(fw, (gx + 1) * cw); x += 2) {
            const i = (y * fw + x) * 4;
            sum += 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
            n++;
          }
        }
        sig[gy * N + gx] = sum / Math.max(1, n);
      }
    }
    return sig;
  }

  function signatureDiff(a, b) {
    if (!a || !b || a.length !== b.length) return 0;
    let d = 0;
    for (let i = 0; i < a.length; i++) d += Math.abs(a[i] - b[i]);
    return d / a.length;
  }

  function batchLabel() {
    const n = Math.max(0, queue.length - batchStartCount);
    return targetPages ? `${n} / ${targetPages}` : `${n}`;
  }

  function updateBatchHint() {
    const hint = $('#cameraHint');
    if (!hint) return;
    if (autoShotMode) {
      hint.textContent = '自动拍照中 · 对准文档保持平稳，识别清晰后自动拍摄一页';
      return;
    }
    if (!autoMode) { hint.textContent = '点「自动拍照」对准文档自动识别拍摄，或点「批量」连拍多页'; return; }
    if (batchWaitingTurn) {
      hint.textContent = `已拍 ${batchLabel()} 页 · 请翻到下一页（15 秒无操作将自动识别）`;
    } else {
      hint.textContent = `批量识别中 · 已拍 ${batchLabel()} 页 · 对准文档自动拍摄`;
    }
  }

  /* 单页自动识别拍照：复用实时检测循环，识别到稳定的清晰文档即自动拍一张 */
  function setAutoShot(on, silent) {
    autoShotMode = !!on;
    const btn = $('#btnAutoShot');
    if (btn) {
      btn.classList.toggle('active', autoShotMode);
      const label = btn.querySelector('span');
      if (label) label.textContent = autoShotMode ? '停止' : '自动拍照';
    }
    const badge = $('#qualityBadge');
    if (badge) badge.hidden = !(autoShotMode || autoMode);
    if (autoShotMode) {
      // 与批量互斥：开启自动拍照先 quietly 关掉批量（不触发批量 OCR 收尾）
      if (autoMode) { autoMode = false; syncAutoBtn(); }
      batchWaitingTurn = false;
      stableFrames = 0; lastQuadNorm = null;
      autoCooldownUntil = 0;
      if (!stream) {
        startCamera().then(ok => {
          if (ok && autoShotMode) startAutoLoop();
          else if (!ok && autoShotMode) setAutoShot(false, true);
        });
      } else {
        startAutoLoop();
      }
      if (!silent) Core.toast('自动拍照已开启：对准文档，识别清晰后自动拍摄一页');
    } else {
      if (!autoMode) stopAuto();
      const cd = $('#autoCountdown'); if (cd) cd.hidden = true;
      if (badge && !autoMode) badge.hidden = true;
      if (!silent) Core.toast('自动拍照已关闭');
    }
    updateBatchHint();
    try { localStorage.setItem('huisao_autoshot', autoShotMode ? '1' : '0'); } catch (e) {}
  }

  function syncAutoBtn() {
    const btn = $('#btnAuto');
    if (btn) {
      btn.classList.toggle('active', autoMode);
      const label = btn.querySelector('span');
      if (label) label.textContent = autoMode ? '停止' : '批量';
    }
  }

  function setAutoMode(on) {
    autoMode = !!on;
    // 与自动拍照互斥：开启批量先 quietly 关掉自动拍照
    if (autoMode && autoShotMode) { autoShotMode = false; syncAutoShotBtn(); }
    syncAutoBtn();
    const badge = $('#qualityBadge');
    if (badge) badge.hidden = !(autoMode || autoShotMode);
    if (autoMode) {
      batchStartCount = queue.length;
      batchWaitingTurn = false;
      lastFrameSig = null;
      turnChangeFrames = 0;
      batchIdleStart = 0;
      stableFrames = 0;
      lastQuadNorm = null;
      if (!stream) {
        // 未开摄像头时先尝试开启，成功后再启动循环；失败则退出批量模式
        startCamera().then(ok => {
          if (ok && autoMode) startAutoLoop();
          else if (!ok && autoMode) setAutoMode(false);
        });
      } else {
        startAutoLoop();
      }
      Core.toast('批量识别已启动：逐页自动拍摄，翻页后继续');
    } else {
      if (!autoShotMode) stopAuto();
    }
    updateBatchHint();
    try { localStorage.setItem('huisao_auto', autoMode ? '1' : '0'); } catch (e) {}
  }

  function syncAutoShotBtn() {
    const btn = $('#btnAutoShot');
    if (btn) {
      btn.classList.toggle('active', autoShotMode);
      const label = btn.querySelector('span');
      if (label) label.textContent = autoShotMode ? '停止' : '自动拍照';
    }
  }

  function startAutoLoop() {
    if (autoLoopId || !stream) return;
    const ov = $('#detectOverlay');
    if (ov) {
      ov.width = ov.clientWidth || 360;
      ov.height = ov.clientHeight || 480;
      overlayCtx = ov.getContext('2d');
    }
    autoLoopId = setInterval(autoTick, 240);
  }

  function stopAuto() {
    if (autoLoopId) { clearInterval(autoLoopId); autoLoopId = null; }
    stableFrames = 0; lastQuadNorm = null;
    batchWaitingTurn = false;
    const cd = $('#autoCountdown'); if (cd) cd.hidden = true;
  }

  /** 批量结束：停止拍摄，把所有已拍页面交给 App 批量 OCR */
  function finishBatch(reason) {
    if (!autoMode) return;
    autoMode = false;
    stopAuto();
    const btn = $('#btnAuto');
    if (btn) {
      btn.classList.remove('active');
      const label = btn.querySelector('span');
      if (label) label.textContent = '批量';
    }
    const badge = $('#qualityBadge'); if (badge) badge.hidden = true;
    updateBatchHint();
    try { localStorage.setItem('huisao_auto', '0'); } catch (e) {}
    const count = queue.length - batchStartCount;
    if (!count) { Core.toast('未拍摄到页面，请对准文档后重试', 'error'); return; }
    Core.toast(`批量拍摄完成：${count} 页，正在批量识别…`, 'success');
    onBatchDone(count);
  }

  function autoTick() {
    if ((!autoMode && !autoShotMode) || autoBusy) return;

    // 等待翻页阶段：检测画面变化，变化持续 3 帧认为换了新页（仅批量模式）
    if (autoMode && batchWaitingTurn) {
      if (Date.now() < autoCooldownUntil) return;
      const video = $('#cameraVideo');
      if (!stream || video.readyState < 2 || !video.videoWidth) return;
      if (!detectFrame) detectFrame = document.createElement('canvas');
      const w2 = 160, h2 = Math.max(1, Math.round(160 * video.videoHeight / video.videoWidth));
      detectFrame.width = w2; detectFrame.height = h2;
      const c2 = detectFrame.getContext('2d', { willReadFrequently: true });
      c2.drawImage(video, 0, 0, w2, h2);
      const sig = frameSignature(c2, w2, h2);
      const diff = signatureDiff(sig, lastFrameSig);
      if (diff > 13) turnChangeFrames++; else turnChangeFrames = 0;
      if (turnChangeFrames >= 3) {
        batchWaitingTurn = false;
        turnChangeFrames = 0;
        stableFrames = 0;
        lastQuadNorm = null;
        autoCooldownUntil = Date.now() + 300;
        updateBatchHint();
      } else if (Date.now() - batchIdleStart > BATCH_TURN_TIMEOUT) {
        finishBatch('idle');
      }
      return;
    }

    if (Date.now() < autoCooldownUntil) return;
    const video = $('#cameraVideo');
    if (!stream || video.readyState < 2 || !video.videoWidth) return;
    if (!detectFrame) detectFrame = document.createElement('canvas');

    // 取一帧缩略图用于检测（320px）
    const scale = Math.min(1, 360 / Math.max(video.videoWidth, video.videoHeight));
    const fw = Math.round(video.videoWidth * scale), fh = Math.round(video.videoHeight * scale);
    detectFrame.width = fw; detectFrame.height = fh;
    const fctx = detectFrame.getContext('2d', { willReadFrequently: true });
    fctx.drawImage(video, 0, 0, fw, fh);

    let quad = null, quality = null;
    try {
      quad = Core.autoDetectCorners ? Core.autoDetectCorners(detectFrame) : null;
      if (Core.assessFrame) quality = Core.assessFrame(detectFrame, quad);
    } catch (e) { return; }

    // 绘制检测框叠加层
    drawOverlay(quad, quality);

    // 更新画质徽章
    const badge = $('#qualityBadge'), qt = $('#qualityText');
    if (badge && quality) {
      badge.hidden = false;
      badge.className = 'quality-badge ' + (quality.ok ? 'good' : quality.score >= 45 ? 'warn' : 'bad');
      const okText = autoShotMode
        ? `画质 ${quality.score} · 识别清晰，即将自动拍摄`
        : `画质 ${quality.score} · 即将拍摄第 ${queue.length - batchStartCount + 1} 页`;
      qt.textContent = quality.ok ? okText : (quality.reasons[0] || `画质 ${quality.score}`);
    }

    // 稳定性判断：四角归一化后位移小
    const isFull = quad && quad.every(p => p.x <= 1 && p.y <= 1);
    const norm = quad && !isFull ? quad.map(p => ({ x: p.x / fw, y: p.y / fh })) : null;
    let stable = false;
    if (norm && lastQuadNorm) {
      const maxMove = Math.max(...norm.map((p, i) =>
        Math.hypot(p.x - lastQuadNorm[i].x, p.y - lastQuadNorm[i].y)));
      stable = maxMove < 0.012; // 位移 < 1.2% 视为稳定
    }
    lastQuadNorm = norm;

    if (stable && quality && quality.ok) {
      stableFrames++;
      const cd = $('#autoCountdown');
      if (stableFrames >= 2) {
        const remain = Math.max(0, 3 - Math.floor((stableFrames - 2) / 3));
        if (cd) {
          cd.hidden = false;
          cd.textContent = remain > 0 ? String(remain) : '✓';
        }
        if (stableFrames >= 11) {
          autoBusy = true;
          if (cd) cd.hidden = true;
          if (autoShotMode) autoShotCapture(quad);
          else autoCapture(quad);
          setTimeout(() => { autoBusy = false; }, 900);
        }
        // 达到目标页数自动结束（仅批量模式）
        if (autoMode && targetPages && queue.length - batchStartCount >= targetPages) {
          setTimeout(() => finishBatch('target'), 500);
        }
      }
    } else {
      stableFrames = 0;
      const cd = $('#autoCountdown'); if (cd) cd.hidden = true;
    }
  }

  function drawOverlay(quad, quality) {
    const ov = $('#detectOverlay');
    if (!ov || !overlayCtx) return;
    const ctx = overlayCtx;
    ctx.clearRect(0, 0, ov.width, ov.height);
    if (!quad || quad.length !== 4) return;
    const isFull = quad.every(p => p.x <= 1 && p.y <= 1);
    // 检测帧 → 显示：video 使用 object-fit:cover，需按 cover 缩放并居中裁剪
    const dw = detectFrame ? detectFrame.width : 360;
    const dh = detectFrame ? detectFrame.height : 480;
    const cov = Math.max(ov.width / dw, ov.height / dh);
    const offX = (ov.width - dw * cov) / 2;
    const offY = (ov.height - dh * cov) / 2;
    const pts = isFull
      ? [{ x: quad[0].x * ov.width, y: quad[0].y * ov.height },
         { x: quad[1].x * ov.width, y: quad[1].y * ov.height },
         { x: quad[2].x * ov.width, y: quad[2].y * ov.height },
         { x: quad[3].x * ov.width, y: quad[3].y * ov.height }]
      : quad.map(p => ({ x: p.x * cov + offX, y: p.y * cov + offY }));
    const good = quality && quality.ok;
    ctx.strokeStyle = good ? '#34d399' : '#fbbf24';
    ctx.lineWidth = 3;
    ctx.setLineDash(good ? [] : [9, 6]);
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    for (let i = 1; i < 4; i++) ctx.lineTo(pts[i].x, pts[i].y);
    ctx.closePath();
    ctx.stroke();
    ctx.setLineDash([]);
    // 四角标记
    ctx.fillStyle = good ? '#34d399' : '#fbbf24';
    pts.forEach(p => { ctx.beginPath(); ctx.arc(p.x, p.y, 5, 0, Math.PI * 2); ctx.fill(); });
  }

  function autoCapture(quad) {
    const video = $('#cameraVideo');
    const c = document.createElement('canvas');
    c.width = video.videoWidth; c.height = video.videoHeight;
    c.getContext('2d', { willReadFrequently: true }).drawImage(video, 0, 0);
    const fullQuad = quad && quad.every(p => p.x <= 1 && p.y <= 1)
      ? quad.map(p => ({ x: p.x * c.width, y: p.y * c.height })) : quad;
    flash();
    if (navigator.vibrate) navigator.vibrate(45);
    processPage(c, fullQuad || Core.fullFrame(c.width, c.height));
    // 记录本页指纹，进入「等待翻页」，避免同一页被重复拍摄
    const sf = document.createElement('canvas');
    sf.width = 160; sf.height = Math.max(1, Math.round(160 * c.height / c.width));
    const sctx = sf.getContext('2d', { willReadFrequently: true });
    sctx.drawImage(video, 0, 0, sf.width, sf.height);
    lastFrameSig = frameSignature(sctx, sf.width, sf.height);
    batchWaitingTurn = true;
    batchIdleStart = Date.now();
    turnChangeFrames = 0;
    autoCooldownUntil = Date.now() + 1200;
    stableFrames = 0; lastQuadNorm = null;
    updateBatchHint();
  }

  /** 单页自动识别拍照：抓全分辨率帧 → 自动透视校正+增强 → 入队 → 自动关闭模式 */
  function autoShotCapture(quad) {
    const video = $('#cameraVideo');
    const c = document.createElement('canvas');
    c.width = video.videoWidth; c.height = video.videoHeight;
    c.getContext('2d', { willReadFrequently: true }).drawImage(video, 0, 0);
    const fullQuad = quad && quad.every(p => p.x <= 1 && p.y <= 1)
      ? quad.map(p => ({ x: p.x * c.width, y: p.y * c.height })) : quad;
    flash();
    if (navigator.vibrate) navigator.vibrate(45);
    // 与手动拍照一致：自动识别边界 → 透视校正 → 图像增强 → 加入页面队列
    processPage(c, fullQuad || Core.fullFrame(c.width, c.height));
    // 拍完一张即自动停止，避免对着同一页重复拍摄
    setAutoShot(false, true);
    Core.toast('已自动识别并拍摄 1 页，继续对准下一页可再次开启', 'success');
  }

  /** 点击取景框对焦：把焦点设到点击处，并短暂显示对焦框 */
  function focusAt(clientX, clientY) {
    if (!stream || nativeMode) return;
    const video = $('#cameraVideo');
    const track = stream.getVideoTracks()[0];
    if (!track || !track.applyConstraints) return;
    const rect = video.getBoundingClientRect();
    const x = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    const y = Math.max(0, Math.min(1, (clientY - rect.top) / rect.height));
    // 先切回单次自动对焦触发重新对焦，再恢复连续对焦
    (async () => {
      try {
        await track.applyConstraints({ advanced: [{ focusMode: 'single-shot' }] });
        setTimeout(() => track.applyConstraints({
          advanced: [{ focusMode: 'continuous', pointsOfInterest: [{ x, y }] }]
        }).catch(() => {}), 120);
      } catch (e) {
        try { await track.applyConstraints({ advanced: [{ pointsOfInterest: [{ x, y }] }] }); } catch (e2) {}
      }
    })();
    // 对焦框动画
    const mark = document.createElement('div');
    const size = 68;
    mark.style.cssText = `position:absolute;width:${size}px;height:${size}px;left:${clientX - rect.left - size / 2}px;top:${clientY - rect.top - size / 2}px;border:2px solid #34d399;border-radius:8px;z-index:60;pointer-events:none;transition:opacity .5s,transform .5s`;
    $('#cameraFrame').appendChild(mark);
    requestAnimationFrame(() => { mark.style.transform = 'scale(.85)'; });
    setTimeout(() => { mark.style.opacity = '0'; }, 350);
    setTimeout(() => mark.remove(), 900);
  }

  async function flipCamera() {
    if (nativeMode) return;
    facing = facing === 'environment' ? 'user' : 'environment';
    await startCamera();
  }

  async function toggleTorch() {
    if (!stream || nativeMode) return;
    const track = stream.getVideoTracks()[0];
    try {
      await track.applyConstraints({ advanced: [{ torch: !torchOn }] });
      torchOn = !torchOn;
      $('#btnTorch').classList.toggle('active', torchOn);
      Core.toast(torchOn ? '闪光灯已开启' : '闪光灯已关闭');
    } catch (e) {
      Core.toast('此设备不支持闪光灯控制', 'error');
    }
  }

  /* ---------- 拍照 / 导入 ---------- */
  async function capture() {
    // 仅当处于系统相机回退模式时，才调用原生相机
    if (nativeMode) {
      const native = await ensureNativeCamera();
      if (native) {
        try {
          const photo = await native.Camera.getPhoto({
            quality: 100,
            resultType: native.CameraResultType.DataUrl,
            source: native.CameraSource.Camera,
            allowEditing: false,
            correctOrientation: true
          });
          const img = new Image();
          img.src = photo.dataUrl;
          await img.decode();
          const c = document.createElement('canvas');
          c.width = img.naturalWidth;
          c.height = img.naturalHeight;
          c.getContext('2d', { willReadFrequently: true }).drawImage(img, 0, 0);
          flash();
          if (batchMode) processPage(c, Core.autoDetectCorners(c));
          else openCrop(c);
        } catch (e) {
          if (!/cancel/i.test((e && e.message) || '')) {
            Core.toast('相机调用失败：' + ((e && e.message) || '未知错误'), 'error');
          }
        }
        return;
      }
    }
    const video = $('#cameraVideo');
    if (!stream || video.readyState < 2) {
      $('#galleryInput').click();
      return;
    }
    const c = document.createElement('canvas');
    c.width = video.videoWidth;
    c.height = video.videoHeight;
    c.getContext('2d', { willReadFrequently: true }).drawImage(video, 0, 0, c.width, c.height);
    flash();
    if (batchMode) {
      processPage(c, Core.autoDetectCorners(c));
    } else {
      openCrop(c);
    }
  }

  function flash() {
    const el = document.createElement('div');
    el.style.cssText = 'position:absolute;inset:0;background:#fff;z-index:99;pointer-events:none;transition:opacity .35s';
    $('#cameraFrame').appendChild(el);
    requestAnimationFrame(() => { el.style.opacity = '0'; });
    setTimeout(() => el.remove(), 400);
  }

  async function importFiles(fileList) {
    const files = Array.from(fileList).filter(f =>
      f.type.startsWith('image/') || /\.(jpe?g|png|heic|webp)$/i.test(f.name || ''));
    if (!files.length) { Core.toast('没有可用的图片', 'error'); return; }
    // 多选（或连拍模式）→ 全部自动检测入队，实现「一键批量识别多页」
    const batch = files.length > 1 || batchMode;
    if (batch) Core.toast(`正在批量导入 ${files.length} 张图片…`);
    let ok = 0;
    for (const file of files) {
      try {
        const canvas = await Core.fileToCanvas(file, 3000);
        if (batch) {
          processPage(canvas, Core.autoDetectCorners(canvas));
          ok++;
        } else {
          openCrop(canvas); // 单张：进入裁剪确认
          return;
        }
      } catch (e) {
        console.error('import image failed:', file.name, e);
      }
    }
    if (batch) {
      Core.toast(`已导入 ${ok} 页${ok < files.length ? `，${files.length - ok} 张失败` : ''}`,
        ok ? 'success' : 'error');
    }
  }

  /* ---------- 页面处理 ---------- */
  function processPage(sourceCanvas, quad) {
    try {
      // 根据扫描模式吸附纸张比例，杜绝形变
      const ratioMap = { document: Math.SQRT2, card: 1.586, whiteboard: 16 / 9 };
      const snapRatio = (APP_STATE.scanMode && ratioMap[APP_STATE.scanMode]) || Math.SQRT2;
      let processed = Core.warpPerspective(sourceCanvas, quad, 3000, { snapRatio, bicubic: true });
      processed = Core.enhance(processed, APP_STATE.enhance);
      const dataUrl = Core.canvasToDataURL(processed, 'image/jpeg', 0.92);
      // 画质评估写入页面元数据
      let quality = null;
      try { quality = Core.assessFrame ? Core.assessFrame(processed, null) : null; } catch (e) {}
      queue.push({ id: Core.uid(), canvas: processed, dataUrl, quality: quality && quality.score });
      onQueueChange();
      Core.toast(`已添加第 ${queue.length} 页${quality ? ' · 画质 ' + quality.score : ''}`, 'success');
    } catch (e) {
      console.error(e);
      Core.toast('图像处理失败', 'error');
    }
  }

  /* ---------- 裁剪弹窗 ---------- */
  function openCrop(sourceCanvas) {
    cropSource = sourceCanvas;
    rotateSteps = 0;
    const canvas = $('#cropCanvas');
    const stage = $('#cropStage');

    const maxW = Math.max(200, stage.clientWidth - 28);
    const maxH = Math.max(260, stage.clientHeight - 28);
    const scale = Math.min(maxW / sourceCanvas.width, maxH / sourceCanvas.height, 1);
    canvas.width = Math.round(sourceCanvas.width * scale);
    canvas.height = Math.round(sourceCanvas.height * scale);
    cropScale = sourceCanvas.width / canvas.width;

    const quad = APP_STATE.autoCrop
      ? Core.autoDetectCorners(sourceCanvas)
      : Core.fullFrame(sourceCanvas.width, sourceCanvas.height);
    cropQuad = quad.map(p => ({ x: p.x / cropScale, y: p.y / cropScale }));

    $('#cropModal').classList.add('open');
    drawCrop();
  }

  function closeCrop() {
    $('#cropModal').classList.remove('open');
    cropSource = null;
  }

  function drawCrop() {
    const canvas = $('#cropCanvas');
    const ctx = canvas.getContext('2d');
    const { width: w, height: h } = canvas;
    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(cropSource, 0, 0, w, h);

    // 遮罩四角外侧
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, w, h);
    ctx.moveTo(cropQuad[0].x, cropQuad[0].y);
    for (let i = 1; i < 4; i++) ctx.lineTo(cropQuad[i].x, cropQuad[i].y);
    ctx.closePath();
    ctx.fillStyle = 'rgba(6,10,18,0.55)';
    ctx.fill('evenodd');
    ctx.restore();

    // 边线
    ctx.beginPath();
    ctx.moveTo(cropQuad[0].x, cropQuad[0].y);
    for (let i = 1; i < 4; i++) ctx.lineTo(cropQuad[i].x, cropQuad[i].y);
    ctx.closePath();
    ctx.strokeStyle = '#00d4aa';
    ctx.lineWidth = 2;
    ctx.stroke();

    // 三等分参考线
    ctx.globalAlpha = 0.35;
    ctx.lineWidth = 1;
    for (const t of [1 / 3, 2 / 3]) {
      ctx.beginPath();
      ctx.moveTo(cropQuad[0].x + (cropQuad[1].x - cropQuad[0].x) * t,
                 cropQuad[0].y + (cropQuad[1].y - cropQuad[0].y) * t);
      ctx.lineTo(cropQuad[3].x + (cropQuad[2].x - cropQuad[3].x) * t,
                 cropQuad[3].y + (cropQuad[2].y - cropQuad[3].y) * t);
      ctx.stroke();
      ctx.beginPath();
      ctx.moveTo(cropQuad[0].x + (cropQuad[3].x - cropQuad[0].x) * t,
                 cropQuad[0].y + (cropQuad[3].y - cropQuad[0].y) * t);
      ctx.lineTo(cropQuad[1].x + (cropQuad[2].x - cropQuad[1].x) * t,
                 cropQuad[1].y + (cropQuad[2].y - cropQuad[1].y) * t);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    // 角点手柄
    cropQuad.forEach((p, i) => {
      ctx.beginPath();
      ctx.arc(p.x, p.y, i === dragging ? 13 : 10, 0, Math.PI * 2);
      ctx.fillStyle = i === dragging ? '#fff' : '#00d4aa';
      ctx.fill();
      ctx.lineWidth = 2;
      ctx.strokeStyle = '#0a0e17';
      ctx.stroke();
    });
  }

  function pointerPos(e) {
    const canvas = $('#cropCanvas');
    const rect = canvas.getBoundingClientRect();
    return {
      x: (e.clientX - rect.left) * (canvas.width / rect.width),
      y: (e.clientY - rect.top) * (canvas.height / rect.height)
    };
  }

  function onPointerDown(e) {
    const p = pointerPos(e);
    let best = -1, bestD = 34;
    cropQuad.forEach((q, i) => {
      const d = Math.hypot(q.x - p.x, q.y - p.y);
      if (d < bestD) { bestD = d; best = i; }
    });
    if (best >= 0) {
      dragging = best;
      $('#cropCanvas').setPointerCapture(e.pointerId);
      drawCrop();
    }
  }

  function onPointerMove(e) {
    if (dragging < 0) return;
    const p = pointerPos(e);
    const canvas = $('#cropCanvas');
    cropQuad[dragging] = {
      x: Math.max(0, Math.min(canvas.width, p.x)),
      y: Math.max(0, Math.min(canvas.height, p.y))
    };
    drawCrop();
  }

  function onPointerUp() {
    if (dragging >= 0) { dragging = -1; drawCrop(); }
  }

  function rotateCrop(deg) {
    if (!cropSource) return;
    cropSource = Core.rotateCanvas(cropSource, deg);
    rotateSteps += deg / 90;
    const canvas = $('#cropCanvas');
    const stage = $('#cropStage');
    const scale = Math.min(
      Math.max(200, stage.clientWidth - 28) / cropSource.width,
      Math.max(260, stage.clientHeight - 28) / cropSource.height, 1
    );
    canvas.width = Math.round(cropSource.width * scale);
    canvas.height = Math.round(cropSource.height * scale);
    cropScale = cropSource.width / canvas.width;
    cropQuad = Core.fullFrame(cropSource.width, cropSource.height).map(p => ({ x: p.x / cropScale, y: p.y / cropScale }));
    drawCrop();
  }

  function autoDetectCrop() {
    if (!cropSource) return;
    const quad = Core.autoDetectCorners(cropSource);
    cropQuad = quad.map(p => ({ x: p.x / cropScale, y: p.y / cropScale }));
    drawCrop();
    Core.toast('已自动检测文档边界');
  }

  function confirmCrop() {
    if (!cropSource || cropQuad.length !== 4) return;
    const quad = cropQuad.map(p => ({ x: p.x * cropScale, y: p.y * cropScale }));
    processPage(cropSource, quad);
    closeCrop();
  }

  /* ---------- 队列渲染 ---------- */
  function renderQueue() {
    const section = $('#queueSection');
    const list = $('#pageQueue');
    section.hidden = queue.length === 0;
    $('#queueCount').textContent = queue.length;
    list.innerHTML = '';
    queue.forEach((page, i) => {
      const item = document.createElement('div');
      item.className = 'queue-item';
      const q = page.quality;
      const qHtml = (typeof q === 'number')
        ? `<span class="page-quality ${q >= 75 ? 'good' : q >= 55 ? 'warn' : 'bad'}">${q}</span>` : '';
      item.innerHTML = `
        <img src="${page.dataUrl}" alt="第 ${i + 1} 页">
        <span class="page-no">${i + 1}</span>
        ${qHtml}
        <button class="remove-page" title="删除">×</button>`;
      item.querySelector('.remove-page').onclick = () => {
        queue.splice(i, 1);
        renderQueue();
      };
      list.appendChild(item);
    });
  }

  function clearQueue() {
    queue.length = 0;
    renderQueue();
  }

  /* ---------- 初始化 ---------- */
  function init(onChange) {
    onQueueChange = () => { renderQueue(); if (onChange) onChange(queue); };

    $('#btnStartCamera').onclick = startCamera;
    $('#btnCapture').onclick = capture;
    $('#btnAutoShot').onclick = () => {
      // 自动拍照：对准文档、识别清晰后自动拍一张
      setAutoShot(!autoShotMode);
    };
    $('#btnAuto').onclick = () => {
      if (autoMode) {
        // 批量进行中再次点击 = 立即结束并识别已拍页面
        finishBatch('manual');
      } else {
        setAutoMode(true);
      }
    };
    try {
      localStorage.setItem('huisao_auto', '0');
      localStorage.setItem('huisao_autoshot', '0');
    } catch (e) {}
    $('#btnFlip').onclick = flipCamera;
    $('#btnTorch').onclick = toggleTorch;
    // 点击取景框手动对焦（自动对焦失效时可点按目标区域补救）
    const camFrame = $('#cameraFrame');
    if (camFrame) camFrame.addEventListener('click', e => {
      if (stream && !nativeMode && !(e.target.closest && e.target.closest('button'))) {
        focusAt(e.clientX, e.clientY);
      }
    });
    $('#btnGallery').onclick = () => {
      // 统一走 WebView 原生 file input：APK / 浏览器都可靠，绕过 Capacitor 插件 bridge
      const input = $('#galleryInput');
      if (input) input.click();
    };
    $('#btnBatch').onclick = () => {
      batchMode = !batchMode;
      $('#btnBatch').style.color = batchMode ? 'var(--mint)' : '';
      Core.toast(batchMode ? '连拍模式：拍照后自动入队' : '连拍模式已关闭');
    };
    $('#galleryInput').onchange = e => {
      importFiles(e.target.files);
      e.target.value = '';
    };
    $('#btnClearQueue').onclick = clearQueue;

    $('#btnCropCancel').onclick = closeCrop;
    $('#btnCropConfirm').onclick = confirmCrop;
    $('#btnRotateLeft').onclick = () => rotateCrop(-90);
    $('#btnRotateRight').onclick = () => rotateCrop(90);
    $('#btnAutoDetect').onclick = autoDetectCrop;

    const cc = $('#cropCanvas');
    cc.addEventListener('pointerdown', onPointerDown);
    cc.addEventListener('pointermove', onPointerMove);
    cc.addEventListener('pointerup', onPointerUp);
    cc.addEventListener('pointercancel', onPointerUp);
  }

  return {
    init, startCamera, stopCamera,
    getQueue: () => queue,
    clearQueue,
    setBatchDoneHandler,
    isBatchRunning: () => autoMode,
    setTargetPages(n) { targetPages = Math.max(0, Math.min(BATCH_MAX_PAGES, Number(n) || 0)); },
    addCanvas(canvas) { processPage(canvas, Core.autoDetectCorners(canvas)); }
  };
})();
