// @ts-check
/// <reference path="./types.js" />

(function (global) {
  'use strict';

  const Geo = global.SplitMergeGeometry;

  /**
   * MediaPipe Tasks Vision sources (pinned first, latest fallback) + Selfie Multiclass 256x256 model.
   * Loaded lazily ONLY when the user triggers AI face/head detection in Step 1 so startup & Steps 2-6
   * use zero extra RAM or network traffic.
   */
  const VISION_SOURCES = [
    {
      esm: 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.18/vision_bundle.mjs',
      wasm: 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.18/wasm',
    },
    {
      esm: 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@latest/vision_bundle.mjs',
      wasm: 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@latest/wasm',
    },
  ];

  const MODEL_URL =
    'https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_multiclass_256x256/float32/latest/selfie_multiclass_256x256.tflite';

  const DEFAULT_LABELS = ['background', 'hair', 'body-skin', 'face-skin', 'clothes', 'others'];

  /** @type {{ ImageSegmenter: any, fileset: any } | null} */
  let _cachedVision = null;

  /** @type {((canvas: HTMLCanvasElement, onProgress?: (msg: string) => void) => Promise<any>) | null} */
  let _customRunner = null;

  /**
   * Registers a custom test/mock category runner (used exclusively by automated browser tests).
   * Pass null to restore real MediaPipe execution.
   * @param {((canvas: HTMLCanvasElement, onProgress?: (msg: string) => void) => Promise<any>) | null} fn
   */
  function _setCustomRunner(fn) {
    _customRunner = typeof fn === 'function' ? fn : null;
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
              ? 'Carregando motor MediaPipe (~16 MB na 1ª vez)...'
              : 'Tentando servidor alternativo MediaPipe...'
          );
        }
        const mod = await import(src.esm);
        const FilesetResolver = mod.FilesetResolver || (mod.default && mod.default.FilesetResolver);
        const ImageSegmenter = mod.ImageSegmenter || (mod.default && mod.default.ImageSegmenter);
        if (!FilesetResolver || !ImageSegmenter) {
          throw new Error('Pacote MediaPipe Tasks Vision inválido.');
        }
        const fileset = await FilesetResolver.forVisionTasks(src.wasm);
        _cachedVision = { ImageSegmenter, fileset };
        return _cachedVision;
      } catch (err) {
        lastErr = err;
      }
    }

    throw lastErr || new Error('Falha ao carregar MediaPipe Tasks Vision.');
  }

  /**
   * Runs MediaPipe Selfie Multiclass segmentation on a compact copy of sourceCanvas,
   * extracts a plain Uint8Array category map (0..5), and IMMEDIATELY closes the TFLite segmenter
   * & WASM mask handles so iPhone Safari / WebKit reclaims all GPU/WASM memory at once.
   *
   * @param {HTMLCanvasElement} sourceCanvas
   * @param {(msg: string) => void} [onProgress]
   * @returns {Promise<{ categories: Uint8Array, width: number, height: number, labels: string[] }>}
   */
  async function segmentImageCategories(sourceCanvas, onProgress) {
    if (!sourceCanvas || sourceCanvas.width < 2 || sourceCanvas.height < 2) {
      throw new Error('Imagem inválida para detecção.');
    }

    if (_customRunner) {
      return await _customRunner(sourceCanvas, onProgress);
    }

    const { ImageSegmenter, fileset } = await loadVisionBackend(onProgress);

    if (onProgress) {
      onProgress('Inicializando modelo Selfie Multiclass...');
    }

    let segmenter = null;
    try {
      try {
        segmenter = await ImageSegmenter.createFromOptions(fileset, {
          baseOptions: {
            modelAssetPath: MODEL_URL,
            delegate: 'GPU',
          },
          runningMode: 'IMAGE',
          outputCategoryMask: true,
          outputConfidenceMasks: false,
        });
      } catch (_) {
        // Fallback cleanly to CPU delegate (needed on some iOS WebGL/headless contexts)
        segmenter = await ImageSegmenter.createFromOptions(fileset, {
          baseOptions: {
            modelAssetPath: MODEL_URL,
            delegate: 'CPU',
          },
          runningMode: 'IMAGE',
          outputCategoryMask: true,
          outputConfidenceMasks: false,
        });
      }

      // Cap input image to 512px max edge: Selfie Multiclass natively runs at 256x256,
      // so 512px preserves crisp aspect ratio while using minimal WebGL/RAM memory.
      const srcW = sourceCanvas.width;
      const srcH = sourceCanvas.height;
      const maxEdge = 512;
      const scale = Math.min(1, maxEdge / Math.max(srcW, srcH));
      const runW = Math.max(16, Math.round(srcW * scale));
      const runH = Math.max(16, Math.round(srcH * scale));

      const tmpCanvas = document.createElement('canvas');
      tmpCanvas.width = runW;
      tmpCanvas.height = runH;
      const tCtx = tmpCanvas.getContext('2d');
      if (tCtx) {
        tCtx.imageSmoothingEnabled = true;
        tCtx.imageSmoothingQuality = 'high';
        tCtx.drawImage(sourceCanvas, 0, 0, runW, runH);
      }

      if (onProgress) {
        onProgress('Detectando rosto, cabelo e ombros...');
      }

      let result = null;
      try {
        result = segmenter.segment(tmpCanvas);
        const catMask = result && result.categoryMask;
        if (!catMask) {
          throw new Error('O modelo não retornou máscara de categorias.');
        }

        const rawArr = catMask.getAsUint8Array();
        const categories = new Uint8Array(rawArr);
        const width = catMask.width || runW;
        const height = catMask.height || runH;
        const labels =
          typeof segmenter.getLabels === 'function'
            ? segmenter.getLabels() || DEFAULT_LABELS
            : DEFAULT_LABELS;

        return { categories, width, height, labels };
      } finally {
        try {
          if (result && result.categoryMask && typeof result.categoryMask.close === 'function') {
            result.categoryMask.close();
          }
          if (result && typeof result.close === 'function') {
            result.close();
          }
        } catch (_) {}
        tmpCanvas.width = 1;
        tmpCanvas.height = 1;
      }
    } finally {
      try {
        if (segmenter && typeof segmenter.close === 'function') {
          segmenter.close();
        }
      } catch (_) {}
    }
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
   * Builds a clean target-resolution binary mask (`1` = Face/Head region, `0` = Corpo/Background)
   * from a Selfie Multiclass category map according to user mode & margin ("folga").
   *
   * @param {{ categories: Uint8Array, width: number, height: number, labels?: string[] }} catData
   * @param {number} targetW
   * @param {number} targetH
   * @param {{
   *   mode?: 'face' | 'face-hair' | 'head-shoulders',
   *   marginPx?: number,
   *   smoothPx?: number,
   *   shoulderDepth?: number,
   *   includeCollar?: boolean
   * }} [opts]
   * @returns {{
   *   mask: Uint8Array,
   *   facePixels: number,
   *   bodyPixels: number,
   *   hasFace: boolean,
   *   faceBbox: RectBox | null
   * }}
   */
  function buildHeadRegionMaskFromCategories(catData, targetW, targetH, opts = {}) {
    const mode = opts.mode || 'face-hair';
    const marginPx = Math.max(0, Math.min(80, Number(opts.marginPx ?? 10)));
    const smoothPx = Math.max(0, Math.min(12, Number(opts.smoothPx ?? 3)));
    const shoulderDepth = Math.max(0.25, Math.min(1.4, Number(opts.shoulderDepth ?? 0.7)));
    const includeCollar = opts.includeCollar !== false;

    const totalTarget = targetW * targetH;
    if (!catData || !catData.categories || catData.width < 2 || catData.height < 2) {
      return {
        mask: new Uint8Array(totalTarget),
        facePixels: 0,
        bodyPixels: totalTarget,
        hasFace: false,
        faceBbox: null,
      };
    }

    const { categories, width: cw, height: ch, labels } = catData;
    const ids = resolveClassIds(labels);

    // 1. Locate primary face component (`face-skin`, with upper `body-skin` fallback for stylized portraits)
    let faceComp = extractLargestComponent(categories, cw, ch, (v) => v === ids.FACE_SKIN);
    if (faceComp.count < Math.max(10, Math.floor(cw * ch * 0.0008))) {
      const upperFallback = extractLargestComponent(
        categories,
        cw,
        ch,
        (v, _x, y) => v === ids.BODY_SKIN && y < ch * 0.65
      );
      if (upperFallback.count > faceComp.count) {
        faceComp = upperFallback;
      }
    }

    if (faceComp.count < 8) {
      return {
        mask: new Uint8Array(totalTarget),
        facePixels: 0,
        bodyPixels: totalTarget,
        hasFace: false,
        faceBbox: null,
      };
    }

    const fW = Math.max(4, faceComp.maxX - faceComp.minX + 1);
    const fH = Math.max(4, faceComp.maxY - faceComp.minY + 1);
    const fCx = (faceComp.minX + faceComp.maxX) * 0.5;
    const padBridge = Math.max(2, Math.round(Math.min(fW, fH) * 0.1));
    const expandedFaceSeed = dilateLowResBox(faceComp.mask, cw, ch, padBridge);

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
      const cutY = Math.min(ch - 1, Math.round(faceComp.maxY + fH * 0.55));
      const halfSpanX = fW * 2.1;

      for (let y = 0; y <= cutY; y++) {
        const row = y * cw;
        for (let x = 0; x < cw; x++) {
          if (Math.abs(x - fCx) > halfSpanX) continue;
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
      // 'head-shoulders'
      const cand = new Uint8Array(cw * ch);
      const cutY = Math.min(ch - 1, Math.round(faceComp.maxY + fH * shoulderDepth));
      const halfSpanX = fW * (1.25 + shoulderDepth * 0.85);
      const collarMinY = faceComp.maxY - fH * 0.12;
      const shoulderSeed = dilateLowResBox(
        faceComp.mask,
        cw,
        ch,
        Math.max(3, Math.round(Math.min(fW, fH) * 0.16))
      );

      for (let y = 0; y <= cutY; y++) {
        const row = y * cw;
        for (let x = 0; x < cw; x++) {
          if (Math.abs(x - fCx) > halfSpanX) continue;
          const i = row + x;
          const c = categories[i];
          if (
            c === ids.FACE_SKIN ||
            c === ids.HAIR ||
            c === ids.BODY_SKIN ||
            c === ids.OTHERS ||
            faceComp.mask[i] === 1 ||
            (includeCollar && c === ids.CLOTHES && y >= collarMinY)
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

    let facePixels = 0;
    for (let i = 0; i < totalTarget; i++) {
      if (fullMask[i] === 1) facePixels++;
    }

    const sxScale = targetW / cw;
    const syScale = targetH / ch;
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
    };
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
   */
  function renderPreviewOverlay(previewCanvas, bgCanvas, mask, W, H) {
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
  }

  global.SplitMergeFaceSeg = {
    VISION_SOURCES,
    MODEL_URL,
    segmentImageCategories,
    buildHeadRegionMaskFromCategories,
    renderPreviewOverlay,
    _setCustomRunner,
  };
})(window);
