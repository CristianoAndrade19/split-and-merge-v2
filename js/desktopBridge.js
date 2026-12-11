// Keep desktop lifecycle outside the HTML so the same verified shell works offline.
(function () {
  'use strict';
  if (!['localhost', '127.0.0.1'].includes(location.hostname) || location.protocol !== 'http:') return;
  let active = false;
  const headers = { 'X-SplitMerge-Request': '1' };
  const send = (path) => fetch(path, { method: 'POST', headers, keepalive: true, cache: 'no-store' }).catch(() => {});
  fetch('/api/ping', { headers, cache: 'no-store' })
    .then((response) => response.ok ? response.json() : null)
    .then((server) => {
      if (!server?.desktop) return;
      active = true;
      send('/api/open');
      const timer = setInterval(() => send('/api/heartbeat'), 2500);
      window.addEventListener('pagehide', () => {
        if (!active) return;
        active = false;
        clearInterval(timer);
        send('/api/closed');
      }, { once: true });
    }).catch(() => {});
})();
