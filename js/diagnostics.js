(function (global) {
  'use strict';
  const samples = new Map();
  let longTasks = 0, longestTaskMs = 0;
  function record(name, ms) {
    if (!Number.isFinite(ms)) return;
    const list = samples.get(name) || [];
    list.push(ms); if (list.length > 120) list.shift(); samples.set(name, list);
  }
  function measure(name, fn) { const start = performance.now(); try { return fn(); } finally { record(name, performance.now() - start); } }
  async function measureAsync(name, fn) { const start = performance.now(); try { return await fn(); } finally { record(name, performance.now() - start); } }
  function report() {
    const operations = {};
    for (const [name, values] of samples) {
      const sorted = values.slice().sort((a, b) => a - b);
      operations[name] = { count: values.length, medianMs: sorted[Math.floor(sorted.length / 2)], p95Ms: sorted[Math.ceil(sorted.length * .95) - 1], maxMs: sorted.at(-1) };
    }
    return { version: 1, operations, longTasks, longestTaskMs, heapBytes: performance.memory?.usedJSHeapSize || null,
      engine: global.SplitMergeEngine?.getPerformanceMetrics?.() || null,
      storage: global.SplitMergeStorage?.getStorageStats?.() || null };
  }
  try {
    new PerformanceObserver(list => { for (const entry of list.getEntries()) { longTasks++; longestTaskMs = Math.max(longestTaskMs, entry.duration); } }).observe({ type: 'longtask', buffered: true });
  } catch (_) {}
  global.SplitMergeDiagnostics = { record, measure, measureAsync, report, reset: () => { samples.clear(); longTasks = 0; longestTaskMs = 0; } };
})(window);
