// @ts-check
/// <reference path="./types.js" />

(function (global) {
  'use strict';

  const Ops = global.SplitMergeImageOps;

  // ===========================================================================
  // 1. Dedicated Web Worker Manager (latest-wins cancellation, transferable RGBA)
  // ===========================================================================
  let worker = null;
  let workerReady = false;
  let nextJobId = 1;
  /** @type {Map<number, { resolve: Function, reject: Function, stage: number, seq: number, startedAt: number }>} */
  const pendingJobs = new Map();
  /** @type {Record<string, number>} */
  const stageSeq = { '5': 0, '5.5': 0, '6': 0 };

  let lastBackend = 'cpu';
  let lastJobMs = 0;
  let pwaStatus = 'checking';

  function initWorker() {
    if (worker || typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined') {
      return;
    }
    const proto = typeof location !== 'undefined' ? location.protocol : '';
    if (proto !== 'http:' && proto !== 'https:') {
      return;
    }
    try {
      worker = new Worker('js/computeWorker.js');
      worker.onmessage = (e) => {
        const msg = e.data || {};
        const job = pendingJobs.get(msg.jobId);
        if (!job) return;
        pendingJobs.delete(msg.jobId);
        if (stageSeq[String(job.stage)] !== job.seq) {
          // Superseded by newer slider/action — discard stale result cleanly
          job.resolve(null);
          return;
        }
        if (!msg.ok) {
          job.reject(new Error(msg.error || 'Worker failure'));
          return;
        }
        lastBackend = 'worker';
        lastJobMs = Math.max(1, Math.round(performance.now() - job.startedAt));
        job.resolve(msg.result);
      };
      worker.onerror = () => {
        workerReady = false;
        for (const [, j] of pendingJobs) {
          try {
            j.resolve(null);
          } catch (_) {}
        }
        pendingJobs.clear();
        try {
          worker?.terminate();
        } catch (_) {}
        worker = null;
      };
      workerReady = true;
    } catch (_) {
      workerReady = false;
      worker = null;
    }
  }

  initWorker();

  /**
   * Bumps stage sequence number so any older in-flight Worker job is ignored when it returns.
   * @param {number} stage
   */
  function bumpStageSeq(stage) {
    const key = String(stage);
    stageSeq[key] = (stageSeq[key] || 0) + 1;
    return stageSeq[key];
  }

  /**
   * @param {HTMLCanvasElement} canvas
   * @returns {ArrayBuffer}
   */
  function extractRgbaBuffer(canvas) {
    const W = canvas.width;
    const H = canvas.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return new ArrayBuffer(W * H * 4);
    return ctx.getImageData(0, 0, W, H).data.buffer;
  }

  /**
   * @param {ArrayBuffer} rgbaBuf
   * @param {number} W
   * @param {number} H
   * @returns {HTMLCanvasElement}
   */
  function rgbaBufferToCanvas(rgbaBuf, W, H) {
    const c = Ops.createCanvas(W, H);
    const ctx = c.getContext('2d', { willReadFrequently: true });
    if (ctx) {
      ctx.putImageData(new ImageData(new Uint8ClampedArray(rgbaBuf), W, H), 0, 0);
    }
    return c;
  }

  /**
   * Posts a transferable task to the Worker using latest-wins cancellation.
   * @param {number} stage
   * @param {string} type
   * @param {any} payload
   * @param {Transferable[]} transfers
   */
  function postWorkerJob(stage, type, payload, transfers) {
    if (!worker || !workerReady) return Promise.resolve(null);
    const seq = bumpStageSeq(stage);
    const jobId = nextJobId++;
    const startedAt = performance.now();

    return new Promise((resolve) => {
      pendingJobs.set(jobId, {
        resolve,
        reject: () => resolve(null),
        stage,
        seq,
        startedAt,
      });
      try {
        worker.postMessage({ jobId, type, payload }, transfers);
      } catch (_) {
        pendingJobs.delete(jobId);
        resolve(null);
      }
    });
  }

  /**
   * Async Step 5 merge offloaded to Web Worker.
   * Note: copies masks via .slice() so main-thread Uint8Array buffers are NEVER detached!
   */
  async function runStep5MergeAsync(params) {
    if (!workerReady) return null;
    const {
      facePreciseCanvas,
      corpoSemBordasCanvas,
      origFullCanvas,
      mergeFaceMask,
      origFaceMask1,
      mergeBox,
      options,
    } = params;

    const W = origFullCanvas.width;
    const H = origFullCanvas.height;
    const faceRgba = extractRgbaBuffer(facePreciseCanvas);
    const bodyRgba = extractRgbaBuffer(corpoSemBordasCanvas);
    const origRgba = extractRgbaBuffer(origFullCanvas);
    const mergeCopy = new Uint8Array(mergeFaceMask);
    const origMaskCopy = origFaceMask1 ? new Uint8Array(origFaceMask1) : null;

    const transfers = [faceRgba, bodyRgba, origRgba, mergeCopy.buffer];
    if (origMaskCopy) transfers.push(origMaskCopy.buffer);

    const t0 = performance.now();
    const res = await postWorkerJob(
      5,
      'step5_merge',
      {
        W,
        H,
        faceRgba,
        bodyRgba,
        origRgba,
        mergeFaceMask: mergeCopy,
        origFaceMask1: origMaskCopy,
        mergeBox: mergeBox ? { ...mergeBox } : null,
        options: { ...options },
      },
      transfers
    );
    if (!res) return null;

    return {
      canvas: rgbaBufferToCanvas(res.outRgba, res.W, res.H),
      elapsedMs: Math.max(1, Math.round(performance.now() - t0)),
      backend: 'worker',
    };
  }

  /**
   * Async Step 5.5 detail polishing offloaded to Web Worker.
   */
  async function runStep55DetailsAsync(params) {
    if (!workerReady) return null;
    const {
      inputFinalCanvas,
      origImg1Canvas,
      mergeFaceMask,
      restoreOrigMask,
      mergeBox,
      options,
      metrics,
    } = params;

    const W = inputFinalCanvas.width;
    const H = inputFinalCanvas.height;
    const finalRgba = extractRgbaBuffer(inputFinalCanvas);
    const origRgba = extractRgbaBuffer(origImg1Canvas);
    const mergeCopy = new Uint8Array(mergeFaceMask);
    const restoreCopy = restoreOrigMask ? new Uint8Array(restoreOrigMask) : null;

    const transfers = [finalRgba, origRgba, mergeCopy.buffer];
    if (restoreCopy) transfers.push(restoreCopy.buffer);

    const t0 = performance.now();
    const res = await postWorkerJob(
      5.5,
      'step55_details',
      {
        W,
        H,
        finalRgba,
        origRgba,
        mergeFaceMask: mergeCopy,
        restoreOrigMask: restoreCopy,
        mergeBox: mergeBox ? { ...mergeBox } : null,
        options: { ...options },
        metrics: metrics || null,
      },
      transfers
    );
    if (!res) return null;

    return {
      canvas: rgbaBufferToCanvas(res.outRgba, res.W, res.H),
      metrics: res.metrics,
      elapsedMs: Math.max(1, Math.round(performance.now() - t0)),
      backend: 'worker',
    };
  }

  /**
   * Async Step 6 skin tone equalization offloaded to Web Worker.
   */
  async function runStep6SkinAsync(params) {
    if (!workerReady) return null;
    const {
      inputFinalCanvas,
      origImg1Canvas,
      mergeFaceMask,
      origFaceMask1,
      faceSamples,
      bodySamples,
      options,
      generateMaskPreview,
    } = params;

    const W = inputFinalCanvas.width;
    const H = inputFinalCanvas.height;
    const finalRgba = extractRgbaBuffer(inputFinalCanvas);
    const origRgba = extractRgbaBuffer(origImg1Canvas);
    const mergeCopy = new Uint8Array(mergeFaceMask);
    const origMaskCopy = origFaceMask1 ? new Uint8Array(origFaceMask1) : null;

    const transfers = [finalRgba, origRgba, mergeCopy.buffer];
    if (origMaskCopy) transfers.push(origMaskCopy.buffer);

    const t0 = performance.now();
    const res = await postWorkerJob(
      6,
      'step6_skin',
      {
        W,
        H,
        finalRgba,
        origRgba,
        mergeFaceMask: mergeCopy,
        origFaceMask1: origMaskCopy,
        faceSamples: (faceSamples || []).map((p) => ({ x: p.x, y: p.y })),
        bodySamples: (bodySamples || []).map((p) => ({ x: p.x, y: p.y })),
        options: { ...options },
        generateMaskPreview: Boolean(generateMaskPreview),
      },
      transfers
    );
    if (!res) return null;

    return {
      canvas: rgbaBufferToCanvas(res.outRgba, res.W, res.H),
      maskPreviewCanvas: res.maskRgba ? rgbaBufferToCanvas(res.maskRgba, res.W, res.H) : null,
      diagnostics: res.diagnostics,
      elapsedMs: Math.max(1, Math.round(performance.now() - t0)),
      backend: 'worker',
    };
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
          vec3 p = fract(vec3(xy.x, xy.y, seed) * vec3(0.1031, 0.1030, 0.0973));
          p += dot(p, p.yxz + 33.33);
          return (fract((p.x + p.y) * p.z) * 2.0) - 1.0;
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
            // 1. Sharpness / Focus (5-tap cross blur high-pass in RGB/Luma)
            if (abs(u_sharpness) > 0.5) {
              vec3 cL = texture(u_finalTex, v_uv - vec2(u_texel.x, 0.0)).rgb * 255.0;
              vec3 cR = texture(u_finalTex, v_uv + vec2(u_texel.x, 0.0)).rgb * 255.0;
              vec3 cU = texture(u_finalTex, v_uv - vec2(0.0, u_texel.y)).rgb * 255.0;
              vec3 cD = texture(u_finalTex, v_uv + vec2(0.0, u_texel.y)).rgb * 255.0;
              vec3 blur = (rgb * 2.0 + cL + cR + cU + cD) / 6.0;
              float highFreq = luma(rgb - blur);
              float deltaL = u_sharpness < 0.0
                ? -highFreq * min(1.0, (-u_sharpness / 100.0) * 1.1)
                : clamp(highFreq * (u_sharpness / 100.0) * 1.45, -28.0, 28.0);
              rgb += vec3(deltaL * w);
            }

            // 2. 2D Directional Relighting
            if (abs(u_relightDelta.x) > 0.05 || abs(u_relightDelta.y) > 0.05) {
              vec2 px = v_uv * u_size;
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

    if (st.cachedFinalRef !== inputFinalCanvas) {
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, st.texFinal);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, inputFinalCanvas);
      st.cachedFinalRef = inputFinalCanvas;
    }
    if (st.cachedOrigRef !== origImg1Canvas) {
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, st.texOrig);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, origImg1Canvas);
      st.cachedOrigRef = origImg1Canvas;
    }

    const featherPx = Math.max(4, Math.min(60, Number((options && options.featherPx) ?? 16)));
    const maskKey = `${W}x${H}:${Math.round(featherPx)}:${restoreMaskVersion}`;
    if (st.cachedMaskKey !== maskKey) {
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
    };
  }

  global.SplitMergeEngine = {
    bumpStageSeq,
    runStep5MergeAsync,
    runStep55DetailsAsync,
    runStep6SkinAsync,
    renderStep55WebGL,
    releaseWebGLResources,
    setPwaStatus,
    getEngineStatus,
  };
})(window);
