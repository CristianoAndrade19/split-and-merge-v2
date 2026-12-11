// @ts-check
// Web Worker dedicado para cálculos pesados das Etapas 5, 5.5 e 6 sem travar a UI (60 FPS no Mobile)
/* global importScripts, SplitMergeGeometry, SplitMergeSeam, SplitMergeDetailPolish, SplitMergeSkinPost */

importScripts(
  './geometry.js',
  './imageOps.js',
  './seamMerge.js',
  './detailPolish.js',
  './skinMatch.js'
);

/**
 * Converts an RGBA ArrayBuffer into an OffscreenCanvas for worker pixel pipelines.
 * @param {ArrayBuffer} buf
 * @param {number} W
 * @param {number} H
 * @returns {any}
 */
function rgbaToOffscreen(buf, W, H) {
  if (!(buf instanceof ArrayBuffer) || buf.byteLength !== W * H * 4) {
    throw new Error('Invalid input pixel buffer');
  }
  const c = new OffscreenCanvas(W, H);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    c.width = c.height = 0;
    throw new Error('Worker canvas context unavailable');
  }
  try {
    const img = new ImageData(new Uint8ClampedArray(buf), W, H);
    ctx.putImageData(img, 0, 0);
  } catch (err) {
    c.width = c.height = 0;
    throw err;
  }
  return c;
}

/**
 * Extracts raw RGBA pixels as a Uint8ClampedArray whose .buffer can be zero-copy transferred.
 * @param {any} canvas
 * @param {number} W
 * @param {number} H
 * @returns {Uint8ClampedArray}
 */
function offscreenToRgba(canvas, W, H) {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Worker output context unavailable');
  return ctx.getImageData(0, 0, W, H).data;
}

// The budget bounds retained inputs/analysis, not the temporary output of a running job.
const retained = new Map();
let retainedBytes = 0;
let retainedBudget = 128 * 1024 * 1024;
let jobCacheHits = 0;

function cachedValue(key) {
  const entry = retained.get(key);
  if (!entry) return null;
  retained.delete(key);
  retained.set(key, entry);
  jobCacheHits++;
  return entry.value;
}

function retainValue(key, value, bytes, kind) {
  const old = retained.get(key);
  if (old) {
    retainedBytes -= old.bytes;
    if (old.kind === 'rgba' && old.value !== value) old.value.width = old.value.height = 0;
    retained.delete(key);
  }
  retained.set(key, { value, bytes, kind });
  retainedBytes += bytes;
  return value;
}

function trimRetainedCache() {
  while (retainedBytes > retainedBudget && retained.size) {
    const [key, entry] = retained.entries().next().value;
    retained.delete(key);
    retainedBytes -= entry.bytes;
    if (entry.kind === 'rgba') entry.value.width = entry.value.height = 0;
  }
}

function cacheReport() {
  return {
    cachedResourceIds: [...retained].filter(([, entry]) => entry.kind === 'rgba' || entry.kind === 'u8').map(([key]) => key),
    cache: { bytes: retainedBytes, budget: retainedBudget, hits: jobCacheHits, entries: retained.size },
  };
}

