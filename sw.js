// Service worker: keeps the admin website's pages, styles, scripts and images so
// they open without internet. Data does not go through here: API requests are
// never cached (offline records use IndexedDB, see js/shared/offline.js).
// The build (scripts/build-frontend.mjs) fills in VERSION and PRECACHE.
const VERSION = 'dev';
const PRECACHE = [];
const CACHE = 'pwss-site-' + VERSION;
const NETWORK_TIMEOUT_MS = 4000;
const CDN_HOSTS = ['cdn.jsdelivr.net', 'fonts.googleapis.com', 'fonts.gstatic.com'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      // One missing file must not stop the rest from being saved.
      .then((cache) => Promise.all(PRECACHE.map((url) => cache.add(url).catch(() => {}))))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((key) => key.startsWith('pwss-site-') && key !== CACHE).map((key) => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

function withTimeout(promise) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), NETWORK_TIMEOUT_MS);
    promise.then((value) => { clearTimeout(timer); resolve(value); }, (error) => { clearTimeout(timer); reject(error); });
  });
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  // Never cache data or the worker itself.
  if (url.pathname.includes('/api/') || url.pathname.endsWith('/sw.js')) return;
  const sameSite = url.origin === self.location.origin;
  if (!sameSite && !CDN_HOSTS.includes(url.hostname)) return;

  // Online: always the newest file (and refresh the saved copy). Offline or slow:
  // the saved copy. Pages with ?id=… share one saved copy per page.
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    try {
      // Same-site files are always checked with the server (cheap with ETags), so an
      // old copy in the browser's HTTP cache is never used after an update.
      // (A page navigation cannot be copied with options, so it is fetched by its URL.)
      const response = await withTimeout(!sameSite ? fetch(request)
        : request.mode === 'navigate' ? fetch(request.url, { cache: 'no-cache', credentials: 'same-origin' })
          : fetch(request, { cache: 'no-cache' }));
      if (response.ok || response.type === 'opaque') {
        const key = request.mode === 'navigate' ? url.origin + url.pathname : request;
        await cache.put(key, response.clone());
      }
      return response;
    } catch {
      const saved = await cache.match(request, { ignoreSearch: request.mode === 'navigate' });
      if (saved) return saved;
      if (request.mode === 'navigate') {
        return new Response(
          '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
          '<title>Offline</title><body style="font-family:system-ui;padding:40px;text-align:center">' +
          '<h1>You are offline</h1><p>This page was not saved on this computer yet. ' +
          'Open it once while online so it is available offline next time.</p></body>',
          { headers: { 'Content-Type': 'text/html; charset=utf-8' } },
        );
      }
      return Response.error();
    }
  })());
});
