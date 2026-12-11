'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const source = (name) => fs.readFileSync(path.join(root, 'js', name), 'utf8');
const nativeTypes = { ArrayBuffer, Uint8Array, Uint8ClampedArray, Float32Array, Float64Array, Int32Array };

function canvas(width = 2, height = 2) {
  return {
    width, height,
    getContext() {
      return {
        getImageData() { return { data: new Uint8ClampedArray(width * height * 4).fill(127) }; },
        putImageData() {}, clearRect() {}, drawImage() {},
      };
    },
  };
}

function bridgeHarness({ supported = true, gl = null } = {}) {
  const timers = new Map();
  const instances = [];
  let nextTimer = 1;
  class FakeWorker {
    constructor() { this.posted = []; this.terminated = false; this.cachedIds = new Set(); instances.push(this); }
    postMessage(message, transfers) {
      this.posted.push(structuredClone(message, { transfer: transfers }));
    }
    terminate() { this.terminated = true; }
    respond(index, response) {
      this.onmessage({ data: { jobId: this.posted[index].jobId, ...response } });
    }
    succeed(index) {
      const { W, H } = this.posted[index].payload;
      for (const r of Object.values(this.posted[index].payload.resources || {})) if (r) this.cachedIds.add(r.id);
      this.respond(index, { ok: true, cachedResourceIds: [...this.cachedIds],
        result: { W, H, outRgba: new ArrayBuffer(W * H * 4) } });
    }
  }
  const window = { SplitMergeImageOps: {
    createCanvas: canvas,
    releaseCanvas(c) { c.width = c.height = 0; },
  } };
  const context = vm.createContext({
    ...nativeTypes, window, console, performance,
    location: { protocol: 'http:' },
    Worker: supported ? FakeWorker : undefined,
    OffscreenCanvas: supported ? function () {} : undefined,
    ImageData: class { constructor(data, width, height) { Object.assign(this, { data, width, height }); } },
    setTimeout(fn, delay) { const id = nextTimer++; timers.set(id, { fn, delay }); return id; },
    clearTimeout(id) { timers.delete(id); },
    ...(gl ? { document: { createElement() { return { width: 0, height: 0, getContext: () => gl }; } } } : {}),
  });
  vm.runInContext(source('engineBridge.js'), context);
  const params = {
    facePreciseCanvas: canvas(), corpoSemBordasCanvas: canvas(), origFullCanvas: canvas(),
    inputFinalCanvas: canvas(), origImg1Canvas: canvas(), mergeFaceMask: new Uint8Array([1, 1, 0, 0]),
    origFaceMask1: new Uint8Array([1, 0, 0, 0]), options: {},
  };
  return { engine: window.SplitMergeEngine, worker: instances[0], instances, timers, params };
}

const geometryContext = vm.createContext({ ...nativeTypes, self: {} });
vm.runInContext(source('geometry.js'), geometryContext);
const geometry = geometryContext.self.SplitMergeGeometry;

function transformPoint(point, t, sw, sh, w, h) {
  const scale = Math.min(w / sw, h / sh) * t.scale;
  const angle = t.rotation * Math.PI / 180;
  const x = (point.x - sw / 2) * scale;
  const y = (point.y - sh / 2) * scale;
  return { x: w / 2 + t.x + x * Math.cos(angle) - y * Math.sin(angle),
    y: h / 2 + t.y + x * Math.sin(angle) + y * Math.cos(angle) };
}

for (const c of [
  { name: 'upper limit', target: [{ x: 120, y: 150 }, { x: 280, y: 150 }], source: [{ x: 30, y: 40 }, { x: 40, y: 40 }], dimensions: [1000, 1000, 1000, 1000], scale: 8 },
  { name: 'lower limit with rotation', target: [{ x: 100, y: 102 }, { x: 102, y: 100 }], source: [{ x: 30, y: 40 }, { x: 430, y: 40 }], dimensions: [1000, 1000, 1000, 1000], scale: .1 },
  { name: 'fitted source aspect ratio', target: [{ x: 120, y: 150 }, { x: 280, y: 170 }], source: [{ x: 30, y: 40 }, { x: 60, y: 43 }], dimensions: [2000, 1000, 1000, 1000], scale: 8 },
]) {
  test(`eye alignment preserves midpoint at ${c.name}`, () => {
    const t = geometry.computeSimilarityTransformFromEyes(...c.target, ...c.source, ...c.dimensions);
    assert.equal(t.scale, c.scale);
    const mid = { x: (c.source[0].x + c.source[1].x) / 2, y: (c.source[0].y + c.source[1].y) / 2 };
    const rendered = transformPoint(mid, t, ...c.dimensions);
    assert.ok(Math.abs(rendered.x - (c.target[0].x + c.target[1].x) / 2) <= .051);
    assert.ok(Math.abs(rendered.y - (c.target[0].y + c.target[1].y) / 2) <= .051);
  });
}

