/* ============================================================
   reader.js — PDF.js 阅读器：翻页 / 缩放 / 搜索 / 缩略图 / 夜间模式
   ============================================================ */
const Reader = (() => {
  'use strict';
  const { $, $$, toast, downloadBlob } = Core;

  let pdf = null;
  let currentDoc = null;     // { id, name, blob }
  let pageNum = 1;
  let scale = 1;
  let renderTask = null;
  let night = false;
  let searchQuery = '';

  pdfjsLib.GlobalWorkerOptions.workerSrc =
    'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

  function open(doc) {
    currentDoc = doc;
    const reader = $('#reader');
    reader.classList.add('open');
    $('#readerName').textContent = doc.name;
    $('#pdfLoading').style.display = 'flex';
    $('#pdfCanvas').style.display = 'none';
    $('#textLayer').innerHTML = '';

    doc.blob.arrayBuffer().then(data => pdfjsLib.getDocument({ data }).promise)
      .then(async instance => {
        pdf = instance;
        pageNum = 1;
        $('#readerPages').textContent = `共 ${pdf.numPages} 页`;
        scale = await fitScale();
        await renderPage();
        $('#pdfLoading').style.display = 'none';
        $('#pdfCanvas').style.display = 'block';
      })
      .catch(err => {
        console.error(err);
        $('#pdfLoading').innerHTML = '<p>无法打开此 PDF</p>';
        toast('PDF 加载失败', 'error');
      });
  }

  function close() {
    if (renderTask) { try { renderTask.cancel(); } catch (e) {} renderTask = null; }
    pdf = null;
    currentDoc = null;
    $('#reader').classList.remove('open');
    $('#reader').classList.remove('night');
    $('#readerMenu').hidden = true;
    $('#thumbnailDrawer').hidden = true;
    $('#readerSearchBar').hidden = true;
    night = false;
    if (typeof App !== 'undefined' && App.showView) App.showView('library');
  }

  async function fitScale() {
    if (!pdf) return 1;
    const page = await pdf.getPage(1);
    const vp = page.getViewport({ scale: 1 });
    const wrap = $('#readerCanvasWrap');
    return Math.max(0.35, Math.min(2.5, (wrap.clientWidth - 28) / vp.width));
  }

  async function renderPage() {
    if (!pdf) return;
    if (renderTask) { try { renderTask.cancel(); } catch (e) {} }
    const page = await pdf.getPage(pageNum);
    const viewport = page.getViewport({ scale });
    const canvas = $('#pdfCanvas');
    const ctx = canvas.getContext('2d');
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.floor(viewport.width * dpr);
    canvas.height = Math.floor(viewport.height * dpr);
    canvas.style.width = Math.floor(viewport.width) + 'px';
    canvas.style.height = Math.floor(viewport.height) + 'px';
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    renderTask = page.render({ canvasContext: ctx, viewport });
    try { await renderTask.promise; } catch (e) { if (e.name !== 'RenderingCancelledException') console.error(e); }
    renderTask = null;

    $('#pageLabel').textContent = `${pageNum} / ${pdf.numPages}`;
    $('#readerPages').textContent = `第 ${pageNum} / ${pdf.numPages} 页`;
    $('#zoomLabel').textContent = Math.round(scale * 100) + '%';
    await renderTextLayer(page, viewport, canvas);
    updateThumbHighlight();
  }

  async function renderTextLayer(page, viewport, canvas) {
    const layer = $('#textLayer');
    layer.innerHTML = '';
    layer.style.width = canvas.style.width;
    layer.style.height = canvas.style.height;
    layer.style.left = canvas.offsetLeft + 'px';
    layer.style.top = canvas.offsetTop + 'px';
    try {
      const tc = await page.getTextContent();
      for (const item of tc.items) {
        if (!item.str || !item.str.trim()) continue;
        const t = pdfjsLib.Util.transform(viewport.transform, item.transform);
        const fontSize = Math.hypot(t[2], t[3]);
        const span = document.createElement('span');
        span.textContent = item.str;
        span.style.left = t[4] + 'px';
        span.style.top = (t[5] - fontSize * 0.85) + 'px';
        span.style.fontSize = fontSize + 'px';
        span.style.transform = `scaleX(${Math.hypot(t[0], t[1]) / fontSize})`;
        span.style.transformOrigin = 'left top';
        if (searchQuery && item.str.toLowerCase().includes(searchQuery.toLowerCase())) {
          span.classList.add('hit');
        }
        layer.appendChild(span);
      }
    } catch (e) { /* 扫描件无文本层时静默 */ }
  }

  function goPage(n) {
    if (!pdf) return;
    pageNum = Math.max(1, Math.min(pdf.numPages, n));
    $('#readerCanvasWrap').scrollTop = 0;
    renderPage();
  }

  function zoom(delta) {
    scale = Math.max(0.3, Math.min(4, scale + delta));
    renderPage();
  }

  /* ---------- 搜索 ---------- */
  async function doSearch(query) {
    searchQuery = query.trim();
    if (!pdf || !searchQuery) {
      $('#searchResultCount').textContent = '';
      await renderPage();
      return;
    }
    $('#searchResultCount').textContent = '搜索中…';
    const hits = [];
    for (let n = 1; n <= pdf.numPages; n++) {
      try {
        const page = await pdf.getPage(n);
        const tc = await page.getTextContent();
        const text = tc.items.map(i => i.str || '').join(' ');
        if (text.toLowerCase().includes(searchQuery.toLowerCase())) hits.push(n);
      } catch (e) {}
    }
    $('#searchResultCount').textContent = hits.length ? `${hits.length} 页命中` : '未找到';
    if (hits.length) {
      pageNum = hits[0];
      await renderPage();
      const first = $('#textLayer .hit');
      if (first) first.scrollIntoView({ block: 'center', behavior: 'smooth' });
    }
  }

  /* ---------- 缩略图 ---------- */
  async function renderThumbnails() {
    if (!pdf) return;
    const grid = $('#thumbGrid');
    grid.innerHTML = '';
    const limit = Math.min(pdf.numPages, 60);
    for (let n = 1; n <= limit; n++) {
      const page = await pdf.getPage(n);
      const vp = page.getViewport({ scale: 0.16 });
      const canvas = document.createElement('canvas');
      canvas.width = Math.floor(vp.width);
      canvas.height = Math.floor(vp.height);
      const ctx = canvas.getContext('2d');
      await page.render({ canvasContext: ctx, viewport: vp }).promise;
      const item = document.createElement('div');
      item.className = 'thumb-item' + (n === pageNum ? ' active' : '');
      item.appendChild(canvas);
      const label = document.createElement('span');
      label.textContent = n;
      item.appendChild(label);
      item.onclick = () => { goPage(n); $('#thumbnailDrawer').hidden = true; };
      grid.appendChild(item);
    }
  }

  function updateThumbHighlight() {
    $$('.thumb-item').forEach((el, i) => el.classList.toggle('active', i + 1 === pageNum));
  }

  /* ---------- 菜单操作 ---------- */
  function download() {
    if (!currentDoc) return;
    downloadBlob(currentDoc.blob, currentDoc.name);
    toast('PDF 已下载');
  }

  async function share() {
    if (!currentDoc) return;
    const file = new File([currentDoc.blob], currentDoc.name, { type: 'application/pdf' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: currentDoc.name }); }
      catch (e) { /* 用户取消 */ }
    } else {
      download();
      toast('当前设备不支持直接分享，已改为下载');
    }
  }

  function toggleNight() {
    night = !night;
    $('#reader').classList.toggle('night', night);
    toast(night ? '夜间阅读已开启' : '夜间阅读已关闭');
  }

  /* ---------- 初始化 ---------- */
  function init() {
    $('#btnReaderBack').onclick = close;
    $('#btnPrevPage').onclick = () => goPage(pageNum - 1);
    $('#btnNextPage').onclick = () => goPage(pageNum + 1);
    $('#btnZoomIn').onclick = () => zoom(0.2);
    $('#btnZoomOut').onclick = () => zoom(-0.2);
    $('#btnReaderMenu').onclick = e => {
      e.stopPropagation();
      $('#readerMenu').hidden = !$('#readerMenu').hidden;
    };
    $('#reader').addEventListener('click', e => {
      if (!e.target.closest('#readerMenu') && !e.target.closest('#btnReaderMenu')) $('#readerMenu').hidden = true;
    });
    $('#btnReaderDownload').onclick = download;
    $('#btnReaderShare').onclick = share;
    $('#btnReaderNight').onclick = toggleNight;

    $('#btnReaderSearch').onclick = () => {
      const bar = $('#readerSearchBar');
      bar.hidden = !bar.hidden;
      if (!bar.hidden) $('#readerSearchInput').focus();
      else { searchQuery = ''; $('#readerSearchInput').value = ''; renderPage(); }
    };
    $('#btnSearchClose').onclick = () => {
      $('#readerSearchBar').hidden = true;
      searchQuery = '';
      $('#readerSearchInput').value = '';
      renderPage();
    };
    let timer = null;
    $('#readerSearchInput').oninput = e => {
      clearTimeout(timer);
      timer = setTimeout(() => doSearch(e.target.value), 450);
    };

    $('#btnThumbnails').onclick = async () => {
      const drawer = $('#thumbnailDrawer');
      if (drawer.hidden) { await renderThumbnails(); drawer.hidden = false; }
      else drawer.hidden = true;
    };
    $('#btnThumbClose').onclick = () => { $('#thumbnailDrawer').hidden = true; };

    // 双指缩放（简化：点击画布切换 100% / 适应宽度）
    let lastTap = 0;
    $('#pdfCanvas').addEventListener('click', () => {
      const now = Date.now();
      if (now - lastTap < 320) {
        scale = Math.abs(scale - 1) < 0.05 ? 1.6 : 1;
        renderPage();
      }
      lastTap = now;
    });
  }

  return { init, open, close };
})();
