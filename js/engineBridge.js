// @ts-check
/// <reference path="./types.js" />

(function (global) {
  'use strict';

  const Ops = global.SplitMergeImageOps;

  // Full-resolution inputs stay in the Worker across parameter-only edits.
  let worker = null;
  let workerReady = false;
  let nextJobId = 1;
  let activeJobId = null;
  const WORKER_JOB_TIMEOUT_MS = 45000;
  const pendingJobs = new Map();
  const stageSeq = { '5': 0, '5.5': 0, '6': 0 };
  const resourceIdentities = new WeakMap();
  let nextResourceId = 1;
  let residentResources = new Set();
  let cacheBudgetBytes = 128 * 1024 * 1024;
  let cacheBytes = 0;
  const statusListeners = new Set();
  const previewTimings = {};
  let processing = null;
  let lastBackend = 'cpu';
  let lastJobMs = 0;
  let lastWorkerError = '';
  let pwaStatus = 'checking';
  let performanceMetrics = newPerformanceMetrics();

  function newPerformanceMetrics() {
    return { completed: 0, cancelled: 0, failed: 0, bytesSent: 0, bytesReceived: 0,
      resourceUploads: 0, resourceHits: 0, last: null, stages: {} };
  }

  function emitStatus() {
    for (const listener of statusListeners) {
      try { listener(getEngineStatus()); } catch (_) {}
    }
  }

  function subscribeStatus(listener) {
    if (typeof listener !== 'function') return () => {};
    statusListeners.add(listener);
    listener(getEngineStatus());
    return () => statusListeners.delete(listener);
  }

  function isStageCurrent(stage, seq) { return stageSeq[String(stage)] === seq; }

  function workerFailure(stage, seq, reason) {
    if (!isStageCurrent(stage, seq)) return null;
    lastWorkerError = String(reason || 'Worker unavailable');
    performanceMetrics.failed++;
    return { failed: true, stage, seq, reason: lastWorkerError };
  }

  function settleWorkerJob(jobId, result) {
    const job = pendingJobs.get(jobId);
    if (!job) return;
    pendingJobs.delete(jobId);
    if (job.timer) clearTimeout(job.timer);
    if (activeJobId === jobId) { activeJobId = null; processing = null; }
    job.resolve(isStageCurrent(job.stage, job.seq) ? result : null);
    emitStatus();
  }

  function discardWorker() {
    const old = worker;
    worker = null;
    workerReady = false;
    residentResources.clear();
    cacheBytes = 0;
    try { old?.terminate(); } catch (_) {}
  }

  function failWorker(reason) {
    discardWorker();
    for (const [id, job] of pendingJobs) settleWorkerJob(id, workerFailure(job.stage, job.seq, reason));
    activeJobId = null;
    processing = null;
    emitStatus();
  }

  // Prepare only the next live job. Superseded queued edits never read/allocate pixels.
  function dispatchNextWorkerJob() {
    if (!worker || !workerReady || activeJobId !== null) return;
    const entry = pendingJobs.entries().next();
    if (entry.done) return;
    const [jobId, job] = entry.value;
    activeJobId = jobId;
    job.startedAt = performance.now();
    processing = { stage: job.stage, phase: 'prepare', progress: 0 };
    emitStatus();
    try {
      const prepared = job.prepare();
      job.W = prepared.payload.W;
      job.H = prepared.payload.H;
      job.prepareMs = performance.now() - job.startedAt;
      job.bytesSent = prepared.transfers.reduce((sum, value) => sum + value.byteLength, 0);
      performanceMetrics.bytesSent += job.bytesSent;
      job.timer = setTimeout(() => failWorker('Worker timed out'), WORKER_JOB_TIMEOUT_MS);
      worker.postMessage({ jobId, type: prepared.type,
        payload: { ...prepared.payload, cacheBudgetBytes } }, prepared.transfers);
      job.prepare = null;
    } catch (err) {
      settleWorkerJob(jobId, workerFailure(job.stage, job.seq, err?.message || 'Worker preparation failed'));
      dispatchNextWorkerJob();
    }
  }

  function initWorker() {
    if (worker || typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined') return;
    const proto = typeof location !== 'undefined' ? location.protocol : '';
    if (proto !== 'http:' && proto !== 'https:') return;
    try {
      const created = new Worker('js/computeWorker.js');
      worker = created;
      created.onmessage = (e) => {
        if (worker !== created) return;
        const msg = e.data || {};
        const job = pendingJobs.get(msg.jobId);
        if (!job || activeJobId !== msg.jobId) return;
        if (msg.progress) {
          if (isStageCurrent(job.stage, job.seq)) {
            processing = { stage: job.stage, phase: msg.progress.phase,
              progress: Math.max(0, Math.min(1, msg.progress.value)) };
            emitStatus();
          }
          return;
        }
        if (Array.isArray(msg.cachedResourceIds)) residentResources = new Set(msg.cachedResourceIds);
        if (msg.cache) cacheBytes = msg.cache.bytes || 0;
        if (!isStageCurrent(job.stage, job.seq)) {
          settleWorkerJob(msg.jobId, null);
        } else if (!msg.ok) {
          settleWorkerJob(msg.jobId, workerFailure(job.stage, job.seq, msg.error || 'Worker calculation failed'));
        } else if (!msg.result || msg.result.W !== job.W || msg.result.H !== job.H ||
            !(msg.result.outRgba instanceof ArrayBuffer) || msg.result.outRgba.byteLength !== job.W * job.H * 4 ||
            (msg.result.maskRgba && (!(msg.result.maskRgba instanceof ArrayBuffer) || msg.result.maskRgba.byteLength !== job.W * job.H * 4))) {
          settleWorkerJob(msg.jobId, workerFailure(job.stage, job.seq, 'Invalid Worker image result'));
        } else {
          lastBackend = 'worker';
          lastWorkerError = '';
          lastJobMs = Math.max(1, Math.round(performance.now() - job.startedAt));
          const timing = { stage: job.stage, width: job.W, height: job.H, elapsedMs: lastJobMs,
            prepareMs: Math.round(job.prepareMs * 10) / 10, computeMs: msg.computeMs || 0,
            bytesSent: job.bytesSent, bytesReceived: msg.result?.outRgba?.byteLength || 0,
            cacheHits: msg.cache?.hits || 0, cacheBytes };
          performanceMetrics.completed++;
          performanceMetrics.bytesReceived += timing.bytesReceived + (msg.result?.maskRgba?.byteLength || 0);
          performanceMetrics.last = timing;
          const history = performanceMetrics.stages[String(job.stage)] || [];
          history.push(timing);
          if (history.length > 60) history.shift();
          performanceMetrics.stages[String(job.stage)] = history;
          settleWorkerJob(msg.jobId, msg.result);
        }
        dispatchNextWorkerJob();
      };
      created.onerror = () => { if (worker === created) failWorker('Worker execution failed'); };
      created.onmessageerror = () => { if (worker === created) failWorker('Worker response could not be decoded'); };
      workerReady = true;
    } catch (err) {
      workerReady = false;
      worker = null;
      lastWorkerError = err?.message || 'Worker initialization failed';
    }
  }

  initWorker();

  function bumpStageSeq(stage) {
    const key = String(stage);
    stageSeq[key] = (stageSeq[key] || 0) + 1;
    for (const [id, job] of pendingJobs) {
      if (job.stage !== stage) continue;
      if (!job.cancelled) performanceMetrics.cancelled++;
      job.cancelled = true;
      if (id === activeJobId) { job.resolve(null); job.resolve = () => {}; }
      else settleWorkerJob(id, null);
    }
    return stageSeq[key];
  }

  // Explicit cancellation terminates an active synchronous calculation immediately.
  // Other queued stages keep their lightweight descriptors and are dispatched on a new Worker.
  function cancelProcessing(stage = null) {
    const active = pendingJobs.get(activeJobId);
    const restart = active && (stage === null || active.stage === stage);
    for (const value of [5, 5.5, 6]) if (stage === null || value === stage) bumpStageSeq(value);
    if (restart) {
      const id = activeJobId;
      discardWorker();
      settleWorkerJob(id, null);
      initWorker();
    }
    dispatchNextWorkerJob();
    emitStatus();
  }

  function clearComputeCache() {
    for (const stage of [5, 5.5, 6]) bumpStageSeq(stage);
    const active = activeJobId;
    discardWorker();
    if (active !== null) settleWorkerJob(active, null);
    initWorker();
    emitStatus();
  }

  function setMemoryBudget(bytes) {
    const next = Math.max(16 * 1024 * 1024, Math.min(512 * 1024 * 1024, Number(bytes) || 128 * 1024 * 1024));
    if (next !== cacheBudgetBytes) { cacheBudgetBytes = Math.round(next); clearComputeCache(); }
    return cacheBudgetBytes;
  }

  function identity(value) {
    let token = resourceIdentities.get(value);
    if (!token) { token = { id: nextResourceId++, revision: 0 }; resourceIdentities.set(value, token); }
    return token;
  }

  function invalidateResource(value) {
    if (value && typeof value === 'object') identity(value).revision++;
  }

  function extractRgbaBuffer(canvas) {
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('Canvas pixels unavailable');
    return ctx.getImageData(0, 0, canvas.width, canvas.height).data.buffer;
  }

  function rgbaBufferToCanvas(rgbaBuf, W, H) {
    const c = Ops.createCanvas(W, H);
    const ctx = c.getContext('2d', { willReadFrequently: true });
    if (!ctx) { Ops.releaseCanvas(c); throw new Error('Canvas output unavailable'); }
    try { ctx.putImageData(new ImageData(new Uint8ClampedArray(rgbaBuf), W, H), 0, 0); }
    catch (err) { Ops.releaseCanvas(c); throw err; }
    return c;
  }

  function prepareResources(spec, W, H) {
    const resources = {}, transfers = [], prepared = new Set();
    for (const [name, descriptor] of Object.entries(spec)) {
      if (!descriptor || !descriptor.value) { resources[name] = null; continue; }
      const { value, kind } = descriptor, token = identity(value);
      if ((kind === 'rgba' && (value.width !== W || value.height !== H)) ||
          (kind === 'u8' && value.length !== W * H)) throw new Error('Input dimensions do not match');
      const revision = descriptor.revision ?? token.revision;
      const id = `${kind}:${token.id}:${revision}:${W}x${H}`;
      const entry = { id, kind, W, H };
      if (!residentResources.has(id) && !prepared.has(id)) {
        entry.data = kind === 'rgba' ? extractRgbaBuffer(value) : new Uint8Array(value).buffer;
        transfers.push(entry.data);
        prepared.add(id);
        performanceMetrics.resourceUploads++;
      } else performanceMetrics.resourceHits++;
      resources[name] = entry;
    }
    return { resources, transfers };
  }

  async function runWorkerStage(stage, type, W, H, resourceSpec, payload, decode) {
    const seq = bumpStageSeq(stage), start = performance.now();
    if (!workerReady) return workerFailure(stage, seq, 'Worker unavailable');
    try {
      const res = await new Promise((resolve) => {
        const jobId = nextJobId++;
        const prepare = () => {
          const prepared = prepareResources(resourceSpec, W, H);
          return { type, transfers: prepared.transfers, payload: { ...payload, W, H, resources: prepared.resources } };
        };
        pendingJobs.set(jobId, { resolve, stage, seq, prepare, timer: null, startedAt: 0 });
        dispatchNextWorkerJob();
      });
      if (!res || res.failed || !isStageCurrent(stage, seq)) return res && res.failed ? res : null;
      if (res.W !== W || res.H !== H || !(res.outRgba instanceof ArrayBuffer) || res.outRgba.byteLength !== W * H * 4 ||
          (res.maskRgba && (!(res.maskRgba instanceof ArrayBuffer) || res.maskRgba.byteLength !== W * H * 4))) {
        throw new Error('Invalid Worker image result');
      }
      return { ...decode(res), elapsedMs: Math.max(1, Math.round(performance.now() - start)), backend: 'worker' };
    } catch (err) { return workerFailure(stage, seq, err?.message || 'Worker image processing failed'); }
  }

  function runStep5MergeAsync(p) {
    const W = p.origFullCanvas.width, H = p.origFullCanvas.height;
    return runWorkerStage(5, 'step5_merge', W, H, {
      face: { kind: 'rgba', value: p.facePreciseCanvas }, body: { kind: 'rgba', value: p.corpoSemBordasCanvas },
      original: { kind: 'rgba', value: p.origFullCanvas }, mergeMask: { kind: 'u8', value: p.mergeFaceMask },
      originalMask: { kind: 'u8', value: p.origFaceMask1 },
    }, { mergeBox: p.mergeBox ? { ...p.mergeBox } : null, options: { ...p.options } },
    (r) => ({ canvas: rgbaBufferToCanvas(r.outRgba, r.W, r.H) }));
  }

  function runStep55DetailsAsync(p) {
    const W = p.inputFinalCanvas.width, H = p.inputFinalCanvas.height;
    return runWorkerStage(5.5, 'step55_details', W, H, {
      final: { kind: 'rgba', value: p.inputFinalCanvas }, original: { kind: 'rgba', value: p.origImg1Canvas },
      mergeMask: { kind: 'u8', value: p.mergeFaceMask },
      // Legacy callers without a revision remain correct when painting in place.
      restoreMask: { kind: 'u8', value: p.restoreOrigMask, revision: p.restoreMaskVersion ?? `job${nextJobId}` },
    }, { mergeBox: p.mergeBox ? { ...p.mergeBox } : null, options: { ...p.options }, metrics: p.metrics || null },
    (r) => ({ canvas: rgbaBufferToCanvas(r.outRgba, r.W, r.H), metrics: r.metrics }));
  }

  function runStep6SkinAsync(p) {
    const W = p.inputFinalCanvas.width, H = p.inputFinalCanvas.height;
    return runWorkerStage(6, 'step6_skin', W, H, {
      final: { kind: 'rgba', value: p.inputFinalCanvas }, original: { kind: 'rgba', value: p.origImg1Canvas },
      mergeMask: { kind: 'u8', value: p.mergeFaceMask }, originalMask: { kind: 'u8', value: p.origFaceMask1 },
    }, { options: { ...p.options }, faceSamples: (p.faceSamples || []).map(point => ({ ...point })),
      bodySamples: (p.bodySamples || []).map(point => ({ ...point })), generateMaskPreview: Boolean(p.generateMaskPreview) },
    (r) => {
      const canvas = rgbaBufferToCanvas(r.outRgba, r.W, r.H);
      try { return { canvas, maskPreviewCanvas: r.maskRgba ? rgbaBufferToCanvas(r.maskRgba, r.W, r.H) : null, diagnostics: r.diagnostics }; }
      catch (err) { Ops.releaseCanvas(canvas); throw err; }
    });
  }

  function getPerformanceMetrics() {
    return JSON.parse(JSON.stringify({ ...performanceMetrics, cacheBudgetBytes, cacheBytes, previewTimings }));
  }
  function resetPerformanceMetrics() { performanceMetrics = newPerformanceMetrics(); }

  function recordPreviewTiming(stage, ms) {
    if (!Number.isFinite(ms) || ms <= 0) return;
    const key = String(stage), previous = previewTimings[key] || { samples: 0, emaMs: ms, scale: 1 };
    previous.emaMs = previous.samples ? previous.emaMs * .8 + ms * .2 : ms;
    previous.samples++;
    if (previous.samples % 6 === 0) {
      if (previous.emaMs > 20) previous.scale = Math.max(.3, previous.scale * Math.max(.65, Math.sqrt(14 / previous.emaMs)));
      else if (previous.emaMs < 8) previous.scale = Math.min(1, previous.scale * 1.1);
    }
    previewTimings[key] = previous;
  }

  function getProxyMaxEdge(stage, defaultEdge) {
    const scale = previewTimings[String(stage)]?.scale || 1;
    return scale === 1 ? defaultEdge : Math.max(128, Math.min(defaultEdge, Math.round(defaultEdge * scale / 16) * 16));
  }

  // ===========================================================================
  // 2. WebGL2 Single-Pass GPU Shader for < 2ms Step 5.5 Live Slider Preview
  // ===========================================================================
  let glState = null;

  function initWebGL2() {
    if (glState) return glState;
    if (typeof document === 'undefined') return null;

    try {
      const canvas = document.createElement('canvas');
      canvas.width = 64;
      canvas.height = 64;
      const gl = canvas.getContext('webgl2', {
        alpha: true,
        antialias: false,
        depth: false,
        stencil: false,
        premultipliedAlpha: false,
        preserveDrawingBuffer: true,
        powerPreference: 'high-performance',
      });
      if (!gl) return null;

      const vsSrc = `#version 300 es
        in vec2 a_pos;
        in vec2 a_uv;
        out vec2 v_uv;
        void main() {
          v_uv = a_uv;
          gl_Position = vec4(a_pos, 0.0, 1.0);
        }
      `;

      const fsSrc = `#version 300 es
        precision highp float;
        precision highp int;
        in vec2 v_uv;
        out vec4 fragColor;

        uniform sampler2D u_finalTex;
        uniform sampler2D u_origTex;
        uniform sampler2D u_maskTex;
        uniform vec2 u_size;
        uniform vec2 u_texel;
        uniform float u_sharpness;
        uniform float u_grainSigma;
        uniform vec2 u_relightDelta;
        uniform vec2 u_faceCenterPx;
        uniform float u_faceSpan;
        uniform vec2 u_castDelta;
        uniform float u_hasRestore;

        float hashNoise(vec2 xy, float seed) {
          // Same unsigned overflow/hash as Math.imul in the CPU final renderer.
          uint n = uint(xy.x) * 374761393u + uint(xy.y) * 668265263u + uint(seed) * 1442695041u;
          n = (n ^ (n >> 13u)) * 1274126177u;
          n = n ^ (n >> 16u);
          return float(n) / 2147483647.5 - 1.0;
        }

        float luma(vec3 c) {
          return dot(c, vec3(0.2126, 0.7152, 0.0722));
        }

        void main() {
          vec4 src = texture(u_finalTex, v_uv);
          vec4 m = texture(u_maskTex, v_uv);
          float w = m.r;
          float ra = m.g;
          vec3 rgb = src.rgb * 255.0;

          if (w > 0.002 && src.a > 0.002) {
            // Match the CPU's separable [1,4,6,4,1] Gaussian kernel and gains.
            if (abs(u_sharpness) > 0.5) {
              float weights[5] = float[5](1.0, 4.0, 6.0, 4.0, 1.0);
              float blurredLuma = 0.0;
              for (int y = -2; y <= 2; y++) {
                for (int x = -2; x <= 2; x++) {
                  vec3 pixel = texture(u_finalTex, v_uv + vec2(float(x), float(y)) * u_texel).rgb * 255.0;
                  blurredLuma += luma(pixel) * weights[x + 2] * weights[y + 2] / 256.0;
                }
              }
              float highFreq = luma(rgb) - blurredLuma;
              float deltaL = u_sharpness < 0.0
                ? -highFreq * min(1.0, (-u_sharpness / 100.0) * 1.05)
                : clamp(highFreq * (u_sharpness / 100.0) * 1.35, -28.0, 28.0);
              rgb += vec3(deltaL * w);
            }

            // 2. 2D Directional Relighting
            if (abs(u_relightDelta.x) > 0.05 || abs(u_relightDelta.y) > 0.05) {
              vec2 px = floor(v_uv * u_size);
              vec2 n = (px - u_faceCenterPx) / max(24.0, u_faceSpan);
              float dLight = (u_relightDelta.x * n.x + u_relightDelta.y * n.y) * w;
              rgb += vec3(dLight);
            }

            // 3. Ambient Chromatic Cast
            if (abs(u_castDelta.x) > 0.05 || abs(u_castDelta.y) > 0.05) {
              rgb.r += u_castDelta.x * 0.67 * w;
              rgb.g -= (u_castDelta.x + u_castDelta.y) * 0.22 * w;
              rgb.b += u_castDelta.y * 0.67 * w;
            }

            // 4. Deterministic ISO Micro-Grain
            if (u_grainSigma > 0.05) {
              vec2 pxFloor = floor(v_uv * u_size);
              float nL = hashNoise(pxFloor, 101.0) * u_grainSigma * w;
              float nC1 = hashNoise(pxFloor, 307.0) * u_grainSigma * 0.16 * w;
              float nC2 = hashNoise(pxFloor, 709.0) * u_grainSigma * 0.16 * w;
              rgb.r += nL + nC1;
              rgb.g += nL - (nC1 + nC2) * 0.35;
              rgb.b += nL + nC2;
            }
          }

          if (u_hasRestore > 0.5 && ra > 0.002) {
            vec3 origRgb = texture(u_origTex, v_uv).rgb * 255.0;
            rgb = mix(rgb, origRgb, ra);
          }

          fragColor = vec4(clamp(rgb / 255.0, 0.0, 1.0), src.a);
        }
      `;

      const compile = (type, src) => {
        const s = gl.createShader(type);
        if (!s) return null;
        gl.shaderSource(s, src);
        gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
          gl.deleteShader(s);
          return null;
        }
        return s;
      };

      const vs = compile(gl.VERTEX_SHADER, vsSrc);
      const fs = compile(gl.FRAGMENT_SHADER, fsSrc);
      if (!vs || !fs) return null;

      const prog = gl.createProgram();
      if (!prog) return null;
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
        gl.deleteProgram(prog);
        return null;
      }

      const vao = gl.createVertexArray();
      const vbo = gl.createBuffer();
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
      // Pos(x,y) + UV(u,v) mapping NDC Top-Left(-1,+1) to UV(0,0) = Canvas2D row 0
      const verts = new Float32Array([
        -1, 1, 0, 0,
        1, 1, 1, 0,
        -1, -1, 0, 1,
        1, -1, 1, 1,
      ]);
      gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
      const locPos = gl.getAttribLocation(prog, 'a_pos');
      const locUv = gl.getAttribLocation(prog, 'a_uv');
      gl.enableVertexAttribArray(locPos);
      gl.vertexAttribPointer(locPos, 2, gl.FLOAT, false, 16, 0);
      gl.enableVertexAttribArray(locUv);
      gl.vertexAttribPointer(locUv, 2, gl.FLOAT, false, 16, 8);

      const makeTex = () => {
        const t = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, t);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        return t;
      };

      glState = {
        canvas,
        gl,
        prog,
        vao,
        vbo,
        texFinal: makeTex(),
        texOrig: makeTex(),
        texMask: makeTex(),
        cachedFinalRef: null,
        cachedOrigRef: null,
        cachedMaskKey: '',
        cachedMergeMaskRef: null,
        cachedEdtRef: null,
        cachedRestoreMaskRef: null,
        u: {
          finalTex: gl.getUniformLocation(prog, 'u_finalTex'),
          origTex: gl.getUniformLocation(prog, 'u_origTex'),
          maskTex: gl.getUniformLocation(prog, 'u_maskTex'),
          size: gl.getUniformLocation(prog, 'u_size'),
          texel: gl.getUniformLocation(prog, 'u_texel'),
          sharpness: gl.getUniformLocation(prog, 'u_sharpness'),
          grainSigma: gl.getUniformLocation(prog, 'u_grainSigma'),
          relightDelta: gl.getUniformLocation(prog, 'u_relightDelta'),
          faceCenterPx: gl.getUniformLocation(prog, 'u_faceCenterPx'),
          faceSpan: gl.getUniformLocation(prog, 'u_faceSpan'),
          castDelta: gl.getUniformLocation(prog, 'u_castDelta'),
          hasRestore: gl.getUniformLocation(prog, 'u_hasRestore'),
        },
      };
      return glState;
    } catch (_) {
      return null;
    }
  }

  /** @type {boolean} */
  const webgl2Ready = Boolean(initWebGL2());

  /**
   * Renders Step 5.5 sliders in < 2ms on the GPU via WebGL2 and blits into target2dCanvas (or returns glCanvas).
   * @param {{
   *   inputFinalCanvas: HTMLCanvasElement,
   *   origImg1Canvas: HTMLCanvasElement,
   *   mergeFaceMask: Uint8Array,
   *   edtToOutsideSq: Float32Array | null,
   *   restoreOrigMask?: Uint8Array | null,
   *   restoreMaskVersion?: number,
   *   options: DetailPolishOptions,
   *   metrics: any,
   *   targetCanvas?: HTMLCanvasElement | null
   * }} params
   * @returns {HTMLCanvasElement | null}
   */
  function renderStep55WebGL(params) {
    const st = initWebGL2();
    if (!st) return null;
    const {
      inputFinalCanvas,
      origImg1Canvas,
      mergeFaceMask,
      edtToOutsideSq,
      restoreOrigMask = null,
      restoreMaskVersion = 0,
      options,
      metrics,
      targetCanvas = null,
    } = params;

    if (!inputFinalCanvas || !origImg1Canvas || !mergeFaceMask) return null;
    const W = inputFinalCanvas.width;
    const H = inputFinalCanvas.height;
    const gl = st.gl;

    const t0 = performance.now();
    if (st.canvas.width !== W || st.canvas.height !== H) {
      st.canvas.width = W;
      st.canvas.height = H;
    }
    gl.viewport(0, 0, W, H);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);

    const finalKey = `${W}x${H}:${identity(inputFinalCanvas).revision}`;
    const origKey = `${W}x${H}:${identity(origImg1Canvas).revision}`;
    if (st.cachedFinalRef !== inputFinalCanvas || st.cachedFinalKey !== finalKey) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, st.texFinal);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, inputFinalCanvas);
      st.cachedFinalRef = inputFinalCanvas;
      st.cachedFinalKey = finalKey;
    }
    if (st.cachedOrigRef !== origImg1Canvas || st.cachedOrigKey !== origKey) {
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, st.texOrig);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, origImg1Canvas);
      st.cachedOrigRef = origImg1Canvas;
      st.cachedOrigKey = origKey;
    }

    const featherPx = Math.max(4, Math.min(60, Number((options && options.featherPx) ?? 16)));
    const maskKey = `${W}x${H}:${featherPx}:${restoreMaskVersion}`;
    if (st.cachedMaskKey !== maskKey || st.cachedMergeMaskRef !== mergeFaceMask ||
        st.cachedEdtRef !== edtToOutsideSq || st.cachedRestoreMaskRef !== restoreOrigMask) {
      const rg = new Uint8Array(W * H * 2);
      for (let i = 0, n = W * H; i < n; i++) {
        let w = 0;
        if (mergeFaceMask[i] === 1) {
          if (edtToOutsideSq) {
            const d = Math.sqrt(Math.max(0, edtToOutsideSq[i]));
            const t = Math.max(0, Math.min(1, d / featherPx));
            w = Math.round(t * t * (3 - 2 * t) * 255);
          } else {
            w = 255;
          }
        }
        rg[i * 2] = w;
        rg[i * 2 + 1] = restoreOrigMask && restoreOrigMask.length === n ? restoreOrigMask[i] : 0;
      }
      gl.activeTexture(gl.TEXTURE2);
      gl.bindTexture(gl.TEXTURE_2D, st.texMask);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RG8, W, H, 0, gl.RG, gl.UNSIGNED_BYTE, rg);
      st.cachedMaskKey = maskKey;
      st.cachedMergeMaskRef = mergeFaceMask;
      st.cachedEdtRef = edtToOutsideSq;
      st.cachedRestoreMaskRef = restoreOrigMask;
    }

    const enabled = options && options.enabled !== false;
    const grain = enabled ? Math.max(0, Math.min(100, Number(options.grainStrength ?? 0))) : 0;
    const sharp = enabled ? Math.max(-100, Math.min(100, Number(options.sharpnessAdjust ?? 0))) : 0;
    const relight = enabled ? Math.max(0, Math.min(100, Number(options.relightStrength ?? 0))) : 0;
    const relightBias = enabled ? Math.max(-100, Math.min(100, Number(options.relightBias ?? 0))) : 0;
    const castStr = enabled ? Math.max(0, Math.min(100, Number(options.ambientCastStrength ?? 0))) : 0;

    const m = metrics || {
      bodyNoiseSigma: 0,
      faceNoiseSigma: 0,
      bodyGrad: { gx: 0, gy: 0 },
      faceGrad: { gx: 0, gy: 0 },
      bodyCast: { cr: 0, cb: 0 },
      faceCast: { cr: 0, cb: 0 },
      faceCx: W * 0.5,
      faceCy: H * 0.5,
      faceSpan: Math.min(W, H) * 0.45,
    };

    const dGx = (m.bodyGrad.gx - m.faceGrad.gx) * (relight / 100) + (relightBias / 100) * 18;
    const dGy = (m.bodyGrad.gy - m.faceGrad.gy) * (relight / 100);
    const dCr = (m.bodyCast.cr - m.faceCast.cr) * (castStr / 100) * 0.65;
    const dCb = (m.bodyCast.cb - m.faceCast.cb) * (castStr / 100) * 0.65;
    const grainSigma =
      grain > 0
        ? (grain / 100) * Math.max(5.5, (m.bodyNoiseSigma - m.faceNoiseSigma * 0.5) * 1.45 + 4.5)
        : 0;

    gl.useProgram(st.prog);
    gl.bindVertexArray(st.vao);

    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, st.texFinal);
    gl.uniform1i(st.u.finalTex, 0);

    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, st.texOrig);
    gl.uniform1i(st.u.origTex, 1);

    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, st.texMask);
    gl.uniform1i(st.u.maskTex, 2);

    gl.uniform2f(st.u.size, W, H);
    gl.uniform2f(st.u.texel, 1 / W, 1 / H);
    gl.uniform1f(st.u.sharpness, sharp);
    gl.uniform1f(st.u.grainSigma, grainSigma);
    gl.uniform2f(st.u.relightDelta, dGx, dGy);
    gl.uniform2f(st.u.faceCenterPx, m.faceCx || W * 0.5, m.faceCy || H * 0.5);
    gl.uniform1f(st.u.faceSpan, Math.max(24, m.faceSpan || Math.min(W, H) * 0.45));
    gl.uniform2f(st.u.castDelta, dCr, dCb);
    gl.uniform1f(st.u.hasRestore, restoreOrigMask ? 1.0 : 0.0);

    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    lastBackend = 'webgl2';
    lastJobMs = Math.max(1, Math.round(performance.now() - t0));

    if (targetCanvas) {
      if (targetCanvas.width !== W || targetCanvas.height !== H) {
        targetCanvas.width = W;
        targetCanvas.height = H;
      }
      const ctx = targetCanvas.getContext('2d');
      if (ctx) {
        ctx.clearRect(0, 0, W, H);
        ctx.drawImage(st.canvas, 0, 0, W, H);
      }
      return targetCanvas;
    }
    return st.canvas;
  }

  function releaseWebGLResources() {
    if (!glState) return;
    glState.cachedFinalRef = null;
    glState.cachedOrigRef = null;
    glState.cachedMaskKey = '';
    glState.cachedMergeMaskRef = null;
    glState.cachedEdtRef = null;
    glState.cachedRestoreMaskRef = null;
    // Release large texture/backing stores while retaining the small reusable GL context/program.
    const gl = glState.gl;
    for (const [unit, texture] of [[gl.TEXTURE0, glState.texFinal], [gl.TEXTURE1, glState.texOrig], [gl.TEXTURE2, glState.texMask]]) {
      gl.activeTexture(unit);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array(4));
    }
    glState.canvas.width = glState.canvas.height = 1;
  }

  function setPwaStatus(status) {
    pwaStatus = status;
  }

  function getEngineStatus() {
    return {
      workerReady,
      webgl2Ready,
      proxyEnabled: true,
      pwaStatus,
      lastBackend,
      lastJobMs,
      lastWorkerError,
      pendingJobs: pendingJobs.size,
      processing, cacheBytes, cacheBudgetBytes,
    };
  }

  global.SplitMergeEngine = {
    bumpStageSeq,
    isStageCurrent,
    cancelProcessing, clearComputeCache, setMemoryBudget, invalidateResource,
    subscribeStatus, getPerformanceMetrics, resetPerformanceMetrics, recordPreviewTiming, getProxyMaxEdge,
    runStep5MergeAsync,
    runStep55DetailsAsync,
    runStep6SkinAsync,
    renderStep55WebGL,
    releaseWebGLResources,
    setPwaStatus,
    getEngineStatus,
  };
})(window);
