// @ts-check
/// <reference path="./types.js" />

(function (global) {
  'use strict';

  const Geo = global.SplitMergeGeometry;

  // Fixed, locally bundled assets: inference has no CDN dependency.
  const ASSET_BASE = typeof document !== 'undefined' && document.baseURI
    ? new URL('./assets/vendor/', document.baseURI).href : 'assets/vendor/';
  const VISION_SOURCES = [{
    esm: ASSET_BASE + 'mediapipe-0.10.18/vision_bundle.mjs',
    wasm: ASSET_BASE + 'mediapipe-0.10.18/wasm',
  }];
  const MODEL_URL = ASSET_BASE + 'models/selfie_multiclass_256x256-float32-v1.tflite';
  const LANDMARK_MODEL_URL = ASSET_BASE + 'models/face_landmarker-float16-v1.task';

  const DEFAULT_LABELS = ['background', 'hair', 'body-skin', 'face-skin', 'clothes', 'others'];

  /** @type {{ ImageSegmenter: any, FaceLandmarker: any, fileset: any } | null} */
  let _cachedVision = null;

  /** @type {((canvas: HTMLCanvasElement, onProgress?: (msg: string) => void) => Promise<any>) | null} */
  let _customRunner = null;

  /** @type {((source: HTMLCanvasElement | HTMLImageElement, onProgress?: (msg: string) => void) => Promise<any>) | null} */
  let _customLandmarkRunner = null;

  /**
   * Registers a custom test/mock category runner (used exclusively by automated browser tests).
   * Pass null to restore real MediaPipe execution.
   * @param {((canvas: HTMLCanvasElement, onProgress?: (msg: string) => void) => Promise<any>) | null} fn
   */
  function _setCustomRunner(fn) {
    _customRunner = typeof fn === 'function' ? fn : null;
    releaseResources();
  }

  /**
   * Registers a custom test/mock 3D face landmark runner (used by automated tests).
   * Pass null to restore real MediaPipe FaceLandmarker execution.
   * @param {((source: HTMLCanvasElement | HTMLImageElement, onProgress?: (msg: string) => void) => Promise<any>) | null} fn
   */
  function _setCustomLandmarkRunner(fn) {
    _customLandmarkRunner = typeof fn === 'function' ? fn : null;
    releaseResources();
  }

  /**
   * Lazy-loads @mediapipe/tasks-vision ESM + WASM fileset once on demand.
   * @param {(msg: string) => void} [onProgress]
   */
  async function loadVisionBackend(onProgress) {
    if (_cachedVision) return _cachedVision;

    let lastErr = null;
    for (let i = 0; i < VISION_SOURCES.length; i++) {
      const src = VISION_SOURCES[i];
      try {
        if (onProgress) {
          onProgress(
            i === 0
              ? 'Carregando motor MediaPipe local...'
              : 'Carregando motor MediaPipe local...'
          );
        }
        const mod = await import(src.esm);
        const FilesetResolver = mod.FilesetResolver || (mod.default && mod.default.FilesetResolver);
        const ImageSegmenter = mod.ImageSegmenter || (mod.default && mod.default.ImageSegmenter);
        const FaceLandmarker = mod.FaceLandmarker || (mod.default && mod.default.FaceLandmarker);
        if (!FilesetResolver || !ImageSegmenter) {
          throw new Error('Pacote MediaPipe Tasks Vision inválido.');
        }
        const fileset = await FilesetResolver.forVisionTasks(src.wasm);
        _cachedVision = { ImageSegmenter, FaceLandmarker, fileset };
        return _cachedVision;
      } catch (err) {
        lastErr = err;
      }
    }

    throw lastErr || new Error('Falha ao carregar MediaPipe Tasks Vision.');
  }

  let modelQueue = Promise.resolve();
  let activeModel = null;
  let modelBusy = false;
  let releaseRequested = false;
  let idleTimer = 0;
  let detectorWorker = null;
  let detectorWorkerId = 0;
  let workerModelKind = '';
  let workerIdleTimer = 0;
  let workerDisabled = false;
  let detectorGeneration = 0;
  const workerJobs = new Map();
  const resultCache = [];
  const detectorStats = { cacheHits: 0, modelLoads: 0, inferences: 0, lastMs: 0, delegate: '' };

  function closeModel() {
    clearTimeout(idleTimer);
    if (activeModel) {
      try { activeModel.instance.close(); } catch (_) {}
      activeModel = null;
    }
  }

  function releaseResources() {
    detectorGeneration++;
    resultCache.length = 0;
    releaseRequested = true;
    if (!modelBusy) closeModel();
    clearTimeout(workerIdleTimer);
    if (detectorWorker) detectorWorker.terminate();
    detectorWorker = null;
    workerModelKind = '';
    for (const job of workerJobs.values()) {
      clearTimeout(job.timer);
      job.reject(new DOMException('Análise cancelada.', 'AbortError'));
    }
    workerJobs.clear();
  }

  function failDetectorWorker(reason) {
    if (detectorWorker) detectorWorker.terminate();
    detectorWorker = null;
    workerModelKind = '';
    workerDisabled = true;
    for (const job of workerJobs.values()) {
      clearTimeout(job.timer);
      job.resolve(null);
    }
    workerJobs.clear();
    detectorStats.workerError = reason;
  }

  function runWorkerInference(kind, pixels, width, height, onProgress) {
    if (workerDisabled || typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined' ||
        !['http:', 'https:'].includes(location.protocol)) return Promise.resolve(null);
    if (!detectorWorker) {
      try {
        detectorWorker = new Worker(new URL('./js/faceWorker.js', document.baseURI));
        detectorWorker.onerror = () => failDetectorWorker('O detector em segundo plano não pôde iniciar.');
        detectorWorker.onmessageerror = () => failDetectorWorker('Resposta inválida do detector.');
        detectorWorker.onmessage = (event) => {
          const message = event.data;
          const job = workerJobs.get(message.id);
          if (!job) return;
          if (message.progress) { if (job.onProgress) job.onProgress(message.progress); return; }
          clearTimeout(job.timer);
          workerJobs.delete(message.id);
          if (!message.ok) { job.resolve(null); failDetectorWorker(message.error); return; }
          detectorStats.modelLoads += message.createdModel ? 1 : 0;
          detectorStats.inferences++;
          detectorStats.lastMs = message.elapsedMs;
          detectorStats.delegate = message.delegate;
          detectorStats.backend = 'worker';
          workerModelKind = job.kind;
          job.resolve(message.result);
          if (!workerJobs.size) workerIdleTimer = setTimeout(() => {
            if (detectorWorker) detectorWorker.terminate();
            detectorWorker = null;
            workerModelKind = '';
          }, 20000);
        };
      } catch (error) { failDetectorWorker(error.message); return Promise.resolve(null); }
    }
    clearTimeout(workerIdleTimer);
    const id = ++detectorWorkerId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => failDetectorWorker('Tempo limite do detector em segundo plano.'), 45000);
      workerJobs.set(id, { resolve, reject, timer, kind, onProgress });
      const copy = pixels.slice().buffer;
      try { detectorWorker.postMessage({ id, kind, pixels: copy, width, height }, [copy]); }
      catch (error) { failDetectorWorker(error.message); }
    });
  }

  async function withModel(kind, onProgress, infer, generation) {
    const task = async () => {
      if (generation !== detectorGeneration) throw new DOMException('Análise cancelada.', 'AbortError');
      modelBusy = true;
      releaseRequested = false;
      clearTimeout(idleTimer);
      try {
        const vision = await loadVisionBackend(onProgress);
        if (generation !== detectorGeneration) throw new DOMException('Análise cancelada.', 'AbortError');
        if (!activeModel || activeModel.kind !== kind) {
          closeModel(); // At most one WASM model is retained at a time.
          const factory = kind === 'segment' ? vision.ImageSegmenter : vision.FaceLandmarker;
          if (!factory) throw new Error('Modelo MediaPipe indisponível.');
          const options = kind === 'segment'
            ? { runningMode: 'IMAGE', outputCategoryMask: true, outputConfidenceMasks: false }
            : { runningMode: 'IMAGE', numFaces: 1, outputFacialTransformationMatrixes: true };
          const modelAssetPath = kind === 'segment' ? MODEL_URL : LANDMARK_MODEL_URL;
          if (onProgress) onProgress(kind === 'segment' ? 'Preparando segmentação local...' : 'Preparando landmarks locais...');
          let instance;
          try {
            instance = await factory.createFromOptions(vision.fileset, { ...options, baseOptions: { modelAssetPath, delegate: 'GPU' } });
            detectorStats.delegate = 'GPU';
          } catch (_) {
            instance = await factory.createFromOptions(vision.fileset, { ...options, baseOptions: { modelAssetPath, delegate: 'CPU' } });
            detectorStats.delegate = 'CPU';
          }
          activeModel = { kind, instance };
          detectorStats.modelLoads++;
        }
        if (generation !== detectorGeneration) throw new DOMException('Análise cancelada.', 'AbortError');
        const start = performance.now();
        const result = infer(activeModel.instance);
        detectorStats.lastMs = Math.round(performance.now() - start);
        detectorStats.inferences++;
        detectorStats.backend = 'main';
        return result;
      } catch (error) {
        closeModel();
        throw error;
      } finally {
        modelBusy = false;
        if (releaseRequested || (typeof document !== 'undefined' && document.hidden)) closeModel();
        else idleTimer = setTimeout(closeModel, 20000);
      }
    };
    const next = modelQueue.then(task, task);
    modelQueue = next.catch(() => {});
    return next;
  }

  function cloneResult(result) {
    if (typeof structuredClone === 'function') return structuredClone(result);
    if (result.categories) return { ...result, categories: result.categories.slice(), labels: result.labels.slice() };
    return JSON.parse(JSON.stringify(result));
  }

  function equalPixels(first, second) {
    if (first.length !== second.length) return false;
    const a = new Uint32Array(first.buffer, first.byteOffset, first.length / 4);
    const b = new Uint32Array(second.buffer, second.byteOffset, second.length / 4);
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
  }

  async function runDetector(kind, source, onProgress, infer) {
    const generation = detectorGeneration;
    const srcW = source ? (source.naturalWidth || source.width || 0) : 0;
    const srcH = source ? (source.naturalHeight || source.height || 0) : 0;
    if (srcW < 2 || srcH < 2) throw new Error('Imagem inválida para detecção.');
    const scale = Math.min(1, 512 / Math.max(srcW, srcH));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(16, Math.round(srcW * scale));
    canvas.height = Math.max(16, Math.round(srcH * scale));
    try {
      const context = canvas.getContext('2d', { willReadFrequently: true });
      if (!context) throw new Error('Canvas indisponível para detecção.');
      context.imageSmoothingEnabled = true;
      context.imageSmoothingQuality = 'high';
      context.drawImage(source, 0, 0, canvas.width, canvas.height);
      const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
      // Compare the exact detector input, so edits to an existing canvas cannot reuse stale results.
      const cached = resultCache.find((entry) => entry.kind === kind && entry.srcW === srcW &&
        entry.srcH === srcH && equalPixels(pixels, entry.pixels));
      if (cached) {
        detectorStats.cacheHits++;
        resultCache.splice(resultCache.indexOf(cached), 1);
        resultCache.push(cached);
        if (onProgress) onProgress('Análise reutilizada para esta imagem.');
        return cloneResult(cached.result);
      }
      const workerResult = await runWorkerInference(kind, pixels, canvas.width, canvas.height, onProgress);
      const result = workerResult
        ? (kind === 'segment' ? workerResult : infer({ detect: () => workerResult }, canvas, srcW, srcH))
        : await withModel(kind, onProgress, (model) => infer(model, canvas, srcW, srcH), generation);
      if (generation !== detectorGeneration) throw new DOMException('Análise cancelada.', 'AbortError');
      // Two compact inputs/results cap this cache at roughly 2.5 MiB.
      resultCache.push({ kind, srcW, srcH, pixels, result: cloneResult(result) });
      while (resultCache.length > 2) resultCache.shift();
      return result;
    } finally {
      canvas.width = canvas.height = 0;
    }
  }

  async function segmentImageCategories(source, onProgress) {
    if (_customRunner) return _customRunner(source, onProgress);
    return runDetector('segment', source, onProgress, (segmenter, canvas) => {
      if (onProgress) onProgress('Detectando rosto, cabelo e ombros...');
      let result = null;
      try {
        result = segmenter.segment(canvas);
        const mask = result?.categoryMask;
        if (!mask) throw new Error('O modelo não retornou máscara de categorias.');
        const labels = typeof segmenter.getLabels === 'function' ? segmenter.getLabels() || DEFAULT_LABELS : DEFAULT_LABELS;
        return { categories: new Uint8Array(mask.getAsUint8Array()), width: mask.width || canvas.width,
          height: mask.height || canvas.height, labels, qualityScores: Array.from(result.qualityScores || []) };
      } finally {
        try {
          if (result && typeof result.close === 'function') result.close();
          else result?.categoryMask?.close();
        } catch (_) {}
      }
    });
  }

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', () => { if (document.hidden) releaseResources(); });
  }

  /**
   * Resolves semantic class indices from MediaPipe label list defensively.
   * @param {string[] | undefined} labels
   */
  function resolveClassIds(labels) {
    const ids = {
      BG: 0,
      HAIR: 1,
      BODY_SKIN: 2,
      FACE_SKIN: 3,
      CLOTHES: 4,
      OTHERS: 5,
    };
    if (!Array.isArray(labels) || labels.length === 0) return ids;

    for (let i = 0; i < labels.length; i++) {
      const name = String(labels[i] || '').toLowerCase();
      if (name === 'background' || name.includes('bg')) ids.BG = i;
      else if (name.includes('hair')) ids.HAIR = i;
      else if (name.includes('body')) ids.BODY_SKIN = i;
      else if (name.includes('face')) ids.FACE_SKIN = i;
      else if (name.includes('cloth')) ids.CLOTHES = i;
      else if (name.includes('other') || name.includes('accessor')) ids.OTHERS = i;
    }
    return ids;
  }

  /**
   * Finds the largest 4-connected component where selector(categories[i], x, y) is true.
   * @param {Uint8Array} categories
   * @param {number} W
   * @param {number} H
   * @param {(val: number, x: number, y: number) => boolean} selector
   */
  function extractLargestComponent(categories, W, H, selector) {
    const n = W * H;
    const visited = new Uint8Array(n);
    const queue = new Int32Array(n);

    let bestPixels = null;
    let bestCount = 0;
    let bestMinX = W;
    let bestMinY = H;
    let bestMaxX = -1;
    let bestMaxY = -1;

    for (let y0 = 0; y0 < H; y0++) {
      for (let x0 = 0; x0 < W; x0++) {
        const start = y0 * W + x0;
        if (visited[start] || !selector(categories[start], x0, y0)) continue;

        let head = 0;
        let tail = 0;
        queue[tail++] = start;
        visited[start] = 1;

        let minX = x0;
        let maxX = x0;
        let minY = y0;
        let maxY = y0;

        while (head < tail) {
          const idx = queue[head++];
          const px = idx % W;
          const py = (idx / W) | 0;
          if (px < minX) minX = px;
          if (px > maxX) maxX = px;
          if (py < minY) minY = py;
          if (py > maxY) maxY = py;

          if (px > 0) {
            const ni = idx - 1;
            if (!visited[ni] && selector(categories[ni], px - 1, py)) {
              visited[ni] = 1;
              queue[tail++] = ni;
            }
          }
          if (px + 1 < W) {
            const ni = idx + 1;
            if (!visited[ni] && selector(categories[ni], px + 1, py)) {
              visited[ni] = 1;
              queue[tail++] = ni;
            }
          }
          if (py > 0) {
            const ni = idx - W;
            if (!visited[ni] && selector(categories[ni], px, py - 1)) {
              visited[ni] = 1;
              queue[tail++] = ni;
            }
          }
          if (py + 1 < H) {
            const ni = idx + W;
            if (!visited[ni] && selector(categories[ni], px, py + 1)) {
              visited[ni] = 1;
              queue[tail++] = ni;
            }
          }
        }

        if (tail > bestCount) {
          bestCount = tail;
          bestPixels = queue.slice(0, tail);
          bestMinX = minX;
          bestMinY = minY;
          bestMaxX = maxX;
          bestMaxY = maxY;
        }
      }
    }

    const mask = new Uint8Array(n);
    if (bestPixels) {
      for (let i = 0; i < bestPixels.length; i++) {
        mask[bestPixels[i]] = 1;
      }
    }

    return {
      mask,
      count: bestCount,
      minX: bestMinX,
      minY: bestMinY,
      maxX: bestMaxX,
      maxY: bestMaxY,
    };
  }

  /**
   * Extracts ALL valid 4-connected face components (sorted largest-first, up to 8 faces)
   * so multi-person photos let the user choose which person to isolate.
   *
   * @param {Uint8Array} categories
   * @param {number} W
   * @param {number} H
   * @param {number} faceClassId
   * @param {number} [minPixels]
   */
  function extractAllFaceComponents(categories, W, H, faceClassId, minPixels) {
    const n = W * H;
    const minPx = minPixels ?? Math.max(12, Math.floor(n * 0.001));
    const visited = new Uint8Array(n);
    const queue = new Int32Array(n);
    const results = [];

    for (let y0 = 0; y0 < H; y0++) {
      for (let x0 = 0; x0 < W; x0++) {
        const start = y0 * W + x0;
        if (visited[start] || categories[start] !== faceClassId) continue;

        let head = 0;
        let tail = 0;
        queue[tail++] = start;
        visited[start] = 1;

        let minX = x0;
        let maxX = x0;
        let minY = y0;
        let maxY = y0;
        let sumX = 0;
        let sumY = 0;

        while (head < tail) {
          const idx = queue[head++];
          const px = idx % W;
          const py = (idx / W) | 0;
          sumX += px;
          sumY += py;
          if (px < minX) minX = px;
          if (px > maxX) maxX = px;
          if (py < minY) minY = py;
          if (py > maxY) maxY = py;

          if (px > 0 && !visited[idx - 1] && categories[idx - 1] === faceClassId) {
            visited[idx - 1] = 1;
            queue[tail++] = idx - 1;
          }
          if (px + 1 < W && !visited[idx + 1] && categories[idx + 1] === faceClassId) {
            visited[idx + 1] = 1;
            queue[tail++] = idx + 1;
          }
          if (py > 0 && !visited[idx - W] && categories[idx - W] === faceClassId) {
            visited[idx - W] = 1;
            queue[tail++] = idx - W;
          }
          if (py + 1 < H && !visited[idx + W] && categories[idx + W] === faceClassId) {
            visited[idx + W] = 1;
            queue[tail++] = idx + W;
          }
        }

        if (tail >= minPx) {
          const mask = new Uint8Array(n);
          for (let i = 0; i < tail; i++) mask[queue[i]] = 1;
          results.push({
            mask,
            count: tail,
            minX,
            minY,
            maxX,
            maxY,
            cx: sumX / tail,
            cy: sumY / tail,
          });
        }
      }
    }

    results.sort((a, b) => b.count - a.count);
    return results.slice(0, 8);
  }

  /**
   * Dilates a compact binary mask by `radius` pixels using Chebyshev/square box dilation
   * (used only on low-res <=512px category seed masks to bridge glasses/hairbands).
   * @param {Uint8Array} src
   * @param {number} W
   * @param {number} H
   * @param {number} radius
   */
  function dilateLowResBox(src, W, H, radius) {
    const r = Math.max(0, Math.round(radius));
    if (r === 0) return new Uint8Array(src);
    const tmp = new Uint8Array(W * H);
    const out = new Uint8Array(W * H);

    // Horizontal pass
    for (let y = 0; y < H; y++) {
      const row = y * W;
      let count = 0;
      for (let x = 0; x <= Math.min(W - 1, r); x++) {
        count += src[row + x];
      }
      for (let x = 0; x < W; x++) {
        tmp[row + x] = count > 0 ? 1 : 0;
        const addX = x + r + 1;
        if (addX < W) count += src[row + addX];
        const remX = x - r;
        if (remX >= 0) count -= src[row + remX];
      }
    }

    // Vertical pass
    for (let x = 0; x < W; x++) {
      let count = 0;
      for (let y = 0; y <= Math.min(H - 1, r); y++) {
        count += tmp[y * W + x];
      }
      for (let y = 0; y < H; y++) {
        out[y * W + x] = count > 0 ? 1 : 0;
        const addY = y + r + 1;
        if (addY < H) count += tmp[addY * W + x];
        const remY = y - r;
        if (remY >= 0) count -= tmp[remY * W + x];
      }
    }

    return out;
  }

  /**
   * Keeps only 8-connected components of `candMask` that intersect `seedMask`.
   * Excludes distant people, background arms/hands, or stray garment patches.
   * @param {Uint8Array} candMask
   * @param {Uint8Array} seedMask
   * @param {number} W
   * @param {number} H
   */
  function keepConnectedToSeed(candMask, seedMask, W, H) {
    const n = W * H;
    const out = new Uint8Array(n);
    const queue = new Int32Array(n);
    let head = 0;
    let tail = 0;

    for (let i = 0; i < n; i++) {
      if (candMask[i] === 1 && seedMask[i] === 1) {
        out[i] = 1;
        queue[tail++] = i;
      }
    }

    while (head < tail) {
      const idx = queue[head++];
      const x = idx % W;
      const y = (idx / W) | 0;

      const x0 = x > 0 ? x - 1 : 0;
      const x1 = x + 1 < W ? x + 1 : W - 1;
      const y0 = y > 0 ? y - 1 : 0;
      const y1 = y + 1 < H ? y + 1 : H - 1;

      for (let ny = y0; ny <= y1; ny++) {
        const row = ny * W;
        for (let nx = x0; nx <= x1; nx++) {
          const ni = row + nx;
          if (candMask[ni] === 1 && out[ni] === 0) {
            out[ni] = 1;
            queue[tail++] = ni;
          }
        }
      }
    }

    return out;
  }

  /**
   * Fills interior 0-holes (eyes, mouth, eyeglasses frames inside face/head)
   * without accidentally filling large exterior regions if the head touches borders.
   * @param {Uint8Array} mask
   * @param {number} W
   * @param {number} H
   * @param {number} [maxHoleFraction=0.08]
   */
  function fillInteriorHoles(mask, W, H, maxHoleFraction = 0.08) {
    const n = W * H;
    const exterior = new Uint8Array(n);
    const queue = new Int32Array(n);
    let head = 0;
    let tail = 0;

    const enqueue = (idx) => {
      if (mask[idx] === 0 && exterior[idx] === 0) {
        exterior[idx] = 1;
        queue[tail++] = idx;
      }
    };

    for (let x = 0; x < W; x++) {
      enqueue(x);
      enqueue((H - 1) * W + x);
    }
    for (let y = 1; y < H - 1; y++) {
      enqueue(y * W);
      enqueue(y * W + (W - 1));
    }

    while (head < tail) {
      const idx = queue[head++];
      const x = idx % W;
      const y = (idx / W) | 0;
      if (x > 0) enqueue(idx - 1);
      if (x + 1 < W) enqueue(idx + 1);
      if (y > 0) enqueue(idx - W);
      if (y + 1 < H) enqueue(idx + W);
    }

    // Group remaining unreachable 0-pixels by component so overly large pockets aren't blind-filled
    const maxHolePx = Math.max(16, Math.floor(n * maxHoleFraction));
    const seenHole = new Uint8Array(n);
    const compBuf = new Int32Array(Math.min(n, maxHolePx + 64));

    for (let i = 0; i < n; i++) {
      if (mask[i] === 0 && exterior[i] === 0 && seenHole[i] === 0) {
        let chHead = 0;
        let chTail = 0;
        let overflow = false;
        seenHole[i] = 1;
        compBuf[chTail++] = i;

        // BFS using separate full queue if larger than compBuf
        let bigQueue = null;
        while (chHead < (bigQueue ? bigQueue.length : chTail)) {
          const cur = bigQueue ? bigQueue[chHead++] : compBuf[chHead++];
          const cx = cur % W;
          const cy = (cur / W) | 0;

          const pushNbr = (ni) => {
            if (mask[ni] === 0 && exterior[ni] === 0 && seenHole[ni] === 0) {
              seenHole[ni] = 1;
              if (!bigQueue) {
                if (chTail < compBuf.length) {
                  compBuf[chTail++] = ni;
                } else {
                  overflow = true;
                  bigQueue = Array.from(compBuf);
                  bigQueue.push(ni);
                }
              } else {
                bigQueue.push(ni);
              }
            }
          };

          if (cx > 0) pushNbr(cur - 1);
          if (cx + 1 < W) pushNbr(cur + 1);
          if (cy > 0) pushNbr(cur - W);
          if (cy + 1 < H) pushNbr(cur + W);
        }

        if (!overflow && chTail <= maxHolePx) {
          for (let k = 0; k < chTail; k++) {
            mask[compBuf[k]] = 1;
          }
        }
      }
    }
  }

  /**
   * Bilinearly upsamples a low-res binary mask (cw x ch) into targetW x targetH binary Uint8Array,
   * eliminating coarse block/staircase artifacts from 256x256 segmentation maps.
   * @param {Uint8Array} lowMask
   * @param {number} cw
   * @param {number} ch
   * @param {number} targetW
   * @param {number} targetH
   * @returns {Uint8Array}
   */
  function upsampleBinaryMaskBilinear(lowMask, cw, ch, targetW, targetH) {
    const out = new Uint8Array(targetW * targetH);
    if (cw === targetW && ch === targetH) {
      out.set(lowMask);
      return out;
    }

    const xLut0 = new Int32Array(targetW);
    const xLut1 = new Int32Array(targetW);
    const xFrac = new Float32Array(targetW);

    for (let x = 0; x < targetW; x++) {
      const sx = Math.max(0, Math.min(cw - 1, ((x + 0.5) * cw) / targetW - 0.5));
      const x0 = Math.floor(sx);
      const x1 = Math.min(cw - 1, x0 + 1);
      xLut0[x] = x0;
      xLut1[x] = x1;
      xFrac[x] = sx - x0;
    }

    for (let y = 0; y < targetH; y++) {
      const sy = Math.max(0, Math.min(ch - 1, ((y + 0.5) * ch) / targetH - 0.5));
      const y0 = Math.floor(sy);
      const y1 = Math.min(ch - 1, y0 + 1);
      const fy = sy - y0;
      const row0 = y0 * cw;
      const row1 = y1 * cw;
      const dstRow = y * targetW;

      for (let x = 0; x < targetW; x++) {
        const x0 = xLut0[x];
        const x1 = xLut1[x];
        const fx = xFrac[x];
        const v00 = lowMask[row0 + x0];
        const v10 = lowMask[row0 + x1];
        const v01 = lowMask[row1 + x0];
        const v11 = lowMask[row1 + x1];
        const top = v00 + (v10 - v00) * fx;
        const bot = v01 + (v11 - v01) * fx;
        const val = top + (bot - top) * fy;
        out[dstRow + x] = val >= 0.5 ? 1 : 0;
      }
    }

    return out;
  }

  /**
   * Computes orthonormal canvas vectors along tilted torso axis angleRad:
   * `angleRad > 0` matches clockwise `ctx.rotate(+angleRad)`.
   * @param {number} angleRad
   */
  function axisVectorsFromAngle(angleRad) {
    const s = Math.sin(angleRad);
    const c = Math.cos(angleRad);
    return {
      down: { x: -s, y: c },
      right: { x: c, y: s },
    };
  }

  /**
   * Estimates head-to-torso inclination and rotated face bounds from MediaPipe categories.
   * Uses a 2-pass distance-weighted upper-body centroid relative to face centroid so tilted
   * poses react naturally (and clamps auto-angle to [-60°, +60°]).
   *
   * @param {Uint8Array} categories
   * @param {number} cw
   * @param {number} ch
   * @param {{ mask: Uint8Array, minX: number, minY: number, maxX: number, maxY: number }} faceComp
   * @param {{ BODY_SKIN: number, CLOTHES: number }} ids
   */
  function estimateTorsoPose(categories, cw, ch, faceComp, ids) {
    let sumFx = 0;
    let sumFy = 0;
    let fCnt = 0;
    for (let y = faceComp.minY; y <= faceComp.maxY; y++) {
      const row = y * cw;
      for (let x = faceComp.minX; x <= faceComp.maxX; x++) {
        if (faceComp.mask[row + x] === 1) {
          sumFx += x;
          sumFy += y;
          fCnt++;
        }
      }
    }
    const faceCx = fCnt > 0 ? sumFx / fCnt : (faceComp.minX + faceComp.maxX) * 0.5;
    const faceCy = fCnt > 0 ? sumFy / fCnt : (faceComp.minY + faceComp.maxY) * 0.5;
    const rawFW = Math.max(4, faceComp.maxX - faceComp.minX + 1);
    const rawFH = Math.max(4, faceComp.maxY - faceComp.minY + 1);
    const fD = Math.max(rawFW, rawFH);

    // Pass 1: distance-weighted upper body centroid relative to face
    const minDist1 = fD * 0.55;
    const maxDist1 = fD * 2.2;
    let vx1 = 0;
    let vy1 = 0;
    let w1Sum = 0;

    const scanY0 = Math.max(0, Math.floor(faceCy - fD * 0.4));
    const scanY1 = Math.min(ch - 1, Math.ceil(faceCy + maxDist1));
    const scanX0 = Math.max(0, Math.floor(faceCx - maxDist1));
    const scanX1 = Math.min(cw - 1, Math.ceil(faceCx + maxDist1));

    for (let y = scanY0; y <= scanY1; y++) {
      const row = y * cw;
      const dy = y - faceCy;
      for (let x = scanX0; x <= scanX1; x++) {
        const c = categories[row + x];
        if (c !== ids.BODY_SKIN && c !== ids.CLOTHES) continue;
        const dx = x - faceCx;
        const dist = Math.hypot(dx, dy);
        if (dist < minDist1 || dist > maxDist1) continue;
        if (dy < -fD * 0.25) continue;
        const w = 1 / (1 + dist / fD);
        vx1 += dx * w;
        vy1 += dy * w;
        w1Sum += w;
      }
    }

    let angleRad = 0;
    if (w1Sum >= 12) {
      const len1 = Math.max(1e-5, Math.hypot(vx1, vy1));
      const ux1 = vx1 / len1;
      const uy1 = vy1 / len1;
      const rx1 = uy1;
      const ry1 = -ux1;

      // Pass 2: filter strictly along torso corridor to reject outstretched side arms
      let vx2 = 0;
      let vy2 = 0;
      let cnt2 = 0;
      for (let y = scanY0; y <= scanY1; y++) {
        const row = y * cw;
        const dy = y - faceCy;
        for (let x = scanX0; x <= scanX1; x++) {
          const c = categories[row + x];
          if (c !== ids.BODY_SKIN && c !== ids.CLOTHES) continue;
          const dx = x - faceCx;
          const projS = dx * ux1 + dy * uy1;
          const projT = dx * rx1 + dy * ry1;
          if (projS >= fD * 0.45 && projS <= fD * 2.0 && Math.abs(projT) <= fD * 1.25) {
            const w = 1 / (1 + projS / fD);
            vx2 += dx * w;
            vy2 += dy * w;
            cnt2++;
          }
        }
      }

      if (cnt2 >= 25) {
        angleRad = Math.atan2(-vx2, vy2);
      } else {
        angleRad = Math.atan2(-vx1, vy1);
      }
      const maxRad = (60 * Math.PI) / 180;
      if (!Number.isFinite(angleRad)) angleRad = 0;
      else angleRad = Math.max(-maxRad, Math.min(maxRad, angleRad));
    }

    const { down, right } = axisVectorsFromAngle(angleRad);
    let sMin = Infinity;
    let sMax = -Infinity;
    let tMin = Infinity;
    let tMax = -Infinity;

    for (let y = faceComp.minY; y <= faceComp.maxY; y++) {
      const row = y * cw;
      const dy = y - faceCy;
      for (let x = faceComp.minX; x <= faceComp.maxX; x++) {
        if (faceComp.mask[row + x] !== 1) continue;
        const dx = x - faceCx;
        const s = dx * down.x + dy * down.y;
        const t = dx * right.x + dy * right.y;
        if (s < sMin) sMin = s;
        if (s > sMax) sMax = s;
        if (t < tMin) tMin = t;
        if (t > tMax) tMax = t;
      }
    }

    if (!Number.isFinite(sMin)) {
      sMin = -rawFH * 0.5;
      sMax = rawFH * 0.5;
      tMin = -rawFW * 0.5;
      tMax = rawFW * 0.5;
    }

    const axisFW = Math.max(4, tMax - tMin + 1);
    const axisFH = Math.max(4, sMax - sMin + 1);
    const sChin = sMax;

    // Lateral torso centerline offset along tilted `right` axis
    const tSumBounds = axisFW * 2.2;
    let sumT = 0;
    let tCnt = 0;
    const bandS0 = sChin + axisFH * 0.15;
    const bandS1 = sChin + axisFH * 0.85;
    for (let y = scanY0; y <= scanY1; y++) {
      const row = y * cw;
      const dy = y - faceCy;
      for (let x = scanX0; x <= scanX1; x++) {
        const c = categories[row + x];
        if (c !== ids.BODY_SKIN && c !== ids.CLOTHES) continue;
        const dx = x - faceCx;
        const s = dx * down.x + dy * down.y;
        const t = dx * right.x + dy * right.y;
        if (s >= bandS0 && s <= bandS1 && Math.abs(t) <= tSumBounds) {
          sumT += t;
          tCnt++;
        }
      }
    }
    const rawShiftT = tCnt >= 20 ? sumT / tCnt : 0;
    const torsoShiftT = Math.max(-axisFW * 0.4, Math.min(axisFW * 0.4, rawShiftT));

    return {
      faceCx,
      faceCy,
      angleRad,
      angleDeg: (angleRad * 180) / Math.PI,
      down,
      right,
      sMin,
      sMax,
      tMin,
      tMax,
      sChin,
      axisFW,
      axisFH,
      torsoShiftT,
    };
  }

  /**
   * Computes tilted face projection bounds & torso centerline for a given effective angle.
   * @param {Uint8Array} categories
   * @param {number} cw
   * @param {number} ch
   * @param {{ mask: Uint8Array, minX: number, minY: number, maxX: number, maxY: number }} faceComp
   * @param {{ faceCx: number, faceCy: number }} basePose
   * @param {number} angleRad
   * @param {{ BODY_SKIN: number, CLOTHES: number }} ids
   */
  function projectFaceAtAngle(categories, cw, ch, faceComp, basePose, angleRad, ids) {
    const { down, right } = axisVectorsFromAngle(angleRad);
    const { faceCx, faceCy } = basePose;

    let sMin = Infinity;
    let sMax = -Infinity;
    let tMin = Infinity;
    let tMax = -Infinity;
    for (let y = faceComp.minY; y <= faceComp.maxY; y++) {
      const row = y * cw;
      const dy = y - faceCy;
      for (let x = faceComp.minX; x <= faceComp.maxX; x++) {
        if (faceComp.mask[row + x] !== 1) continue;
        const dx = x - faceCx;
        const s = dx * down.x + dy * down.y;
        const t = dx * right.x + dy * right.y;
        if (s < sMin) sMin = s;
        if (s > sMax) sMax = s;
        if (t < tMin) tMin = t;
        if (t > tMax) tMax = t;
      }
    }

    const rawFW = Math.max(4, faceComp.maxX - faceComp.minX + 1);
    const rawFH = Math.max(4, faceComp.maxY - faceComp.minY + 1);
    const axisFW = Number.isFinite(tMin) ? Math.max(4, tMax - tMin + 1) : rawFW;
    const axisFH = Number.isFinite(sMin) ? Math.max(4, sMax - sMin + 1) : rawFH;
    const sChin = Number.isFinite(sMax) ? sMax : rawFH * 0.5;

    const maxR = Math.max(axisFW, axisFH) * 2.2;
    const scanY0 = Math.max(0, Math.floor(faceCy - maxR * 0.4));
    const scanY1 = Math.min(ch - 1, Math.ceil(faceCy + maxR));
    const scanX0 = Math.max(0, Math.floor(faceCx - maxR));
    const scanX1 = Math.min(cw - 1, Math.ceil(faceCx + maxR));

    let sumT = 0;
    let tCnt = 0;
    const bandS0 = sChin + axisFH * 0.15;
    const bandS1 = sChin + axisFH * 0.85;
    for (let y = scanY0; y <= scanY1; y++) {
      const row = y * cw;
      const dy = y - faceCy;
      for (let x = scanX0; x <= scanX1; x++) {
        const c = categories[row + x];
        if (c !== ids.BODY_SKIN && c !== ids.CLOTHES) continue;
        const dx = x - faceCx;
        const s = dx * down.x + dy * down.y;
        const t = dx * right.x + dy * right.y;
        if (s >= bandS0 && s <= bandS1 && Math.abs(t) <= axisFW * 2.2) {
          sumT += t;
          tCnt++;
        }
      }
    }
    const rawShiftT = tCnt >= 20 ? sumT / tCnt : 0;
    const torsoShiftT = Math.max(-axisFW * 0.4, Math.min(axisFW * 0.4, rawShiftT));

    return { down, right, sChin, axisFW, axisFH, torsoShiftT };
  }

  /**
   * Zeroes out an inverted-U / smooth rounded dome cutout aligned to the tilted torso axis `(down, right)`,
   * centered on the torso centerline so breasts/chest stay unselected even when tilted,
   * while tilted shoulders and descending outer arms outside `±chestHalfW` remain selected.
   *
   * @param {Uint8Array} mask
   * @param {number} W
   * @param {number} H
   * @param {{
   *   originX: number,
   *   originY: number,
   *   down: { x: number, y: number },
   *   right: { x: number, y: number },
   *   chestTopS: number,
   *   chestHalfW: number,
   *   archRoundness: number
   * }} params
   */
  function applyChestExclusionArch(mask, W, H, params) {
    const { originX, originY, down, right, chestTopS, chestHalfW, archRoundness } = params;
    if (chestHalfW < 2) return;

    for (let y = 0; y < H; y++) {
      const row = y * W;
      const dy = y - originY;
      for (let x = 0; x < W; x++) {
        if (mask[row + x] === 0) continue;
        const dx = x - originX;
        const t = dx * right.x + dy * right.y;
        if (Math.abs(t) > chestHalfW) continue;
        const s = dx * down.x + dy * down.y;
        if (s < chestTopS) continue;
        const u = t / chestHalfW;
        const archS = chestTopS + archRoundness * (1 - Math.sqrt(Math.max(0, 1 - u * u)));
        if (s >= archS) {
          mask[row + x] = 0;
        }
      }
    }
  }

  /**
   * Builds a clean target-resolution binary mask (`1` = Face/Head region, `0` = Corpo/Background)
   * from a Selfie Multiclass category map according to user mode, tilted torso angle & margin ("folga").
   *
   * @param {{ categories: Uint8Array, width: number, height: number, labels?: string[] }} catData
   * @param {number} targetW
   * @param {number} targetH
   * @param {{
   *   mode?: 'face' | 'face-hair' | 'head-shoulders',
   *   marginPx?: number,
   *   smoothPx?: number,
   *   shoulderDepth?: number,
   *   includeCollar?: boolean,
   *   excludeChest?: boolean,
   *   chestTop?: number,
   *   chestWidth?: number,
   *   tiltOffsetDeg?: number,
   *   faceIndex?: number
   * }} [opts]
   * @returns {{
   *   mask: Uint8Array,
   *   facePixels: number,
   *   bodyPixels: number,
   *   hasFace: boolean,
   *   faceBbox: RectBox | null,
   *   detectedTiltDeg: number,
   *   faces: { index: number, cx: number, cy: number, bbox: RectBox, count: number }[],
   *   selectedFaceIndex: number
   * }}
   */
  function buildHeadRegionMaskFromCategories(catData, targetW, targetH, opts = {}) {
    const mode = opts.mode || 'face-hair';
    const marginPx = Math.max(0, Math.min(80, Number(opts.marginPx ?? 10)));
    const smoothPx = Math.max(0, Math.min(12, Number(opts.smoothPx ?? 3)));
    const shoulderDepth = Math.max(0.25, Math.min(2.0, Number(opts.shoulderDepth ?? 0.7)));
    const includeCollar = opts.includeCollar !== false;
    const excludeChest = Boolean(opts.excludeChest);
    const chestTop = Math.max(0.15, Math.min(1.4, Number(opts.chestTop ?? 0.5)));
    const chestWidth = Math.max(0.35, Math.min(1.6, Number(opts.chestWidth ?? 0.9)));
    const tiltOffsetDeg = Math.max(-60, Math.min(60, Number(opts.tiltOffsetDeg ?? 0)));
    const reqFaceIdx = Math.max(0, Math.floor(Number(opts.faceIndex ?? 0)));

    const totalTarget = targetW * targetH;
    if (!catData || !catData.categories || catData.width < 2 || catData.height < 2) {
      return {
        mask: new Uint8Array(totalTarget),
        facePixels: 0,
        bodyPixels: totalTarget,
        hasFace: false,
        faceBbox: null,
        detectedTiltDeg: 0,
        faces: [],
        selectedFaceIndex: 0,
      };
    }

    const { categories, width: cw, height: ch, labels } = catData;
    const ids = resolveClassIds(labels);
    const sxScale = targetW / cw;
    const syScale = targetH / ch;

    // 1. Locate all valid face components (`face-skin`, with upper `body-skin` fallback for stylized portraits)
    const minFaceLowPx = Math.max(10, Math.floor(cw * ch * 0.0008));
    let faceComps = extractAllFaceComponents(categories, cw, ch, ids.FACE_SKIN, minFaceLowPx);
    if (faceComps.length === 0) {
      const upperFallback = extractLargestComponent(
        categories,
        cw,
        ch,
        (v, _x, y) => v === ids.BODY_SKIN && y < ch * 0.65
      );
      if (upperFallback.count >= 8) {
        faceComps = [
          {
            ...upperFallback,
            cx: (upperFallback.minX + upperFallback.maxX) * 0.5,
            cy: (upperFallback.minY + upperFallback.maxY) * 0.5,
          },
        ];
      }
    }

    if (faceComps.length === 0) {
      return {
        mask: new Uint8Array(totalTarget),
        facePixels: 0,
        bodyPixels: totalTarget,
        hasFace: false,
        faceBbox: null,
        detectedTiltDeg: 0,
        faces: [],
        selectedFaceIndex: 0,
      };
    }

    const selectedFaceIndex = Math.min(faceComps.length - 1, reqFaceIdx);
    const faceComp = faceComps[selectedFaceIndex];
    const facesOut = faceComps.map((fc, idx) => ({
      index: idx,
      cx: Math.round(fc.cx * sxScale),
      cy: Math.round(fc.cy * syScale),
      count: fc.count,
      bbox: {
        x: Math.round(fc.minX * sxScale),
        y: Math.round(fc.minY * syScale),
        w: Math.max(1, Math.round((fc.maxX - fc.minX + 1) * sxScale)),
        h: Math.max(1, Math.round((fc.maxY - fc.minY + 1) * syScale)),
      },
    }));

    const fW = Math.max(4, faceComp.maxX - faceComp.minX + 1);
    const fH = Math.max(4, faceComp.maxY - faceComp.minY + 1);
    const fCx = (faceComp.minX + faceComp.maxX) * 0.5;
    const padBridge = Math.max(2, Math.round(Math.min(fW, fH) * 0.1));
    const expandedFaceSeed = dilateLowResBox(faceComp.mask, cw, ch, padBridge);

    // Estimate automatic torso tilt and apply optional user tilt offset
    const pose = estimateTorsoPose(categories, cw, ch, faceComp, ids);
    const effAngleRad = Math.max(
      (-75 * Math.PI) / 180,
      Math.min((75 * Math.PI) / 180, pose.angleRad + (tiltOffsetDeg * Math.PI) / 180)
    );
    const effProj =
      Math.abs(tiltOffsetDeg) < 0.05
        ? pose
        : projectFaceAtAngle(categories, cw, ch, faceComp, pose, effAngleRad, ids);

    const { down, right, sChin, axisFW, axisFH, torsoShiftT } = effProj;

    /** @type {Uint8Array} */
    let lowMask;

    if (mode === 'face') {
      const cand = new Uint8Array(cw * ch);
      const minX = Math.floor(faceComp.minX - fW * 0.08);
      const maxX = Math.ceil(faceComp.maxX + fW * 0.08);
      const minY = Math.floor(faceComp.minY - fH * 0.08);
      const maxY = Math.ceil(faceComp.maxY + fH * 0.08);

      for (let y = 0; y < ch; y++) {
        const row = y * cw;
        const inY = y >= minY && y <= maxY;
        for (let x = 0; x < cw; x++) {
          const i = row + x;
          if (faceComp.mask[i] === 1) {
            cand[i] = 1;
          } else if (inY && x >= minX && x <= maxX && categories[i] === ids.OTHERS) {
            cand[i] = 1;
          }
        }
      }

      lowMask = keepConnectedToSeed(cand, expandedFaceSeed, cw, ch);
      fillInteriorHoles(lowMask, cw, ch, 0.08);
    } else if (mode === 'face-hair') {
      const cand = new Uint8Array(cw * ch);
      const cutS = sChin + axisFH * 0.55;
      const halfSpanT = axisFW * 2.1;

      for (let y = 0; y < ch; y++) {
        const row = y * cw;
        const dy = y - pose.faceCy;
        for (let x = 0; x < cw; x++) {
          const dx = x - pose.faceCx;
          const s = dx * down.x + dy * down.y;
          if (s > cutS) continue;
          const t = dx * right.x + dy * right.y;
          if (Math.abs(t) > halfSpanT) continue;
          const i = row + x;
          const c = categories[i];
          if (c === ids.FACE_SKIN || c === ids.HAIR || c === ids.OTHERS || faceComp.mask[i] === 1) {
            cand[i] = 1;
          }
        }
      }

      lowMask = keepConnectedToSeed(cand, expandedFaceSeed, cw, ch);
      fillInteriorHoles(lowMask, cw, ch, 0.08);
    } else {
      // 'head-shoulders' in rotated torso `(s, t)` space
      const cand = new Uint8Array(cw * ch);
      const cutS = sChin + axisFH * shoulderDepth;
      const halfSpanT = axisFW * (1.35 + shoulderDepth * 0.95);
      const collarMinS = sChin - axisFH * 0.12;
      const shoulderSeed = dilateLowResBox(
        faceComp.mask,
        cw,
        ch,
        Math.max(3, Math.round(Math.min(fW, fH) * 0.16))
      );

      for (let y = 0; y < ch; y++) {
        const row = y * cw;
        const dy = y - pose.faceCy;
        for (let x = 0; x < cw; x++) {
          const dx = x - pose.faceCx;
          const s = dx * down.x + dy * down.y;
          if (s > cutS) continue;
          const t = dx * right.x + dy * right.y;
          if (Math.abs(t - torsoShiftT) > halfSpanT) continue;
          const i = row + x;
          const c = categories[i];
          if (
            c === ids.FACE_SKIN ||
            c === ids.HAIR ||
            c === ids.BODY_SKIN ||
            c === ids.OTHERS ||
            faceComp.mask[i] === 1 ||
            (includeCollar && c === ids.CLOTHES && s >= collarMinS)
          ) {
            cand[i] = 1;
          }
        }
      }

      lowMask = keepConnectedToSeed(cand, shoulderSeed, cw, ch);
      fillInteriorHoles(lowMask, cw, ch, 0.08);
    }

    // 2. Smoothly upsample to target dimensions
    let fullMask = upsampleBinaryMaskBilinear(lowMask, cw, ch, targetW, targetH);

    // 3. Apply "folga" (exact Euclidean dilation in target pixels)
    if (marginPx > 0 && Geo && Geo.computeEDT2DSq && Geo.dilateMaskWithEDT) {
      const edtSq = Geo.computeEDT2DSq(fullMask, 1, targetW, targetH);
      fullMask = Geo.dilateMaskWithEDT(fullMask, edtSq, null, marginPx);
    }

    // 4. Contour smoothing so edges have organic curvature without staircase corners
    if (smoothPx >= 1 && Geo && Geo.smoothBinaryMask) {
      fullMask = Geo.smoothBinaryMask(fullMask, targetW, targetH, smoothPx);
    }

    const avgScale = Math.sqrt(sxScale * syScale);

    // 5. Tilted chest / bust exclusion arch (applied AFTER dilation & smoothing)
    if (excludeChest && mode !== 'face') {
      const originLowX = pose.faceCx + torsoShiftT * right.x;
      const originLowY = pose.faceCy + torsoShiftT * right.y;
      const originX = originLowX * sxScale;
      const originY = originLowY * syScale;
      const torsoDeltaS = torsoShiftT * (right.x * down.x + right.y * down.y);
      const chestTopS = (sChin + axisFH * chestTop - torsoDeltaS) * avgScale;
      const chestHalfW = axisFW * avgScale * 0.92 * chestWidth;
      const archRoundness = axisFH * avgScale * 0.2;

      applyChestExclusionArch(fullMask, targetW, targetH, {
        originX,
        originY,
        down,
        right,
        chestTopS,
        chestHalfW,
        archRoundness,
      });
    }

    let facePixels = 0;
    for (let i = 0; i < totalTarget; i++) {
      if (fullMask[i] === 1) facePixels++;
    }

    return {
      mask: fullMask,
      facePixels,
      bodyPixels: totalTarget - facePixels,
      hasFace: facePixels > 0,
      faceBbox: {
        x: Math.round(faceComp.minX * sxScale),
        y: Math.round(faceComp.minY * syScale),
        w: Math.max(1, Math.round(fW * sxScale)),
        h: Math.max(1, Math.round(fH * syScale)),
      },
      detectedTiltDeg: Math.round(pose.angleDeg * 10) / 10,
      faces: facesOut,
      selectedFaceIndex,
    };
  }

  /**
   * Measures head dimensions, shoulder width, head centroid & torso tilt from a MediaPipe
   * category map, scaled to `imgW x imgH`.
   *
   * @param {{ categories: Uint8Array, width: number, height: number, labels?: string[] }} catData
   * @param {number} imgW
   * @param {number} imgH
   */
  function measureHeadAndShoulders(catData, imgW, imgH) {
    if (!catData || !catData.categories || catData.width < 2 || catData.height < 2) {
      return {
        hasFace: false,
        headCenter: { x: imgW * 0.5, y: imgH * 0.5 },
        headWidth: 0,
        headHeight: 0,
        headSize: 0,
        hasShoulders: false,
        shoulderWidth: 0,
        shoulderLeft: null,
        shoulderRight: null,
        shoulderMid: null,
        torsoAngleDeg: 0,
        faceBbox: null,
      };
    }

    const { categories, width: cw, height: ch, labels } = catData;
    const ids = resolveClassIds(labels);

    let faceComp = extractLargestComponent(categories, cw, ch, (v) => v === ids.FACE_SKIN);
    if (faceComp.count < Math.max(10, Math.floor(cw * ch * 0.0008))) {
      const upperFallback = extractLargestComponent(
        categories,
        cw,
        ch,
        (v, _x, y) => v === ids.BODY_SKIN && y < ch * 0.65
      );
      if (upperFallback.count > faceComp.count) faceComp = upperFallback;
    }

    if (faceComp.count < 8) {
      return {
        hasFace: false,
        headCenter: { x: imgW * 0.5, y: imgH * 0.5 },
        headWidth: 0,
        headHeight: 0,
        headSize: 0,
        hasShoulders: false,
        shoulderWidth: 0,
        shoulderLeft: null,
        shoulderRight: null,
        shoulderMid: null,
        torsoAngleDeg: 0,
        faceBbox: null,
      };
    }

    const pose = estimateTorsoPose(categories, cw, ch, faceComp, ids);
    const { down, right, sChin, axisFW, axisFH } = pose;
    const sx = imgW / cw;
    const sy = imgH / ch;

    // Robust 5th-95th percentile head dimensions along tilted axes
    const tsFace = [];
    const ssFace = [];
    for (let y = faceComp.minY; y <= faceComp.maxY; y++) {
      const row = y * cw;
      const dy = y - pose.faceCy;
      for (let x = faceComp.minX; x <= faceComp.maxX; x++) {
        if (faceComp.mask[row + x] !== 1) continue;
        const dx = x - pose.faceCx;
        tsFace.push(dx * right.x + dy * right.y);
        ssFace.push(dx * down.x + dy * down.y);
      }
    }
    tsFace.sort((a, b) => a - b);
    ssFace.sort((a, b) => a - b);
    const q = (arr, p) => arr[Math.max(0, Math.min(arr.length - 1, Math.floor((arr.length - 1) * p)))];
    const spanT = Math.max(axisFW * 0.7, q(tsFace, 0.96) - q(tsFace, 0.04) + 1);
    const spanS = Math.max(axisFH * 0.7, q(ssFace, 0.96) - q(ssFace, 0.04) + 1);

    const headWidth = Math.round(spanT * Math.hypot(right.x * sx, right.y * sy) * 10) / 10;
    const headHeight = Math.round(spanS * Math.hypot(down.x * sx, down.y * sy) * 10) / 10;
    const headSize = Math.round(Math.sqrt(headWidth * headHeight) * 10) / 10;
    const headCenter = {
      x: Math.round(pose.faceCx * sx * 10) / 10,
      y: Math.round(pose.faceCy * sy * 10) / 10,
    };

    // Connected upper-body shoulder width measurement (excluding stray hands/people & outstretched forearms)
    const fW = Math.max(4, faceComp.maxX - faceComp.minX + 1);
    const fH = Math.max(4, faceComp.maxY - faceComp.minY + 1);
    const seed = dilateLowResBox(faceComp.mask, cw, ch, Math.max(3, Math.round(Math.min(fW, fH) * 0.16)));
    const personCand = new Uint8Array(cw * ch);
    for (let i = 0; i < cw * ch; i++) {
      const c = categories[i];
      if (
        c === ids.FACE_SKIN ||
        c === ids.BODY_SKIN ||
        c === ids.CLOTHES ||
        c === ids.HAIR ||
        c === ids.OTHERS
      ) {
        personCand[i] = 1;
      }
    }
    const connectedPerson = keepConnectedToSeed(personCand, seed, cw, ch);

    const shBand0 = sChin + axisFH * 0.2;
    const shBand1 = sChin + axisFH * 0.72;
    const maxLat = axisFW * 2.4;
    const tsShoulder = [];
    let sumShS = 0;

    for (let y = 0; y < ch; y++) {
      const row = y * cw;
      const dy = y - pose.faceCy;
      for (let x = 0; x < cw; x++) {
        const i = row + x;
        if (connectedPerson[i] !== 1) continue;
        const c = categories[i];
        if (c !== ids.BODY_SKIN && c !== ids.CLOTHES) continue;
        const dx = x - pose.faceCx;
        const s = dx * down.x + dy * down.y;
        if (s < shBand0 || s > shBand1) continue;
        const t = dx * right.x + dy * right.y;
        if (Math.abs(t - pose.torsoShiftT) > maxLat) continue;
        tsShoulder.push(t);
        sumShS += s;
      }
    }

    let hasShoulders = false;
    let shoulderWidth = 0;
    let shoulderLeft = null;
    let shoulderRight = null;
    let shoulderMid = null;

    if (tsShoulder.length >= 24) {
      tsShoulder.sort((a, b) => a - b);
      const tLowL = q(tsShoulder, 0.03);
      const tLowR = q(tsShoulder, 0.97);
      const avgLowS = sumShS / tsShoulder.length;
      const spanLow = Math.max(0, tLowR - tLowL + 1);
      const pxPerT = Math.hypot(right.x * sx, right.y * sy);
      const measuredW = Math.round(spanLow * pxPerT * 10) / 10;

      if (measuredW >= headWidth * 1.22) {
        hasShoulders = true;
        shoulderWidth = measuredW;
        shoulderLeft = {
          x: Math.round((pose.faceCx + tLowL * right.x + avgLowS * down.x) * sx * 10) / 10,
          y: Math.round((pose.faceCy + tLowL * right.y + avgLowS * down.y) * sy * 10) / 10,
        };
        shoulderRight = {
          x: Math.round((pose.faceCx + tLowR * right.x + avgLowS * down.x) * sx * 10) / 10,
          y: Math.round((pose.faceCy + tLowR * right.y + avgLowS * down.y) * sy * 10) / 10,
        };
        shoulderMid = {
          x: (shoulderLeft.x + shoulderRight.x) * 0.5,
          y: (shoulderLeft.y + shoulderRight.y) * 0.5,
        };
      }
    }

    return {
      hasFace: true,
      headCenter,
      headWidth,
      headHeight,
      headSize,
      hasShoulders,
      shoulderWidth,
      shoulderLeft,
      shoulderRight,
      shoulderMid,
      torsoAngleDeg: Math.round(pose.angleDeg * 10) / 10,
      faceBbox: {
        x: Math.round(faceComp.minX * sx),
        y: Math.round(faceComp.minY * sy),
        w: Math.max(1, Math.round(fW * sx)),
        h: Math.max(1, Math.round(fH * sy)),
      },
    };
  }

  /**
   * Computes LayerTransform { scale, rotation, x, y } so imagem2 matches imagem1's
   * head & shoulder dimensions and center/tilt according to the chosen metric.
   *
   * @param {ReturnType<typeof measureHeadAndShoulders>} m1
   * @param {ReturnType<typeof measureHeadAndShoulders>} m2
   * @param {number} img2W
   * @param {number} img2H
   * @param {number} docW
   * @param {number} docH
   * @param {{
   *   metric?: 'head' | 'balanced' | 'shoulders',
   *   alignPosition?: boolean,
   *   alignRotation?: boolean,
   *   scaleBiasPct?: number
   * }} [opts]
   */
  function computeProportionMatchTransform(m1, m2, img2W, img2H, docW, docH, opts = {}) {
    const metric = opts.metric || 'balanced';
    const alignPosition = opts.alignPosition !== false;
    const alignRotation = opts.alignRotation !== false;
    const scaleBiasPct = Math.max(-25, Math.min(25, Number(opts.scaleBiasPct ?? 0)));

    const headRatio = m1.headSize / Math.max(1, m2.headSize);
    const bothShoulders = Boolean(m1.hasShoulders && m2.hasShoulders && m2.shoulderWidth > 1);
    const shoulderRatio = bothShoulders ? m1.shoulderWidth / m2.shoulderWidth : headRatio;

    let baseRatio = headRatio;
    let usedMetric = metric;
    let fellBackToHead = false;

    if (metric === 'shoulders') {
      if (bothShoulders) {
        baseRatio = shoulderRatio;
      } else {
        baseRatio = headRatio;
        usedMetric = 'head';
        fellBackToHead = true;
      }
    } else if (metric === 'balanced') {
      if (bothShoulders) {
        baseRatio = Math.pow(headRatio, 0.65) * Math.pow(shoulderRatio, 0.35);
      } else {
        baseRatio = headRatio;
        usedMetric = 'head';
        fellBackToHead = true;
      }
    }

    const biasedEffScale = baseRatio * (1 + scaleBiasPct / 100);
    const fitScale = Math.min(docW / Math.max(1, img2W), docH / Math.max(1, img2H));
    const scale = Math.max(0.2, Math.min(3.0, Math.round((biasedEffScale / Math.max(1e-5, fitScale)) * 1000) / 1000));

    let rotation = alignRotation ? m1.torsoAngleDeg - m2.torsoAngleDeg : 0;
    rotation = Math.max(-45, Math.min(45, Math.round(rotation * 10) / 10));

    let tx = 0;
    let ty = 0;
    if (alignPosition) {
      const actualEffScale = fitScale * scale;
      const rotRad = (rotation * Math.PI) / 180;
      const cosR = Math.cos(rotRad);
      const sinR = Math.sin(rotRad);
      const dx2 = (m2.headCenter.x - img2W * 0.5) * actualEffScale;
      const dy2 = (m2.headCenter.y - img2H * 0.5) * actualEffScale;
      const rotDx = dx2 * cosR - dy2 * sinR;
      const rotDy = dx2 * sinR + dy2 * cosR;
      const worldCenterX = m1.headCenter.x - rotDx;
      const worldCenterY = m1.headCenter.y - rotDy;
      tx = Math.round((worldCenterX - docW * 0.5) * 10) / 10;
      ty = Math.round((worldCenterY - docH * 0.5) * 10) / 10;
    }

    return {
      scale,
      rotation,
      x: tx,
      y: ty,
      headRatio: Math.round(headRatio * 1000) / 1000,
      shoulderRatio: Math.round(shoulderRatio * 1000) / 1000,
      bothShoulders,
      usedMetric,
      fellBackToHead,
    };
  }

  /**
   * Renders visual head bbox, center crosshair, shoulder bar and torso axis on a compact canvas.
   * @param {HTMLCanvasElement} canvas
   * @param {HTMLCanvasElement | HTMLImageElement} imgSource
   * @param {ReturnType<typeof measureHeadAndShoulders> | null} metrics
   */
  function renderProportionOverlay(canvas, imgSource, metrics) {
    if (!canvas || !imgSource) return;
    const srcW = /** @type {HTMLImageElement} */ (imgSource).naturalWidth || imgSource.width || 1;
    const srcH = /** @type {HTMLImageElement} */ (imgSource).naturalHeight || imgSource.height || 1;
    const maxEdge = 320;
    const sc = Math.min(1, maxEdge / Math.max(srcW, srcH));
    const cw = Math.max(16, Math.round(srcW * sc));
    const ch = Math.max(16, Math.round(srcH * sc));
    canvas.width = cw;
    canvas.height = ch;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(imgSource, 0, 0, cw, ch);
    if (!metrics || !metrics.hasFace) return;

    const sx = cw / srcW;
    const sy = ch / srcH;

    ctx.save();
    if (metrics.faceBbox) {
      const b = metrics.faceBbox;
      ctx.strokeStyle = '#22d3ee';
      ctx.lineWidth = 2;
      ctx.strokeRect(b.x * sx, b.y * sy, b.w * sx, b.h * sy);
    }

    const hcx = metrics.headCenter.x * sx;
    const hcy = metrics.headCenter.y * sy;
    ctx.strokeStyle = '#22d3ee';
    ctx.lineWidth = 1.8;
    ctx.beginPath();
    ctx.moveTo(hcx - 7, hcy);
    ctx.lineTo(hcx + 7, hcy);
    ctx.moveTo(hcx, hcy - 7);
    ctx.lineTo(hcx, hcy + 7);
    ctx.stroke();

    // Spine / torso inclination vector
    const ang = ((metrics.torsoAngleDeg || 0) * Math.PI) / 180;
    const spineLen = Math.max(24, (metrics.headHeight || 40) * sy * 1.15);
    ctx.setLineDash([4, 3]);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.78)';
    ctx.beginPath();
    ctx.moveTo(hcx, hcy);
    ctx.lineTo(hcx - Math.sin(ang) * spineLen, hcy + Math.cos(ang) * spineLen);
    ctx.stroke();
    ctx.setLineDash([]);

    if (metrics.hasShoulders && metrics.shoulderLeft && metrics.shoulderRight) {
      const lx = metrics.shoulderLeft.x * sx;
      const ly = metrics.shoulderLeft.y * sy;
      const rx = metrics.shoulderRight.x * sx;
      const ry = metrics.shoulderRight.y * sy;
      ctx.strokeStyle = '#f59e0b';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(lx, ly);
      ctx.lineTo(rx, ry);
      ctx.stroke();

      ctx.fillStyle = '#f59e0b';
      for (const [px, py] of [[lx, ly], [rx, ry]]) {
        ctx.beginPath();
        ctx.arc(px, py, 3.5, 0, Math.PI * 2);
        ctx.fill();
      }
    }
    ctx.restore();
  }

  /**
   * Renders an instant visual overlay onto previewCanvas showing selected face/head region
   * in bright cyan contour & subtle highlight while dimming unselected body/background pixels.
   *
   * @param {HTMLCanvasElement} previewCanvas
   * @param {HTMLCanvasElement} bgCanvas
   * @param {Uint8Array} mask
   * @param {number} W
   * @param {number} H
   * @param {Array} [faces]
   * @param {number} [selectedFaceIndex]
   */
  function renderPreviewOverlay(previewCanvas, bgCanvas, mask, W, H, faces = [], selectedFaceIndex = 0) {
    if (!previewCanvas || !bgCanvas || !mask || W < 1 || H < 1) return;
    if (previewCanvas.width !== W || previewCanvas.height !== H) {
      previewCanvas.width = W;
      previewCanvas.height = H;
    }
    const ctx = previewCanvas.getContext('2d');
    if (!ctx) return;

    ctx.drawImage(bgCanvas, 0, 0, W, H);
    const imgData = ctx.getImageData(0, 0, W, H);
    const data = imgData.data;

    for (let y = 0; y < H; y++) {
      const row = y * W;
      for (let x = 0; x < W; x++) {
        const idx = row + x;
        const p = idx * 4;
        if (mask[idx] === 1) {
          const isEdge =
            x === 0 ||
            x === W - 1 ||
            y === 0 ||
            y === H - 1 ||
            mask[idx - 1] === 0 ||
            mask[idx + 1] === 0 ||
            mask[idx - W] === 0 ||
            mask[idx + W] === 0 ||
            (x > 1 && mask[idx - 2] === 0) ||
            (x + 2 < W && mask[idx + 2] === 0) ||
            (y > 1 && mask[idx - W * 2] === 0) ||
            (y + 2 < H && mask[idx + W * 2] === 0);

          if (isEdge) {
            // Crisp cyan contour outline
            data[p] = 34;
            data[p + 1] = 211;
            data[p + 2] = 238;
            data[p + 3] = 255;
          } else {
            // Subtle cyan selection tint
            data[p] = Math.round(data[p] * 0.8 + 34 * 0.2);
            data[p + 1] = Math.round(data[p + 1] * 0.8 + 211 * 0.2);
            data[p + 2] = Math.round(data[p + 2] * 0.8 + 238 * 0.2);
          }
        } else {
          // Dim body / background region outside selection
          data[p] = Math.round(data[p] * 0.42);
          data[p + 1] = Math.round(data[p + 1] * 0.42);
          data[p + 2] = Math.round(data[p + 2] * 0.46);
        }
      }
    }

    ctx.putImageData(imgData, 0, 0);

    // Optional multi-face selection badges
    if (Array.isArray(faces) && faces.length > 1) {
      ctx.save();
      for (let k = 0; k < faces.length; k++) {
        const f = faces[k];
        const active = f.index === selectedFaceIndex;
        ctx.beginPath();
        ctx.arc(f.cx, f.cy, active ? 13 : 11, 0, Math.PI * 2);
        ctx.fillStyle = active ? 'rgba(34, 211, 238, 0.92)' : 'rgba(15, 23, 42, 0.85)';
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = active ? '#ffffff' : '#f59e0b';
        ctx.stroke();

        ctx.fillStyle = active ? '#042f2e' : '#fbbf24';
        ctx.font = 'bold 11px system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText(String(f.index + 1), f.cx, f.cy + 0.5);
      }
      ctx.restore();
    }
  }

  /** Extracts landmarks with bounded model/input reuse; pose indicators remain heuristic. */
  async function detectFaceLandmarks3D(source, onProgress) {
    if (_customLandmarkRunner) return _customLandmarkRunner(source, onProgress);
    return runDetector('landmark', source, onProgress, (landmarker, canvas, srcW, srcH) => {
      if (onProgress) onProgress('Extraindo pontos faciais e indicadores de pose...');
        const res = landmarker.detect(canvas);
        const lmList = res && res.faceLandmarks && res.faceLandmarks[0];
        if (!lmList || lmList.length < 264) {
          return { hasFace: false, width: srcW, height: srcH };
        }

        const toPx = (idx) => ({
          x: lmList[idx].x * srcW,
          y: lmList[idx].y * srcH,
        });
        const midPx = (a, b) => {
          const pA = toPx(a);
          const pB = toPx(b);
          return { x: (pA.x + pB.x) * 0.5, y: (pA.y + pB.y) * 0.5 };
        };

        // Right/Left iris centers (468 / 473) when refined, else eye corner midpoints
        const eyeA = lmList.length >= 474 ? toPx(468) : midPx(33, 133);
        const eyeB = lmList.length >= 474 ? toPx(473) : midPx(362, 263);
        const leftEye = eyeA.x <= eyeB.x ? eyeA : eyeB;
        const rightEye = eyeA.x <= eyeB.x ? eyeB : eyeA;
        const noseTip = toPx(1);
        const mouthCenter = midPx(13, 14);

        const ovalIdx = [10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288, 397, 365, 379, 378, 400, 377, 152, 148, 176, 149, 150, 136, 172, 58, 132, 93, 234, 127, 162, 21, 54, 103, 67, 109];
        const ovalPts = ovalIdx.filter((i) => i < lmList.length).map(toPx);

        // Extract 3D Yaw / Pitch / Roll from transformation matrix or geometric anchors
        const eyeDx = rightEye.x - leftEye.x;
        const eyeDy = rightEye.y - leftEye.y;
        const ipd = Math.max(1, Math.hypot(eyeDx, eyeDy));
        let roll = (Math.atan2(eyeDy, eyeDx) * 180) / Math.PI;
        const eyeMidX = (leftEye.x + rightEye.x) * 0.5;
        const eyeMidY = (leftEye.y + rightEye.y) * 0.5;
        let yaw = ((noseTip.x - eyeMidX) / (ipd * 0.5)) * 38;
        let pitch = (((noseTip.y - eyeMidY) / ipd) - 0.52) * 45;

        const matObj = res.facialTransformationMatrixes && res.facialTransformationMatrixes[0];
        if (matObj && matObj.data && matObj.data.length >= 12) {
          const m = matObj.data;
          const mYaw = (Math.atan2(m[8], m[10]) * 180) / Math.PI;
          const mPitch = (Math.atan2(-m[9], Math.max(1e-4, Math.hypot(m[0], m[1]))) * 180) / Math.PI;
          const mRoll = (Math.atan2(-m[4], m[0]) * 180) / Math.PI;
          if (Number.isFinite(mYaw) && Math.abs(mYaw) <= 75) yaw = mYaw;
          if (Number.isFinite(mPitch) && Math.abs(mPitch) <= 60) pitch = mPitch;
          if (Number.isFinite(mRoll) && Math.abs(mRoll) <= 60) roll = mRoll;
        }

        return {
          hasFace: true,
          leftEye,
          rightEye,
          noseTip,
          mouthCenter,
          ovalPts,
          pose: {
            yaw: Math.round(yaw * 10) / 10,
            pitch: Math.round(pitch * 10) / 10,
            roll: Math.round(roll * 10) / 10,
          },
          width: srcW,
          height: srcH,
        };
    });
  }

  /**
   * Computes exact closed-form 2D similarity Procrustes alignment + 3D pose compatibility check
   * across [leftEye, rightEye, noseTip, mouthCenter], supporting horizontal Flip X of img2.
   *
   * @param {any} lm1
   * @param {any} lm2
   * @param {number} img2W
   * @param {number} img2H
   * @param {number} docW
   * @param {number} docH
   * @param {{ flipX?: boolean }} [opts]
   */
  function computeLandmark3DAlignTransform(lm1, lm2, img2W, img2H, docW, docH, opts = {}) {
    const flipX = Boolean(opts.flipX);

    const pts1 = [lm1.leftEye, lm1.rightEye, lm1.noseTip, lm1.mouthCenter];
    const pts2Raw = flipX
      ? [
          { x: img2W - lm2.rightEye.x, y: lm2.rightEye.y },
          { x: img2W - lm2.leftEye.x, y: lm2.leftEye.y },
          { x: img2W - lm2.noseTip.x, y: lm2.noseTip.y },
          { x: img2W - lm2.mouthCenter.x, y: lm2.mouthCenter.y },
        ]
      : [lm2.leftEye, lm2.rightEye, lm2.noseTip, lm2.mouthCenter];

    let c1x = 0, c1y = 0, c2x = 0, c2y = 0;
    for (let i = 0; i < 4; i++) {
      c1x += pts1[i].x;
      c1y += pts1[i].y;
      c2x += pts2Raw[i].x;
      c2y += pts2Raw[i].y;
    }
    c1x *= 0.25;
    c1y *= 0.25;
    c2x *= 0.25;
    c2y *= 0.25;

    let denom = 0, A = 0, B = 0;
    for (let i = 0; i < 4; i++) {
      const dx1 = pts1[i].x - c1x;
      const dy1 = pts1[i].y - c1y;
      const dx2 = pts2Raw[i].x - c2x;
      const dy2 = pts2Raw[i].y - c2y;
      denom += dx2 * dx2 + dy2 * dy2;
      A += dx2 * dx1 + dy2 * dy1;
      B += dx2 * dy1 - dy2 * dx1;
    }

    const effScale = denom > 1e-4 ? Math.hypot(A, B) / denom : 1;
    let rotRad = denom > 1e-4 ? Math.atan2(B, A) : 0;
    let rotation = (rotRad * 180) / Math.PI;
    if (rotation > 180) rotation -= 360;
    if (rotation < -180) rotation += 360;
    rotation = Math.max(-180, Math.min(180, Math.round(rotation * 10) / 10));

    const fitScale = Math.min(docW / Math.max(1, img2W), docH / Math.max(1, img2H));
    const scale = Math.max(0.2, Math.min(3.0, Math.round((effScale / Math.max(1e-5, fitScale)) * 1000) / 1000));
    const actualEffScale = fitScale * scale;
    const actualRotRad = (rotation * Math.PI) / 180;
    const cosR = Math.cos(actualRotRad);
    const sinR = Math.sin(actualRotRad);

    const offX = (c2x - img2W * 0.5) * actualEffScale;
    const offY = (c2y - img2H * 0.5) * actualEffScale;
    const worldCx = c1x - (offX * cosR - offY * sinR);
    const worldCy = c1y - (offX * sinR + offY * cosR);
    const tx = Math.round((worldCx - docW * 0.5) * 10) / 10;
    const ty = Math.round((worldCy - docH * 0.5) * 10) / 10;

    let fitErrorSq = 0;
    for (let i = 0; i < pts2Raw.length; i++) {
      const dx = (pts2Raw[i].x - img2W * 0.5) * actualEffScale;
      const dy = (pts2Raw[i].y - img2H * 0.5) * actualEffScale;
      const x = docW * 0.5 + tx + dx * cosR - dy * sinR;
      const y = docH * 0.5 + ty + dx * sinR + dy * cosR;
      fitErrorSq += (x - pts1[i].x) ** 2 + (y - pts1[i].y) ** 2;
    }
    const fitErrorPx = Math.sqrt(fitErrorSq / pts2Raw.length);
    const referenceIPD = Math.max(1, Math.hypot(lm1.rightEye.x - lm1.leftEye.x, lm1.rightEye.y - lm1.leftEye.y));
    // Geometric agreement is not a calibrated model probability.
    const fitConfidence = Math.max(0, Math.min(1, 1 - fitErrorPx / (referenceIPD * 0.25)));

    // 3D Yaw / Pitch compatibility & Flip X suggestion
    const p1 = lm1.pose || { yaw: 0, pitch: 0, roll: 0 };
    const p2 = lm2.pose || { yaw: 0, pitch: 0, roll: 0 };
    const rawDeltaYaw = Math.abs(p1.yaw - p2.yaw);
    const flippedDeltaYaw = Math.abs(p1.yaw - (-p2.yaw));
    const curYaw2 = flipX ? -p2.yaw : p2.yaw;
    const deltaYaw = Math.round(Math.abs(p1.yaw - curYaw2) * 10) / 10;
    const deltaPitch = Math.round(Math.abs(p1.pitch - p2.pitch) * 10) / 10;
    const deltaRoll = Math.round(Math.abs(p1.roll - (flipX ? -p2.roll : p2.roll)) * 10) / 10;

    const suggestFlipX = !flipX && rawDeltaYaw - flippedDeltaYaw >= 12;

    /** @type {'good' | 'warn' | 'poor'} */
    let compatibility = 'good';
    let compatMessage = `Pose 3D compatível (ΔYaw ${deltaYaw}° • ΔPitch ${deltaPitch}°)`;
    if (deltaYaw >= 28 || deltaPitch >= 22) {
      compatibility = 'poor';
      compatMessage = `⚠ Ângulo 3D bem diferente (ΔYaw ${deltaYaw}° • ΔPitch ${deltaPitch}°)`;
    } else if (deltaYaw >= 14 || deltaPitch >= 12) {
      compatibility = 'warn';
      compatMessage = `Pose moderada (ΔYaw ${deltaYaw}° • ΔPitch ${deltaPitch}°)`;
    }

    return {
      scale,
      rotation,
      x: tx,
      y: ty,
      flipX,
      deltaYaw,
      deltaPitch,
      deltaRoll,
      suggestFlipX,
      compatibility,
      compatMessage,
      fitErrorPx: Math.round(fitErrorPx * 10) / 10,
      fitConfidence: Math.round(fitConfidence * 100) / 100,
    };
  }

  /**
   * Renders 3D landmarks preview (eyes, nose, mouth, jaw contour & flipX mirror) into a compact canvas.
   * @param {HTMLCanvasElement} canvas
   * @param {HTMLCanvasElement | HTMLImageElement} imgSource
   * @param {any} lm
   * @param {boolean} [flipX=false]
   */
  function renderLandmarks3DOverlay(canvas, imgSource, lm, flipX = false) {
    if (!canvas || !imgSource) return;
    const srcW = /** @type {HTMLImageElement} */ (imgSource).naturalWidth || imgSource.width || 1;
    const srcH = /** @type {HTMLImageElement} */ (imgSource).naturalHeight || imgSource.height || 1;
    const maxEdge = 320;
    const sc = Math.min(1, maxEdge / Math.max(srcW, srcH));
    const cw = Math.max(16, Math.round(srcW * sc));
    const ch = Math.max(16, Math.round(srcH * sc));
    canvas.width = cw;
    canvas.height = ch;

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.save();
    if (flipX) {
      ctx.translate(cw, 0);
      ctx.scale(-1, 1);
    }
    ctx.drawImage(imgSource, 0, 0, cw, ch);
    ctx.restore();

    if (!lm || !lm.hasFace) return;
    const sx = cw / srcW;
    const sy = ch / srcH;
    const pt = (p) => ({
      x: (flipX ? srcW - p.x : p.x) * sx,
      y: p.y * sy,
    });

    ctx.save();
    if (Array.isArray(lm.ovalPts) && lm.ovalPts.length >= 3) {
      ctx.beginPath();
      const first = pt(lm.ovalPts[0]);
      ctx.moveTo(first.x, first.y);
      for (let i = 1; i < lm.ovalPts.length; i++) {
        const p = pt(lm.ovalPts[i]);
        ctx.lineTo(p.x, p.y);
      }
      ctx.closePath();
      ctx.strokeStyle = 'rgba(34, 211, 238, 0.55)';
      ctx.lineWidth = 1.5;
      ctx.stroke();
    }

    const anchors = [
      { p: pt(lm.leftEye), color: '#22d3ee' },
      { p: pt(lm.rightEye), color: '#22d3ee' },
      { p: pt(lm.noseTip), color: '#f59e0b' },
      { p: pt(lm.mouthCenter), color: '#f472b6' },
    ];
    for (const a of anchors) {
      ctx.fillStyle = a.color;
      ctx.beginPath();
      ctx.arc(a.p.x, a.p.y, 4, 0, Math.PI * 2);
      ctx.fill();
      ctx.strokeStyle = '#0f172a';
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }
    ctx.restore();
  }

  global.SplitMergeFaceSeg = {
    releaseResources,
    getDiagnostics: () => ({ ...detectorStats, activeModel: workerModelKind || activeModel?.kind || null, cachedResults: resultCache.length, cachedInputBytes: resultCache.reduce((sum, entry) => sum + entry.pixels.byteLength, 0) }),
    VISION_SOURCES,
    MODEL_URL,
    LANDMARK_MODEL_URL,
    segmentImageCategories,
    extractAllFaceComponents,
    estimateTorsoPose,
    buildHeadRegionMaskFromCategories,
    measureHeadAndShoulders,
    computeProportionMatchTransform,
    renderProportionOverlay,
    renderPreviewOverlay,
    detectFaceLandmarks3D,
    computeLandmark3DAlignTransform,
    renderLandmarks3DOverlay,
    _setCustomRunner,
    _setCustomLandmarkRunner,
  };
})(window);
