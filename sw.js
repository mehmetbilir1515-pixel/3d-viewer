// 3D Viewer service worker: offline app shell + cached CDN libraries.
// Bump VERSION whenever app files change so phones pick up the update.
const VERSION = 'v1.1.0';
const SHELL = `3dv-shell-${VERSION}`;
const CDN = '3dv-cdn-v1';
const SHELL_FILES = [
  './', 'index.html', 'manifest.webmanifest', 'css/app.css',
  'js/app.js', 'js/i18n.js', 'js/geom.js', 'js/topology.js', 'js/loaders.js', 'js/occt-worker.js',
  'js/controls.js', 'js/viewer.js', 'js/section.js', 'js/measure.js', 'js/viewcube.js', 'js/sample.js', 'js/storage.js',
  'icons/icon.svg', 'icons/icon-192.png', 'icons/icon-180.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(SHELL).then((c) => c.addAll(SHELL_FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('3dv-shell-') && k !== SHELL).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // CDN (three.js, three-mesh-bvh, OpenCascade wasm): cache-first, versions are pinned in the URLs
  if (url.hostname === 'cdn.jsdelivr.net') {
    e.respondWith(
      caches.open(CDN).then(async (c) => {
        const hit = await c.match(req);
        if (hit) return hit;
        const res = await fetch(req);
        if (res.ok) c.put(req, res.clone());
        return res;
      })
    );
    return;
  }
  if (url.origin !== self.location.origin) return;
  // desktop launcher: model files opened from disk and its control endpoints are never cached
  if (url.pathname.startsWith('/__desktop/')) return;
  // app shell: network-first so updates arrive immediately, cache as offline fallback
  e.respondWith(
    fetch(req)
      .then((res) => {
        if (res.ok) { const copy = res.clone(); caches.open(SHELL).then((c) => c.put(req, copy)); }
        return res;
      })
      .catch(() => caches.match(req, { ignoreSearch: true }).then((r) => r || caches.match('index.html')))
  );
});
