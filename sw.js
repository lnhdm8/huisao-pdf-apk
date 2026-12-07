/* 慧扫 PDF — Service Worker：缓存应用壳与第三方库，支持离线启动 */
const CACHE = 'huisao-pdf-v2';
const APP_SHELL = [
  './', './index.html', './manifest.json',
  './css/style.css',
  './js/core.js', './js/vision.js', './js/scanner.js', './js/reader.js', './js/app.js',
  './icons/icon-192.png', './icons/icon-512.png'
];
const CDN = [
  'https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js',
  'https://cdn.jsdelivr.net/npm/jspdf@2.5.2/dist/jspdf.umd.min.js'
];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE)
      .then(c => Promise.allSettled([
        c.addAll(APP_SHELL),
        ...CDN.map(url => c.add(new Request(url, { mode: 'no-cors' })).catch(() => null))
      ]))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin && !CDN.some(c => c.startsWith(url.origin))) return;

  // 缓存优先，网络回退
  e.respondWith(
    caches.match(req).then(cached => {
      if (cached) return cached;
      return fetch(req).then(res => {
        if (res && (res.status === 200 || res.type === 'opaque')) {
          const copy = res.clone();
          caches.open(CACHE).then(c => c.put(req, copy)).catch(() => {});
        }
        return res;
      }).catch(() => cached);
    })
  );
});