test('normal eye alignment maps both eyes without changing proportions', () => {
  const a = { x: 200, y: 300 }, b = { x: 400, y: 300 };
  const c = { x: 50, y: 60 }, d = { x: 150, y: 60 };
  const t = geometry.computeSimilarityTransformFromEyes(a, b, c, d, 1000, 1000, 1000, 1000);
  assert.deepEqual(transformPoint(c, t, 1000, 1000, 1000, 1000), a);
  assert.deepEqual(transformPoint(d, t, 1000, 1000, 1000, 1000), b);
});

test('worker successes preserve input masks despite transferable buffers', async () => {
  const h = bridgeHarness();
  const pending = h.engine.runStep5MergeAsync(h.params);
  assert.equal(h.params.mergeFaceMask.byteLength, 4);
  assert.deepEqual([...h.params.mergeFaceMask], [1, 1, 0, 0]);
  h.worker.succeed(0);
  const result = await pending;
  assert.equal(result.backend, 'worker');
  assert.equal(result.canvas.width, 2);
  assert.equal(h.timers.size, 0);
});

test('superseded jobs resolve null and only the latest queued stage is computed', async () => {
  const h = bridgeHarness();
  const first = h.engine.runStep5MergeAsync(h.params);
  const second = h.engine.runStep5MergeAsync(h.params);
  const third = h.engine.runStep5MergeAsync(h.params);
  assert.equal(await first, null);
  assert.equal(await second, null);
  assert.equal(h.worker.posted.length, 1);
  h.worker.succeed(0);
  assert.equal(h.worker.posted.length, 2);
  h.worker.succeed(1);
  assert.equal((await third).backend, 'worker');
  assert.equal(h.engine.getEngineStatus().pendingJobs, 0);
});

test('explicit invalidation cannot return an old successful result', async () => {
  const h = bridgeHarness();
  const pending = h.engine.runStep55DetailsAsync(h.params);
  h.engine.bumpStageSeq(5.5);
  assert.equal(await pending, null);
  h.worker.succeed(0);
  assert.equal(h.engine.getEngineStatus().pendingJobs, 0);
});

test('a current task exception returns a current failure and does not disable the worker', async () => {
  const h = bridgeHarness();
  const pending = h.engine.runStep6SkinAsync(h.params);
  h.worker.respond(0, { ok: false, error: 'synthetic calculation failure' });
  const failure = await pending;
  assert.equal(failure.failed, true);
  assert.equal(failure.reason, 'synthetic calculation failure');
  assert.equal(h.engine.isStageCurrent(6, failure.seq), true);
  assert.equal(h.engine.getEngineStatus().workerReady, true);
  h.engine.bumpStageSeq(6);
  assert.equal(h.engine.isStageCurrent(6, failure.seq), false);
});

for (const event of ['onerror', 'onmessageerror', 'timeout']) {
  test(`${event} settles all current pending stages and terminates the worker`, async () => {
    const h = bridgeHarness();
    const first = h.engine.runStep5MergeAsync(h.params);
    const second = h.engine.runStep6SkinAsync(h.params);
    if (event === 'timeout') [...h.timers.values()][0].fn();
    else h.worker[event]({});
    for (const failure of await Promise.all([first, second])) {
      assert.equal(failure.failed, true);
      assert.equal(h.engine.isStageCurrent(failure.stage, failure.seq), true);
    }
    assert.equal(h.worker.terminated, true);
    assert.equal(h.engine.getEngineStatus().workerReady, false);
    assert.equal(h.engine.getEngineStatus().pendingJobs, 0);
    assert.equal(h.timers.size, 0);
  });
}

