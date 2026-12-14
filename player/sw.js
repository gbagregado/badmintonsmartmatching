// Bump CACHE_VERSION when the precache list changes. App files are fetched
// network-first, so normal deploys reach players without a bump.
const CACHE_VERSION = 'v12';
const CACHE_NAME = `badminton-player-${CACHE_VERSION}`;
const ASSETS = [
  '/player/',
  '/player/index.html',
  '/player/manifest.json',
  '/player/css/player.css',
  '/player/js/icons.js',
  '/player/js/player-cloud.js',
  '/player/js/player-tips.js',
  '/player/js/player-stats.js',
  '/player/js/player-account.js',
  '/player/js/player-app.js',
  '/js/fairness.js',
  '/js/dialog.js',
  '/js/money.js',
  '/js/levels.js',
  '/js/ai-client.js',
  '/player/icons/icon-192.png',
  '/player/icons/icon-512.png',
];

self.addEventListener('install', e => {
  e.waitUntil(
    caches.open(CACHE_NAME).then(cache => cache.addAll(ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  // Only handle same-origin GETs. Supabase API/realtime and CDN requests go
  // straight to the network, so offline failures surface as real errors
  // instead of a fake empty response.
  if (req.method !== 'GET' || new URL(req.url).origin !== self.location.origin) return;

  // Network-first: always serve the latest deploy, fall back to cache offline.
  e.respondWith(
    fetch(req)
      .then(res => {
        if (res.ok) {
          const clone = res.clone();
          caches.open(CACHE_NAME).then(c => c.put(req, clone));
        }
        return res;
      })
      .catch(() => caches.match(req).then(cached => cached || Response.error()))
  );
});
