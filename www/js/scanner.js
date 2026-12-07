/* ============================================================
   scanner.js — 摄像头 / 裁剪交互 / 页面队列
   ============================================================ */
const Scanner = (() => {
  'use strict';
  const { $, $$ } = Core;

  /* Capacitor 原生相机（仅 APK 内启用，网页版不受影响） */
  let NativeCamera = null;
  let nativeMode = false;
  async function ensureNativeCamera() {
    if (NativeCamera) return NativeCamera;
    try {
      if (!window.Capacitor || !window.Capacitor.isNativePlatform ||
          !window.Capacitor.isNativePlatform()) return null;
      const mod = await import('https://cdn.jsdelivr.net/npm/@capacitor/camera@8.2.7/+esm');
      NativeCamera = mod;
      nativeMode = true;
      const flip = $('#btnFlip'), torch = $('#btnTorch');
      if (flip) flip.style.display = 'none';
      if (torch) torch.style.display = 'none';
      const cap = $('#btnCapture');
      if (cap) cap.textContent = '拍照';
      const ph = $('#cameraPlaceholder');
      if (ph) {
        ph.innerHTML = '<div style="text-align:center;padding:20px;color:#9fb0c8;line-height:1.8">'
          + '<div style="font-size:15px;font-weight:600;margin-bottom:8px">原生相机模式</div>'
          + '点击下方「拍照」按钮<br>使用系统相机拍摄文档</div>';
      }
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
  let autoMode = false;          // 自动识别拍照
  let autoLoopId = null;
  let autoBusy = false;          // 拍照/处理后短暂锁定
  let stableFrames = 0;          // 连续稳定帧计数
  let lastQuadNorm = null;       // 上一帧四角（归一化）
  let detectFrame = null;        // 复用离屏画布
  let overlayCtx = null;
  let autoCooldownUntil = 0;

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
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: {
            facingMode: { ideal: facing },
            width: { ideal: 4096 },
            height: { ideal: 3072 }
          }
        });
        video.srcObject = stream;
        await video.play();
        placeholder.style.display = 'none';
        nativeMode = false;
        const track = stream.getVideoTracks()[0];
        const caps = track.getCapabilities ? track.getCapabilities() : {};
        torchSupported = !!(caps.torch);
        $('#btnTorch').style.display = torchSupported ? 'flex' : 'none';
        if (autoMode) startAutoLoop();
        return true;
      } catch (err) {
        console.warn('WebView camera failed, trying native:', err);
      }
    }
    // 回退：系统相机（不支持实时预览，自动模式不可用）
    const native = await ensureNativeCamera();
    if (native) {
      placeholder.innerHTML = '<div style="text-align:center;padding:20px;color:#9fb0c8;line-height:1.8">'
        + '<div style="font-size:15px;font-weight:600;margin-bottom:8px">系统相机模式</div>'
        + '点击下方「拍照」按钮<br>使用系统相机拍摄文档<br><span style="font-size:11px;opacity:.7">（此模式不支持自动识别）</span></div>';
      placeholder.style.display = 'flex';
      Core.toast('已切换到系统相机', 'error');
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

  /* ---------- 自动识别拍照引擎 ---------- */
  function setAutoMode(on) {
    autoMode = !!on;
    const btn = $('#btnAuto');
    if (btn) btn.classList.toggle('active', autoMode);
    const badge = $('#qualityBadge');
    if (badge) badge.hidden = !autoMode;
    const hint = $('#cameraHint');
    if (hint) hint.textContent = autoMode
      ? '自动模式：对准文档并保持稳定，将自动拍摄'
      : '将文档放入框内，保持光线充足';
    if (autoMode && stream) startAutoLoop(); else stopAuto();
    try { localStorage.setItem('huisao_auto', autoMode ? '1' : '0'); } catch (e) {}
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
    const cd = $('#autoCountdown'); if (cd) cd.hidden = true;
  }

  function autoTick() {
    if (!autoMode || autoBusy || Date.now() < autoCooldownUntil) return;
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
      qt.textContent = quality.ok ? `画质 ${quality.score} · 可拍摄`
        : (quality.reasons[0] || `画质 ${quality.score}`);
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
          autoCapture(quad);
          setTimeout(() => { autoBusy = false; }, 900);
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
    autoCooldownUntil = Date.now() + 1800;
    stableFrames = 0; lastQuadNorm = null;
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
    const files = Array.from(fileList).filter(f => f.type.startsWith('image/'));
    if (!files.length) return;
    Core.toast(`正在导入 ${files.length} 张图片…`);
    for (const file of files) {
      try {
        const canvas = await Core.fileToCanvas(file, 3000);
        if (batchMode) {
          processPage(canvas, Core.autoDetectCorners(canvas));
        } else {
          openCrop(canvas);
          break; // 单张导入时逐张确认
        }
      } catch (e) {
        console.error(e);
      }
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
    $('#btnAuto').onclick = () => {
      setAutoMode(!autoMode);
      Core.toast(autoMode ? '自动识别拍照已开启' : '已切换为手动拍照');
    };
    try { setAutoMode(localStorage.getItem('huisao_auto') === '1'); } catch (e) {}
    $('#btnFlip').onclick = flipCamera;
    $('#btnTorch').onclick = toggleTorch;
    $('#btnGallery').onclick = async () => {
      const native = await ensureNativeCamera();
      if (!native) {
        $('#galleryInput').click();
        return;
      }
      try {
        const photos = await native.Camera.getPhotos({
          limit: 10,
          quality: 100,
          resultType: native.CameraResultType.DataUrl,
          source: native.CameraSource.Gallery,
          allowEditing: false,
          correctOrientation: true
        });
        for (const photo of (photos.photos || [])) {
          const img = new Image();
          img.src = photo.dataUrl;
          await img.decode();
          const c = document.createElement('canvas');
          c.width = img.naturalWidth;
          c.height = img.naturalHeight;
          c.getContext('2d', { willReadFrequently: true }).drawImage(img, 0, 0);
          if (batchMode) {
            processPage(c, Core.autoDetectCorners(c));
          } else {
            openCrop(c);
            break;
          }
        }
      } catch (e) {
        if (!/cancel/i.test((e && e.message) || '')) Core.toast('读取相册失败', 'error');
      }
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
    addCanvas(canvas) { processPage(canvas, Core.autoDetectCorners(canvas)); }
  };
})();
