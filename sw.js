// Split & Merge Studio: shell updates plus explicitly verified offline preparation.
const VERSION = '4.1.0';
const APP_CACHE = `sm-studio-shell-${VERSION}`;
const VERIFIED_CACHE = `sm-studio-verified-${VERSION}`;
const MODEL_CACHE = 'sm-mediapipe-local-0.10.18-models-v1';
const MANIFEST_URL = new URL('./assets/app-manifest.json', self.location.href).href;
const SCOPE_URL = new URL('./', self.location.href);

async function getManifest() {
  const response = await fetch(MANIFEST_URL, { cache: 'no-store' });
  if (!response.ok) throw new Error('Offline manifest unavailable');
  const manifest = await response.clone().json();
  if (manifest.version !== VERSION || !Array.isArray(manifest.assets)) throw new Error('Invalid offline manifest');
  return { manifest, response };
}

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(APP_CACHE);
    const { manifest, response } = await getManifest();
    const shell = manifest.assets.filter((asset) => !asset.path.startsWith('assets/vendor/'));
    // Fail installation if a shell dependency is missing, retaining the previous worker.
    for (const asset of shell) {
      const url = new URL(asset.path, SCOPE_URL).href;
      const result = await fetch(url, { cache: 'no-store' });
      if (!result.ok) throw new Error(`Missing app asset: ${asset.path}`);
      await cache.put(url, result);
    }
    await cache.put(MANIFEST_URL, response);
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    const keep = new Set([APP_CACHE, VERIFIED_CACHE, MODEL_CACHE]);
    const names = await caches.keys();
    await Promise.all(names.filter((name) =>
      (name.startsWith('sm-studio-') || name.startsWith('sm-mediapipe-')) && !keep.has(name)
    ).map((name) => caches.delete(name)));
    await self.clients.claim();
  })());
});

async function cachedAsset(request, url, model) {
  const verified = await caches.open(VERIFIED_CACHE);
  const clean = new URL(url);
  clean.search = '';
  clean.hash = '';
  if (request.mode === 'navigate') clean.pathname = new URL('index.html', SCOPE_URL).pathname;
  const cached = await verified.match(clean.href);
  if (model && cached) return cached;
  const cache = await caches.open(model ? MODEL_CACHE : APP_CACHE);
  if (model) {
    const modelHit = await cache.match(clean.href);
    if (modelHit) return modelHit;
  }
  try {
    const result = await fetch(request);
    if (result.ok) await cache.put(clean.href, result.clone());
    return result;
  } catch (_) {
    const hit = cached || await cache.match(clean.href);
    return hit || new Response('Recurso indisponível offline. Prepare o aplicativo nas configurações.', {
      status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== SCOPE_URL.origin || !url.pathname.startsWith(SCOPE_URL.pathname)) return;
  const relative = url.pathname.slice(SCOPE_URL.pathname.length);
  if (/^api\//i.test(relative) || request.headers.get('X-SplitMerge-Verify') === '1') return;
  // Keep saved photos, project archives, profiles and unknown routes out of the cache.
  if (request.mode !== 'navigate' && !/^(js\/|css\/|assets\/|index\.html$|manifest\.webmanifest$|sw\.js$|prompt_[^/]+\.txt$)/.test(relative)) return;
  event.respondWith(cachedAsset(request, url, relative.startsWith('assets/vendor/')));
});

self.addEventListener('message', (event) => {
  if (event.data?.type === 'CLEAR_CACHES') {
    event.waitUntil(caches.keys().then((names) => Promise.all(names.filter((name) =>
      name.startsWith('sm-studio-') || name.startsWith('sm-mediapipe-')
    ).map((name) => caches.delete(name)))));
  }
});