test('unavailable worker and extraction exceptions yield failures with valid sequences', async () => {
  const unsupported = bridgeHarness({ supported: false });
  const unavailable = await unsupported.engine.runStep5MergeAsync(unsupported.params);
  assert.equal(unavailable.failed, true);
  assert.equal(unsupported.engine.isStageCurrent(5, unavailable.seq), true);
  const h = bridgeHarness();
  h.params.inputFinalCanvas = { width: 2, height: 2, getContext() { throw new Error('synthetic read error'); } };
  const failure = await h.engine.runStep55DetailsAsync(h.params);
  assert.equal(failure.failed, true);
  assert.equal(failure.reason, 'synthetic read error');
  assert.equal(h.engine.isStageCurrent(5.5, failure.seq), true);
  assert.equal(h.worker.posted.length, 0);
});

test('malformed worker output cannot replace the final image', async () => {
  const h = bridgeHarness();
  const pending = h.engine.runStep6SkinAsync(h.params);
  h.worker.respond(0, { ok: true, result: { W: 2, H: 2, outRgba: new ArrayBuffer(4) } });
  const failure = await pending;
  assert.equal(failure.failed, true);
  assert.equal(failure.reason, 'Invalid Worker image result');
});

test('GPU preview refreshes masks after same-size geometry changes', () => {
  const uploads = [];
  const gl = new Proxy({}, { get(target, key) {
    if (/^[A-Z0-9_]+$/.test(key)) return key;
    if (key === 'texImage2D') return (...args) => uploads.push(args);
    if (key.startsWith('create') || key === 'getUniformLocation') return () => ({});
    if (key === 'getShaderParameter' || key === 'getProgramParameter') return () => true;
    if (key === 'getAttribLocation') return () => 0;
    return () => {};
  } });
  const h = bridgeHarness({ gl });
  const params = { ...h.params, edtToOutsideSq: new Float32Array([16, 16, 0, 0]), options: { featherPx: 4 }, restoreMaskVersion: 0 };
  const masks = () => uploads.filter(args => args[2] === 'RG8');
  assert.ok(h.engine.renderStep55WebGL(params));
  assert.equal(masks().length, 1);
  h.engine.renderStep55WebGL(params);
  assert.equal(masks().length, 1, 'unchanged masks keep their cached texture');
  params.mergeFaceMask = new Uint8Array([0, 0, 1, 1]);
  params.edtToOutsideSq = new Float32Array([0, 0, 16, 16]);
  h.engine.renderStep55WebGL(params);
  assert.equal(masks().length, 2);
  assert.deepEqual([...masks()[1][8]], [0, 0, 0, 0, 255, 0, 255, 0]);
  params.restoreOrigMask = new Uint8Array([255, 0, 0, 0]);
  h.engine.renderStep55WebGL(params);
  assert.equal(masks().length, 3);
  assert.equal(masks()[2][8][1], 255);
  h.engine.releaseWebGLResources();
  h.engine.renderStep55WebGL(params);
  assert.equal(masks().length, 4);
  params.options.featherPx = 4.2;
  h.engine.renderStep55WebGL(params);
  params.options.featherPx = 4.4;
  h.engine.renderStep55WebGL(params);
  assert.equal(masks().length, 6, 'proxy feather values retain subpixel precision');
});

test('worker releases owned full-resolution canvases after computation failure', () => {
  const allocated = [], replies = [];
  class Offscreen {
    constructor(width, height) { Object.assign(this, canvas(width, height)); allocated.push(this); }
  }
  const context = vm.createContext({ ...nativeTypes, console, OffscreenCanvas: Offscreen,
    ImageData: class { constructor(data, width, height) { Object.assign(this, { data, width, height }); } },
    importScripts() {},
  });
  context.self = context;
  context.SplitMergeGeometry = { computeEDT2DSq: () => new Float32Array(4) };
  context.SplitMergeSeam = { mergeFinalAdvanced() { throw new Error('synthetic engine failure'); } };
  context.postMessage = (message) => replies.push(message);
  vm.runInContext(source('computeWorker.js'), context);
  context.onmessage({ data: { jobId: 1, type: 'step5_merge', payload: { W: 2, H: 2,
    faceRgba: new ArrayBuffer(16), bodyRgba: new ArrayBuffer(16), origRgba: new ArrayBuffer(16),
    mergeFaceMask: new Uint8Array([1, 1, 0, 0]), options: {} } } });
  assert.equal(replies.length, 1);
  assert.equal(replies[0].ok, false);
  assert.equal(allocated.length, 3);
  assert.ok(allocated.every(c => c.width === 0 && c.height === 0));
});

