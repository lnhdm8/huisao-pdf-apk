/* ============================================================
   app.js — 主逻辑：导航 / OCR / PDF 生成 / 文档库 / 设置
   ============================================================ */
const App = (() => {
  'use strict';
  const { $, $$, toast, downloadBlob, formatBytes, formatDate } = Core;

  let ocrWorker = null;
  let lastOcrResults = null;   // [{ text, words }]
  let ocrText = '';
  let sortDesc = true;

  /* ---------- 导航 ---------- */
  function showView(name) {
    $$('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + name));
    $$('.nav-item').forEach(b => b.classList.toggle('active', b.dataset.view === name));
    if (name === 'library') renderLibrary();
    if (name === 'settings') updateStorageInfo();
  }

  /* ---------- OCR ---------- */
  function statusToProgress(s, p) {
    const map = {
      'loading tesseract core': [0, 12],
      'initializing tesseract': [12, 24],
      'loading language traineddata': [24, 58],
      'initializing tesseract api': [58, 66],
      'initializing api': [58, 66],
      'recognizing text': [66, 100]
    };
    const key = Object.keys(map).find(k => s && s.toLowerCase().includes(k));
    if (!key) return Math.round((p || 0) * 100);
    const [a, b] = map[key];
    return Math.round(a + (b - a) * (p || 0));
  }

  function setOcrProgress(pct, status) {
    $('#ocrRing').style.strokeDashoffset = 94.2 * (1 - pct / 100);
    $('#ocrProgressText').textContent = pct + '%';
    if (status) $('#ocrStatus').textContent = status;
  }

  async function runOcr(pages) {
    if (typeof Tesseract === 'undefined') {
      toast('OCR 引擎未加载，请检查网络后重试', 'error');
      return null;
    }
    $('#ocrModal').classList.add('open');
    $('#ocrProgress').hidden = false;
    $('#ocrResult').hidden = true;
    setOcrProgress(0, '正在初始化识别引擎…');

    try {
      if (!ocrWorker) {
        ocrWorker = await Tesseract.createWorker(APP_STATE.langs, 1, {
          logger: m => {
            if (!m) return;
            const pct = statusToProgress(m.status, m.progress);
            setOcrProgress(Math.min(98, pct), describeStatus(m.status));
          }
        });
        await ocrWorker.setParameters({
          preserve_interword_spaces: '1',
          user_defined_dpi: '300',
          tessedit_pageseg_mode: Tesseract.PSM.AUTO
        });
      } else {
        await ocrWorker.reinitialize(APP_STATE.langs, 1);
      }

      const results = [];
      const total = pages.length;
      for (let i = 0; i < total; i++) {
        setOcrProgress(66, `正在预处理第 ${i + 1} / ${total} 页…`);
        const ocrImage = Core.prepareForOcr
          ? Core.prepareForOcr(pages[i].canvas, APP_STATE.dpi || 300)
          : pages[i].canvas;
        setOcrProgress(68, `正在识别第 ${i + 1} / ${total} 页…`);
        const { data } = await ocrWorker.recognize(ocrImage, {}, { text: true, blocks: true });
        const words = [];
        const transform = ocrImage._ocrTransform;
        (data.blocks || []).forEach(block => {
          (block.paragraphs || []).forEach(para => {
            (para.lines || []).forEach(line => {
              (line.words || []).forEach(w => {
                if (w.text && w.bbox) {
                  words.push({
                    text: w.text,
                    bbox: Core.mapBBoxBack ? Core.mapBBoxBack(w.bbox, transform) : w.bbox
                  });
                }
              });
            });
          });
        });
        results.push({ text: data.text || '', words });
        setOcrProgress(66 + Math.round(34 * (i + 1) / total), `已识别第 ${i + 1} / ${total} 页`);
      }

      lastOcrResults = results;
      ocrText = results.map((r, i) => `─── 第 ${i + 1} 页 ───\n${r.text}`).join('\n\n');
      $('#ocrResult').textContent = ocrText || '（未识别到文字）';
      $('#ocrResult').hidden = false;
      $('#ocrProgress').hidden = true;
      setOcrProgress(100, '识别完成');
      toast(`OCR 完成，共识别 ${total} 页`, 'success');
      return results;
    } catch (err) {
      console.error('OCR error:', err);
      $('#ocrModal').classList.remove('open');
      toast('OCR 失败：' + (err.message || '未知错误'), 'error');
      return null;
    }
  }

  function describeStatus(s) {
    const map = {
      'loading tesseract core': '正在加载识别引擎…',
      'initializing tesseract': '正在初始化引擎…',
      'loading language traineddata': '正在下载语言模型…',
      'initializing api': '正在准备识别…',
      'recognizing text': '正在识别文字…'
    };
    const key = Object.keys(map).find(k => s && s.toLowerCase().includes(k));
    return key ? map[key] : '处理中…';
  }

  async function copyOcr() {
    if (!ocrText) return;
    try {
      await navigator.clipboard.writeText(ocrText);
      toast('文字已复制到剪贴板', 'success');
    } catch (e) {
      const ta = document.createElement('textarea');
      ta.value = ocrText;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      toast('文字已复制', 'success');
    }
  }

  function downloadOcrTxt() {
    if (!ocrText) return;
    downloadBlob(new Blob([ocrText], { type: 'text/plain;charset=utf-8' }),
      `慧扫OCR_${formatDate(Date.now()).replace(/[: ]/g, '')}.txt`);
  }

  /* ---------- 一键批量识别：扫描结束后自动 OCR 全部页面并生成可搜索 PDF ---------- */
  let batchBusy = false;
  async function batchFinish() {
    if (batchBusy) return;
    const pages = Scanner.getQueue();
    if (!pages.length) return;
    batchBusy = true;
    try {
      toast(`正在批量识别 ${pages.length} 页…`);
      const results = await runOcr(pages);
      if (!results) { batchBusy = false; return; }
      // 识别完成后自动生成可搜索 PDF，保留识别结果供查看
      setTimeout(async () => {
        await createPdf(true, { keepOcrOpen: true });
        batchBusy = false;
      }, 900);
    } catch (e) {
      console.error(e);
      batchBusy = false;
    }
  }

  /* ---------- PDF 生成 ---------- */
  async function createPdf(withText = false, opts = {}) {
    const pages = Scanner.getQueue();
    if (!pages.length) { toast('请先扫描至少一页', 'error'); return; }
    if (typeof jsPDF === 'undefined') { toast('PDF 组件未加载，请检查网络', 'error'); return; }

    toast('正在生成 PDF…');
    try {
      const { jsPDF: JsPDF } = window.jspdf;
      const w = pages[0].canvas.width, h = pages[0].canvas.height;
      const doc = new JsPDF({ unit: 'px', format: [w, h], compress: true });
      doc.setProperties({
        title: '慧扫 PDF 扫描件',
        subject: `共 ${pages.length} 页 · ${APP_STATE.langs.join('+')} OCR`,
        creator: '慧扫 PDF'
      });

      for (let i = 0; i < pages.length; i++) {
        if (i > 0) doc.addPage([w, h]);
        const page = pages[i];
        // 将所有页面等比适配到统一画布
        const tmp = document.createElement('canvas');
        tmp.width = w; tmp.height = h;
        const tctx = tmp.getContext('2d');
        tctx.fillStyle = '#fff';
        tctx.fillRect(0, 0, w, h);
        const ratio = Math.min(w / page.canvas.width, h / page.canvas.height);
        const dw = page.canvas.width * ratio, dh = page.canvas.height * ratio;
        tctx.drawImage(page.canvas, (w - dw) / 2, (h - dh) / 2, dw, dh);
        doc.addImage(tmp.toDataURL('image/jpeg', 0.9), 'JPEG', 0, 0, w, h);

        // 可搜索文本层（拉丁语系；中文需嵌入 CJK 字体，此处以 OCR 文本索引替代）
        if (withText && lastOcrResults && lastOcrResults[i]) {
          try {
            doc.setGState(new doc.GState({ opacity: 0 }));
            doc.setTextColor(0, 0, 0);
            (lastOcrResults[i].words || []).forEach(word => {
              const b = word.bbox;
              const fs = Math.max(5, Math.min(36, (b.y1 - b.y0) * 0.92));
              doc.setFontSize(fs);
              doc.text(word.text, b.x0, b.y1 - 1);
            });
            doc.setGState(new doc.GState({ opacity: 1 }));
          } catch (e) { console.warn('Text layer skipped:', e); }
        }
      }

      const blob = doc.output('blob');
      const name = `慧扫扫描件_${formatDate(Date.now()).replace(/[: ]/g, '')}.pdf`;
      const thumb = Core.canvasToDataURL(pages[0].canvas, 'image/jpeg', 0.6);
      const record = {
        id: Core.uid(),
        name,
        createdAt: Date.now(),
        blob,
        thumb,
        pageCount: pages.length,
        size: blob.size,
        ocrText: withText ? ocrText : ''
      };
      await Core.DB.put(record);
      Scanner.clearQueue();
      if (!opts.keepOcrOpen) $('#ocrModal').classList.remove('open');
      lastOcrResults = null;
      ocrText = '';
      toast(opts.keepOcrOpen
        ? `可搜索 PDF 已生成（${record.pageCount} 页），文字已保存`
        : 'PDF 已生成并保存到文档库', 'success');
      if (!opts.keepOcrOpen) showView('library');
      return record;
    } catch (err) {
      console.error(err);
      toast('PDF 生成失败：' + err.message, 'error');
      return null;
    }
  }

  /* ---------- 文档库 ---------- */
  async function renderLibrary() {
    let docs = await Core.DB.all().catch(() => []);
    docs.sort((a, b) => sortDesc ? b.createdAt - a.createdAt : a.createdAt - b.createdAt);

    const q = $('#librarySearch').value.trim().toLowerCase();
    if (q) docs = docs.filter(d => d.name.toLowerCase().includes(q) || (d.ocrText || '').toLowerCase().includes(q));

    $('#libraryCount').textContent = `共 ${docs.length} 份 PDF`;
    $('#libraryEmpty').classList.toggle('show', docs.length === 0);
    const list = $('#docList');
    list.innerHTML = '';

    docs.forEach(doc => {
      const card = document.createElement('div');
      card.className = 'doc-card';
      card.innerHTML = `
        <img class="doc-thumb" src="${doc.thumb || ''}" alt="缩略图">
        <div class="doc-info">
          <strong>${escapeHtml(doc.name)}</strong>
          <span>${formatDate(doc.createdAt)} · ${doc.pageCount} 页 · ${formatBytes(doc.size)}</span>
          <div class="doc-meta">
            <span class="doc-tag">${doc.ocrText ? '可搜索' : '扫描件'}</span>
          </div>
        </div>
        <div class="doc-actions">
          <button class="btn-download" title="下载">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3"/></svg>
          </button>
          <button class="btn-delete" title="删除">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>
          </button>
        </div>`;
      card.querySelector('.doc-info').onclick = () => Reader.open({ id: doc.id, name: doc.name, blob: doc.blob });
      card.querySelector('.doc-thumb').onclick = () => Reader.open({ id: doc.id, name: doc.name, blob: doc.blob });
      card.querySelector('.btn-download').onclick = e => {
        e.stopPropagation();
        downloadBlob(doc.blob, doc.name);
        toast('已下载 ' + doc.name);
      };
      card.querySelector('.btn-delete').onclick = async e => {
        e.stopPropagation();
        if (!confirm('确定删除「' + doc.name + '」？此操作不可撤销。')) return;
        await Core.DB.delete(doc.id);
        toast('文档已删除');
        renderLibrary();
      };
      list.appendChild(card);
    });
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  }

  async function importPdf(file) {
    if (!file || file.type !== 'application/pdf') return;
    try {
      toast('正在导入 PDF…');
      const blob = file.slice(0, file.size, 'application/pdf');
      const data = await blob.arrayBuffer();
      let thumb = '';
      let pageCount = 0;
      try {
        const pdf = await pdfjsLib.getDocument({ data: data.slice(0) }).promise;
        pageCount = pdf.numPages;
        const page = await pdf.getPage(1);
        const vp = page.getViewport({ scale: 0.3 });
        const c = document.createElement('canvas');
        c.width = Math.floor(vp.width); c.height = Math.floor(vp.height);
        await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
        thumb = c.toDataURL('image/jpeg', 0.6);
      } catch (e) { console.warn('Thumb generation failed', e); }
      await Core.DB.put({
        id: Core.uid(),
        name: file.name,
        createdAt: Date.now(),
        blob, thumb,
        pageCount: pageCount || 1,
        size: blob.size,
        ocrText: ''
      });
      toast('PDF 已导入文档库', 'success');
      renderLibrary();
    } catch (err) {
      console.error(err);
      toast('导入失败：' + err.message, 'error');
    }
  }

  /* ---------- 设置 ---------- */
  async function updateStorageInfo() {
    const docs = await Core.DB.all().catch(() => []);
    const bytes = docs.reduce((s, d) => s + (d.size || 0), 0);
    $('#storageInfo').textContent = `${docs.length} 份文档 · ${formatBytes(bytes)}`;
  }

  function savePrefs() {
    localStorage.setItem('huisao_prefs', JSON.stringify({
      dark: $('#darkModeToggle').checked,
      autoCrop: $('#autoCropToggle').checked,
      langs: APP_STATE.langs,
      enhance: APP_STATE.enhance,
      dpi: APP_STATE.dpi
    }));
  }

  function loadPrefs() {
    try {
      const p = JSON.parse(localStorage.getItem('huisao_prefs') || '{}');
      if (typeof p.dark === 'boolean') {
        $('#darkModeToggle').checked = p.dark;
        document.documentElement.dataset.theme = p.dark ? 'dark' : 'light';
      }
      if (typeof p.autoCrop === 'boolean') {
        $('#autoCropToggle').checked = p.autoCrop;
        APP_STATE.autoCrop = p.autoCrop;
      }
      if (Array.isArray(p.langs) && p.langs.length) {
        APP_STATE.langs = p.langs;
        $$('.lang-chip[data-lang]').forEach(c => c.classList.toggle('active', p.langs.includes(c.dataset.lang)));
      }
      if (p.enhance) {
        APP_STATE.enhance = p.enhance;
        $$('.lang-chip[data-enhance]').forEach(c => c.classList.toggle('active', c.dataset.enhance === p.enhance));
      }
      if (p.dpi) APP_STATE.dpi = p.dpi;
    } catch (e) {}
  }

  /* ---------- 初始化 ---------- */
  function init() {
    loadPrefs();

    $$('.nav-item').forEach(b => b.onclick = () => showView(b.dataset.view));
    $('#btnSettings').onclick = () => showView('settings');
    $('#btnGoScan').onclick = () => showView('scan');
    $('#btnImportPdf').onclick = () => $('#pdfInput').click();
    $('#pdfInput').onchange = e => { importPdf(e.target.files[0]); e.target.value = ''; };
    $('#librarySearch').oninput = renderLibrary;
    $('#btnSort').onclick = () => {
      sortDesc = !sortDesc;
      $('#btnSort').textContent = sortDesc ? '按时间排序 ▾' : '按时间排序 ▴';
      renderLibrary();
    };

    // 扫描模式
    $$('#scanMode .seg').forEach(b => b.onclick = () => {
      $$('#scanMode .seg').forEach(x => x.classList.remove('active'));
      b.classList.add('active');
      APP_STATE.scanMode = b.dataset.mode;
    });

    // 语言多选
    $$('#langChips .lang-chip').forEach(b => b.onclick = () => {
      b.classList.toggle('active');
      const active = $$('#langChips .lang-chip.active');
      if (!active.length) { b.classList.add('active'); toast('至少保留一种识别语言'); return; }
      APP_STATE.langs = active.map(x => x.dataset.lang);
      savePrefs();
    });

    // 增强模式单选
    $$('#enhanceChips .lang-chip').forEach(b => b.onclick = () => {
      $$('#enhanceChips .lang-chip').forEach(x => x.classList.remove('active'));
      b.classList.add('active');
      APP_STATE.enhance = b.dataset.enhance;
      savePrefs();
    });

    $('#btnOcrPreview').onclick = () => {
      const pages = Scanner.getQueue();
      if (!pages.length) { toast('请先扫描至少一页', 'error'); return; }
      runOcr(pages);
    };
    $('#btnCopyOcr').onclick = copyOcr;
    $('#btnOcrDownload').onclick = downloadOcrTxt;
    $('#btnOcrToPdf').onclick = () => createPdf(true);
    $('#btnCreatePdf').onclick = () => createPdf(false);
    $('#btnOcrClose').onclick = () => $('#ocrModal').classList.remove('open');

    $('#darkModeToggle').onchange = e => {
      document.documentElement.dataset.theme = e.target.checked ? 'dark' : 'light';
      savePrefs();
    };
    $('#autoCropToggle').onchange = e => { APP_STATE.autoCrop = e.target.checked; savePrefs(); };
    $('#btnLangSettings').onclick = () => showView('scan');
    const batchTargets = [0, 5, 10, 20];
    $('#btnBatchTarget').onclick = () => {
      const cur = Number($('#btnBatchTarget').dataset.n || 0);
      const next = batchTargets[(batchTargets.indexOf(cur) + 1) % batchTargets.length];
      $('#btnBatchTarget').dataset.n = String(next);
      $('#btnBatchTarget').textContent = next ? `${next} 页后自动识别` : '不限页数';
      Scanner.setTargetPages(next);
      toast(next ? `批量页数：${next} 页` : '批量页数：不限（15 秒无操作自动识别）');
    };

    $('#btnDpiSettings').onclick = () => {
      const opts = [200, 300, 400];
      const next = opts[(opts.indexOf(APP_STATE.dpi) + 1) % opts.length];
      APP_STATE.dpi = next;
      $('#btnDpiSettings').parentElement.querySelector('span').textContent = `高清 (${next} DPI)`;
      savePrefs();
      toast(`扫描分辨率已设为 ${next} DPI`);
    };
    $('#btnClearAll').onclick = async () => {
      if (!confirm('确定清空所有本地文档？此操作不可撤销。')) return;
      await Core.DB.clear();
      toast('所有文档已清空');
      updateStorageInfo();
      renderLibrary();
    };

    Scanner.init(() => {});
    Scanner.setBatchDoneHandler(() => batchFinish());
    Reader.init();

    if ('serviceWorker' in navigator) {
      window.addEventListener('load', () => {
        navigator.serviceWorker.register('./sw.js').catch(e => console.warn('SW registration failed', e));
      });
    }

    renderLibrary();
    updateStorageInfo();
  }

  document.addEventListener('DOMContentLoaded', init);

  return { init, showView, createPdf, runOcr };
})();
