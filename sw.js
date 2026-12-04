// Split & Merge Studio — Offline Service Worker (v4.0)
const APP_CACHE = 'sm-studio-v4.0';
const AI_CACHE = 'sm-mediapipe-v1';

const APP_ASSETS = [
  './',
  './index.html',
  './css/styles.css',
  './manifest.webmanifest',
  './assets/icon.svg',
  './js/types.js',
  './js/geometry.js',
  './js/imageOps.js',
  './js/seamMerge.js',
  './js/skinMatch.js',
  './js/detailPolish.js',
  './js/viewport.js',
  './js/prompts.js',
  './js/storage.js',
  './js/faceSegmenter.js',
  './js/engineBridge.js',
  './js/computeWorker.js',
  './js/studioPro.js',
  './js/app.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(APP_CACHE)
      .then((cache) =>
        Promise.allSettled(
          APP_ASSETS.map((url) => cache.add(new Request(url, { cache: 'reload' })).catch(() => null))
        )
      )
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((k) => k !== APP_CACHE && k !== AI_CACHE)
            .map((k) => caches.delete(k))
        )
      )
      .then(() => self.clients.claim())
  );
});

function isMediaPipeAsset(url) {
  const h = url.hostname;
  const p = url.pathname;
  return (
    h.includes('cdn.jsdelivr.net') ||
    h.includes('storage.googleapis.com') ||
    h.includes('unpkg.com') ||
    p.endsWith('.tflite') ||
    p.endsWith('.task') ||
    p.endsWith('.wasm')
  );
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (!req || req.method !== 'GET') return;

  let url;
  try {
    url = new URL(req.url);
  } catch (_) {
    return;
  }

  if (url.pathname.includes('/api/')) return;
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return;

  // MediaPipe ESM, WASM and .tflite models: Cache-First so AI works offline after 1st load
  if (isMediaPipeAsset(url)) {
    event.respondWith(
      caches.open(AI_CACHE).then((cache) =>
        cache.match(req).then((cached) => {
          if (cached) return cached;
          return fetch(req).then((res) => {
            if (res && (res.ok || res.type === 'opaque')) {
              cache.put(req, res.clone()).catch(() => {});
            }
            return res;
          });
        })
      )
    );
    return;
  }

  // Same-origin app shell & scripts: Network-First with Offline Cache fallback
  if (url.origin === self.location.origin) {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok) {
            caches.open(APP_CACHE).then((cache) => cache.put(req, res.clone())).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match(req))
    );
  }
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'CLEAR_CACHES') {
    caches.keys().then((keys) => Promise.all(keys.map((k) => caches.delete(k))));
  }
});