test('warm parameter edits reuse Worker inputs without transferring pixels', async () => {
  const h = bridgeHarness();
  const first = h.engine.runStep5MergeAsync(h.params);
  h.worker.succeed(0);
  await first;
  const sent = h.engine.getPerformanceMetrics().bytesSent;
  const second = h.engine.runStep5MergeAsync({ ...h.params, options: { radiusPx: 42 } });
  assert.ok(Object.values(h.worker.posted[1].payload.resources).every(r => !r || !r.data));
  h.worker.succeed(1);
  await second;
  assert.equal(h.engine.getPerformanceMetrics().bytesSent, sent);
  h.engine.invalidateResource(h.params.facePreciseCanvas);
  const third = h.engine.runStep5MergeAsync(h.params);
  assert.equal(h.worker.posted[2].payload.resources.face.data.byteLength, 16);
  assert.equal(h.worker.posted[2].payload.resources.original.data, undefined);
  h.worker.succeed(2);
  await third;
  assert.equal(h.engine.getPerformanceMetrics().bytesSent, sent + 16);
});

test('superseded queued edits never read canvas pixels', async () => {
  const h = bridgeHarness();
  let reads = 0;
  const get = h.params.facePreciseCanvas.getContext;
  h.params.facePreciseCanvas.getContext = function (...args) { reads++; return get.apply(this, args); };
  const first = h.engine.runStep5MergeAsync(h.params);
  const second = h.engine.runStep5MergeAsync(h.params);
  const third = h.engine.runStep5MergeAsync(h.params);
  assert.equal(reads, 1);
  h.worker.succeed(0);
  h.worker.succeed(1);
  await Promise.all([first, second, third]);
  assert.equal(reads, 1);
});

test('explicit cancel terminates current work and a later edit starts cleanly', async () => {
  const h = bridgeHarness();
  const first = h.engine.runStep5MergeAsync(h.params);
  h.engine.cancelProcessing(5);
  assert.equal(await first, null);
  assert.equal(h.worker.terminated, true);
  assert.equal(h.engine.getEngineStatus().pendingJobs, 0);
  assert.equal(h.timers.size, 0);
  const next = h.engine.runStep5MergeAsync(h.params);
  h.instances.at(-1).succeed(0);
  assert.equal((await next).backend, 'worker');
});

test('restoration revision refreshes only the mutable mask', async () => {
  const h = bridgeHarness();
  const p = { ...h.params, restoreOrigMask: new Uint8Array(4), restoreMaskVersion: 1 };
  const first = h.engine.runStep55DetailsAsync(p);
  h.worker.succeed(0); await first;
  p.restoreOrigMask[0] = 127;
  p.restoreMaskVersion++;
  const second = h.engine.runStep55DetailsAsync(p);
  const resources = h.worker.posted[1].payload.resources;
  assert.equal(resources.restoreMask.data.byteLength, 4);
  assert.equal(new Uint8Array(resources.restoreMask.data)[0], 127);
  assert.equal(resources.final.data, undefined);
  h.worker.succeed(1); await second;
});

test('status progress and adaptive proxies expose bounded measurements', async () => {
  const h = bridgeHarness(), states = [];
  const unsubscribe = h.engine.subscribeStatus(status => states.push(status.processing));
  const next = h.engine.runStep5MergeAsync(h.params);
  h.worker.respond(0, { progress: { phase: 'process', value: .35 } });
  assert.equal(h.engine.getEngineStatus().processing.phase, 'process');
  h.worker.succeed(0); await next;
  assert.equal(h.engine.getEngineStatus().processing, null);
  unsubscribe();
  assert.ok(states.some(status => status?.progress === .35));
  for (let i = 0; i < 12; i++) h.engine.recordPreviewTiming(6, 100);
  assert.ok(h.engine.getProxyMaxEdge(6, 420) < 420);
  assert.ok(h.engine.getProxyMaxEdge(6, 420) >= 128);
  assert.equal(h.engine.getPerformanceMetrics().completed, 1);
  h.engine.resetPerformanceMetrics();
  assert.equal(h.engine.getPerformanceMetrics().completed, 0);
});