self.onmessage = function (e) {
  const msg = e.data || {};
  const { jobId, type, payload } = msg;
  const ownedCanvases = new Set();
  const resources = {};
  const resourceIds = {};
  const persistent = !!payload?.resources;
  const now = () => typeof performance !== 'undefined' ? performance.now() : Date.now();
  const startedAt = now();
  jobCacheHits = 0;
  const progress = (phase, value) => { if (persistent) self.postMessage({ jobId, progress: { phase, value } }); };
  const inputCanvas = (pixels, W, H) => {
    const canvas = rgbaToOffscreen(pixels, W, H);
    ownedCanvases.add(canvas);
    return canvas;
  };
  const trackOutput = canvas => {
    // Engine fallback can return an input; cached inputs must remain owned by the cache.
    if (![...retained.values()].some(entry => entry.value === canvas)) ownedCanvases.add(canvas);
    return canvas;
  };
  const distance = (mask, id, target, W, H) => {
    const key = id ? `edt:${id}:${target}` : null;
    const found = key && cachedValue(key);
    if (found) return found;
    const edt = self.SplitMergeGeometry.computeEDT2DSq(mask, target, W, H);
    return key ? retainValue(key, edt, edt.byteLength, 'edt') : edt;
  };
  const reply = (message, transfers = []) => {
    trimRetainedCache();
    self.postMessage({ jobId, ...message, ...(persistent ? cacheReport() : {}), computeMs: Math.round((now() - startedAt) * 10) / 10 }, transfers);
  };

  try {
    const W = payload && payload.W, H = payload && payload.H;
    if (!Number.isInteger(W) || !Number.isInteger(H) || W <= 0 || H <= 0 || !Number.isSafeInteger(W * H)) {
      throw new Error('Invalid Worker image dimensions');
    }
    retainedBudget = Math.max(16 * 1024 * 1024, Math.min(512 * 1024 * 1024, Number(payload.cacheBudgetBytes) || retainedBudget));
    if (persistent) {
      for (const [name, entry] of Object.entries(payload.resources)) {
        if (!entry) { resources[name] = null; continue; }
        if (entry.W !== W || entry.H !== H || typeof entry.id !== 'string' || !['rgba', 'u8'].includes(entry.kind)) {
          throw new Error('Invalid Worker resource descriptor');
        }
        resourceIds[name] = entry.id;
        const bytes = W * H * (entry.kind === 'rgba' ? 4 : 1);
        if (entry.data) {
          if (!(entry.data instanceof ArrayBuffer) || entry.data.byteLength !== bytes) throw new Error('Invalid resource pixels');
          const value = entry.kind === 'rgba' ? rgbaToOffscreen(entry.data, W, H) : new Uint8Array(entry.data);
          resources[name] = retainValue(entry.id, value, bytes, entry.kind);
        } else {
          const value = cachedValue(entry.id);
          if (!value) throw new Error('Worker resource no longer cached');
          resources[name] = value;
        }
      }
    }
    const mergeFaceMask = persistent ? resources.mergeMask : payload.mergeFaceMask;
    const origFaceMask1 = persistent ? resources.originalMask : payload.origFaceMask1;
    if (!mergeFaceMask || mergeFaceMask.length !== W * H || (origFaceMask1 && origFaceMask1.length !== W * H)) {
      throw new Error('Invalid Worker image mask');
    }
    const original = () => persistent ? resources.original : inputCanvas(payload.origRgba, W, H);
    const { options = {}, mergeBox } = payload;
    const Seam = self.SplitMergeSeam, DetailPolish = self.SplitMergeDetailPolish, SkinPost = self.SplitMergeSkinPost;
    progress('distance', .15);
    const edtToOutsideSq = distance(mergeFaceMask, resourceIds.mergeMask, 0, W, H);
    progress('process', .35);
    let outCanvas, metrics = null, diagnostics = null, maskPreviewCanvas = null;

    if (type === 'step5_merge') {
      const faceCanvas = persistent ? resources.face : inputCanvas(payload.faceRgba, W, H);
      const bodyCanvas = persistent ? resources.body : inputCanvas(payload.bodyRgba, W, H);
      const origCanvas = original();
      const edtInsideOrigFaceSq = options.protectCoreFace && origFaceMask1
        ? distance(origFaceMask1, resourceIds.originalMask, 0, W, H) : null;
      const geometryKey = persistent ? `merge:${resourceIds.mergeMask}:${resourceIds.originalMask}:` +
        JSON.stringify([mergeBox, options.radiusPx, options.protectCoreFace]) : null;
      const geometryCache = geometryKey ? (cachedValue(geometryKey) || {}) : null;
      outCanvas = trackOutput(Seam.mergeFinalAdvanced({ facePreciseCanvas: faceCanvas,
        geometryCache,
        corpoSemBordasCanvas: bodyCanvas, origFullCanvas: origCanvas, mergeFaceMask,
        origFaceMask1: origFaceMask1 || null, edtToOutsideSq, edtInsideOrigFaceSq,
        mergeBox: mergeBox || null, options }));
      if (geometryKey && geometryCache.byteLength) retainValue(geometryKey, geometryCache, geometryCache.byteLength, 'geometry');
    } else if (type === 'step55_details') {
      const finalCanvas = persistent ? resources.final : inputCanvas(payload.finalRgba, W, H);
      const origCanvas = original();
      const restoreOrigMask = persistent ? resources.restoreMask : payload.restoreOrigMask;
      if (restoreOrigMask && restoreOrigMask.length !== W * H) throw new Error('Invalid restore mask');
      const metricsKey = persistent ? `details:${resourceIds.final}:${resourceIds.original}:${resourceIds.mergeMask}` : null;
      metrics = payload.metrics || (metricsKey && cachedValue(metricsKey));
      if (!metrics && typeof DetailPolish.analyzeDetailMetrics === 'function') {
        metrics = DetailPolish.analyzeDetailMetrics(finalCanvas, origCanvas, mergeFaceMask, edtToOutsideSq);
        if (metricsKey) retainValue(metricsKey, metrics, 2048, 'metrics');
      }
      const result = DetailPolish.applyDetailPolish({ inputFinalCanvas: finalCanvas, origImg1Canvas: origCanvas,
        mergeFaceMask, edtToOutsideSq, mergeBox: mergeBox || null, restoreOrigMask: restoreOrigMask || null,
        options, metrics: metrics || null });
      outCanvas = trackOutput(result.canvas);
      metrics = result.metrics;
    } else if (type === 'step6_skin') {
      const finalCanvas = persistent ? resources.final : inputCanvas(payload.finalRgba, W, H);
      const origCanvas = original();
      const analysisKey = persistent ? `skin:${resourceIds.final}:${resourceIds.original}:${resourceIds.mergeMask}:${resourceIds.originalMask}:` +
        JSON.stringify([payload.faceSamples || [], payload.bodySamples || [], options.maskSelectivity, options.protectFeatures]) : null;
      const analysisCache = analysisKey ? (cachedValue(analysisKey) || {}) : null;
      const result = SkinPost.applySkinPostProcess({ inputFinalCanvas: finalCanvas, origImg1Canvas: origCanvas,
        analysisCache,
        mergeFaceMask, origFaceMask1: origFaceMask1 || null, edtToOutsideSq,
        faceSamples: payload.faceSamples || [], bodySamples: payload.bodySamples || [],
        options, generateMaskPreview: Boolean(payload.generateMaskPreview) });
      if (analysisKey && analysisCache.ready) retainValue(analysisKey, analysisCache, analysisCache.byteLength || 0, 'analysis');
      outCanvas = trackOutput(result.canvas);
      diagnostics = result.diagnostics;
      maskPreviewCanvas = result.maskPreviewCanvas;
      if (maskPreviewCanvas) trackOutput(maskPreviewCanvas);
    } else throw new Error(`Unknown worker job type: ${type}`);

    progress('encode', .9);
    const outRgba = offscreenToRgba(outCanvas, W, H), transfers = [outRgba.buffer];
    const maskRgba = maskPreviewCanvas ? offscreenToRgba(maskPreviewCanvas, W, H).buffer : null;
    if (maskRgba) transfers.push(maskRgba);
    reply({ ok: true, result: { W, H, outRgba: outRgba.buffer, maskRgba, metrics, diagnostics } }, transfers);
  } catch (err) {
    reply({ ok: false, error: err instanceof Error ? err.message : String(err) });
  } finally {
    for (const canvas of ownedCanvases) canvas.width = canvas.height = 0;
  }
};
