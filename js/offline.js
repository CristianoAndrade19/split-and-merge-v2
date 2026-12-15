// @ts-check
(function (global) {
  'use strict';

  const VERSION = '4.1.1';
  const CACHE_NAME = `sm-studio-verified-${VERSION}`;
  const MANIFEST_PATH = './assets/app-manifest.json';
  const listeners = new Set();
  let controller = null;
  let operation = null;
  let status = { state: 'idle', ready: false, completed: 0, total: 0, bytes: 0, totalBytes: 0, error: '' };

  function publish(patch) {
    status = { ...status, ...patch };
    for (const listener of listeners) {
      try { listener({ ...status }); } catch (_) {}
    }
    return { ...status };
  }

  function supported() {
    return Boolean(global.isSecureContext && global.caches && global.crypto?.subtle && global.navigator?.serviceWorker);
  }

  function assetUrl(path) {
    const url = new URL(path, document.baseURI);
    const base = new URL('.', document.baseURI);
    if (url.origin !== base.origin || !url.pathname.startsWith(base.pathname) ||
        url.search || url.hash || path.split('/').some((part) => part === '..')) {
      throw new Error('Caminho inválido no manifesto offline.');
    }
    return url.href;
  }

  async function digest(bytes) {
    const hash = await crypto.subtle.digest('SHA-256', bytes);
    return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
  }

  async function verifyResponse(response, asset) {
    if (!response?.ok) return null;
    const bytes = await response.arrayBuffer();
    if (bytes.byteLength !== asset.bytes || await digest(bytes) !== asset.sha256) return null;
    return new Response(bytes, { status: 200, headers: response.headers });
  }

  async function readManifest(cache, signal, allowNetwork) {
    const url = assetUrl(MANIFEST_PATH);
    let response = null;
    if (allowNetwork) {
      response = await fetch(url, { cache: 'no-store', signal, headers: { 'X-SplitMerge-Verify': '1' } });
      if (!response.ok) throw new Error('Manifesto offline indisponível. Execute o build para atualizar os ativos.');
    } else response = await cache.match(url);
    if (!response) throw new Error('Prepare o aplicativo antes de verificar o modo offline.');
    const manifest = await response.clone().json();
    if (manifest.version !== VERSION || !Array.isArray(manifest.assets) || !manifest.assets.length ||
        manifest.assets.some((asset) => !asset.path || !Number.isSafeInteger(asset.bytes) || asset.bytes < 0 ||
          !/^[a-f0-9]{64}$/.test(asset.sha256))) throw new Error('Manifesto offline inválido ou de outra versão.');
    for (const asset of manifest.assets) assetUrl(asset.path);
    return { manifest, response, url };
  }

  async function ensureController(signal) {
    if (navigator.serviceWorker.controller) return;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => done(new Error('O modo offline ainda está iniciando. Tente novamente.')), 12000);
      const check = () => { if (navigator.serviceWorker.controller) done(); };
      const abort = () => done(new DOMException('Cancelado', 'AbortError'));
      const done = (error) => {
        clearTimeout(timer);
        navigator.serviceWorker.removeEventListener('controllerchange', check);
        signal.removeEventListener('abort', abort);
        error ? reject(error) : resolve(true);
      };
      navigator.serviceWorker.addEventListener('controllerchange', check);
      signal.addEventListener('abort', abort, { once: true });
      check();
    });
  }

  function run(allowNetwork) {
    if (operation) return operation;
    if (!supported()) return Promise.resolve(publish({ state: 'unsupported', ready: false,
      error: 'Para guardar o aplicativo offline, use HTTPS ou localhost. Os modelos locais continuam disponíveis pelo servidor.' }));
    controller = new AbortController();
    const signal = controller.signal;
    operation = (async () => {
      publish({ state: allowNetwork ? 'preparing' : 'checking', ready: false, completed: 0, total: 0, bytes: 0, totalBytes: 0, error: '' });
      try {
        await ensureController(signal);
        const cache = await caches.open(CACHE_NAME);
        const { manifest, response, url } = await readManifest(cache, signal, allowNetwork);
        publish({ total: manifest.assets.length, totalBytes: manifest.assets.reduce((sum, asset) => sum + asset.bytes, 0) });
        for (const asset of manifest.assets) {
          if (signal.aborted) throw new DOMException('Cancelado', 'AbortError');
          const url = assetUrl(asset.path);
          let verified = await verifyResponse(await cache.match(url), asset);
          if (!verified && allowNetwork) {
            const response = await fetch(url, { signal, cache: 'no-store', headers: { 'X-SplitMerge-Verify': '1' } });
            verified = await verifyResponse(response, asset);
            if (!verified) throw new Error(`Arquivo ausente ou diferente do manifesto: ${asset.path}`);
            await cache.put(url, verified);
          }
          if (!verified) throw new Error(`Arquivo offline ausente ou corrompido: ${asset.path}`);
          publish({ completed: status.completed + 1, bytes: status.bytes + asset.bytes });
          // Yield between files; never retain all model byte arrays together.
          await new Promise((resolve) => setTimeout(resolve, 0));
        }
        if (signal.aborted) throw new DOMException('Cancelado', 'AbortError');
        if (allowNetwork) await cache.put(url, response);
        return publish({ state: 'ready', ready: true });
      } catch (error) {
        return publish({ state: error?.name === 'AbortError' ? 'cancelled' : 'error', ready: false,
          error: error?.name === 'AbortError' ? 'Preparação cancelada; arquivos já verificados foram mantidos.' : String(error?.message || error) });
      } finally {
        controller = null;
        operation = null;
      }
    })();
    return operation;
  }

  const SESSION_KEY = 'sm_lan_session_v1';
  let token = '';
  try { token = sessionStorage.getItem(SESSION_KEY) || ''; } catch (_) {}
  let apiStatus = { available: false, requiresPairing: false, paired: false };

  async function apiRequest(path, options = {}) {
    const url = new URL(path, location.href);
    if (url.origin !== location.origin || !url.pathname.toLowerCase().startsWith('/api/')) {
      throw new Error('A sessão local só pode ser usada nas APIs deste servidor.');
    }
    const headers = new Headers(options.headers || {});
    headers.set('X-SplitMerge-Request', '1');
    if (token) headers.set('X-SplitMerge-Session', token);
    const response = await fetch(url, { ...options, headers, redirect: 'error' });
    if (response.status === 401) {
      token = '';
      try { sessionStorage.removeItem(SESSION_KEY); } catch (_) {}
      apiStatus = { available: true, requiresPairing: true, paired: false };
      global.dispatchEvent(new CustomEvent('splitmerge:pairing-required'));
    }
    return response;
  }

  async function getApiStatus() {
    try {
      const response = await apiRequest('/api/pairing-status', { cache: 'no-store' });
      if (!response.ok) return apiStatus = { available: false, requiresPairing: false, paired: false };
      const result = await response.json();
      return apiStatus = { available: true, requiresPairing: Boolean(result.requiresPairing), paired: Boolean(result.paired) };
    } catch (_) {
      return apiStatus = { available: false, requiresPairing: false, paired: false };
    }
  }

  async function pair(pin) {
    const response = await apiRequest('/api/pair', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pin: String(pin || '').trim() }),
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok || !result.token) throw new Error(result.error || 'Não foi possível parear. Confira o PIN no computador servidor.');
    token = result.token;
    try { sessionStorage.setItem(SESSION_KEY, token); } catch (_) {}
    return getApiStatus();
  }

  global.SplitMergeLocalApi = {
    request: apiRequest, status: getApiStatus, pair,
    unpair: async () => {
      try { await apiRequest('/api/unpair', { method: 'POST' }); } finally {
        token = ''; try { sessionStorage.removeItem(SESSION_KEY); } catch (_) {}
      }
      return getApiStatus();
    },
  };
  global.SplitMergeOffline = {
    prepare: () => run(true), verify: () => run(false), getStatus: () => ({ ...status }),
    cancel: () => controller?.abort(),
    subscribe: (listener) => { listeners.add(listener); listener({ ...status }); return () => listeners.delete(listener); },
    releaseModels: () => global.SplitMergeFaceSeg?.releaseResources(),
  };
})(window);
