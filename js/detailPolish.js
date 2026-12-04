// @ts-check
/// <reference path="./types.js" />

(function (global) {
  'use strict';

  const Ops = global.SplitMergeImageOps;
  const Geo = global.SplitMergeGeometry;

  /**
   * Computes Rec.709 perceptual luma in [0..255].
   * @param {number} r
   * @param {number} g
   * @param {number} b
   */
  function rgbLuma(r, g, b) {
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }

  /**
   * Smooth Hermite step [0..1].
   * @param {number} edge0
   * @param {number} edge1
   * @param {number} x
   */
  function smoothstep(edge0, edge1, x) {
    const t = Math.max(0, Math.min(1, (x - edge0) / Math.max(1e-5, edge1 - edge0)));
    return t * t * (3 - 2 * t);
  }

  /**
   * Deterministic fast spatial pseudo-random value in [-1, 1] with zero temporal flicker
   * when dragging sliders interactively.
   * @param {number} x
   * @param {number} y
   * @param {number} seed
   */
  function hashNoise(x, y, seed = 1337) {
    let n = (Math.imul(x, 374761393) + Math.imul(y, 668265263) + Math.imul(seed, 1442695041)) | 0;
    n = (n ^ (n >>> 13)) | 0;
    n = Math.imul(n, 1274126177) | 0;
    n = (n ^ (n >>> 16)) >>> 0;
    return (n / 2147483647.5) - 1.0;
  }

  /**
   * Analyzes ISO grain/noise, lens edge sharpness, 2D planar light direction,
   * and ambient chromatic cast comparing interior face vs surrounding imagem1 body/environment.
   *
   * @param {HTMLCanvasElement} finalCanvas
   * @param {HTMLCanvasElement} origImg1Canvas
   * @param {Uint8Array} mergeFaceMask
   * @param {Float32Array | null} [edtToOutsideSq]
   */
  function analyzeDetailMetrics(finalCanvas, origImg1Canvas, mergeFaceMask, edtToOutsideSq = null) {
    const W = finalCanvas.width;
    const H = finalCanvas.height;
    const ctxF = finalCanvas.getContext('2d', { willReadFrequently: true });
    const ctx1 = origImg1Canvas.getContext('2d', { willReadFrequently: true });
    if (!ctxF || !ctx1) {
      return {
        valid: false,
        bodyNoiseSigma: 0,
        faceNoiseSigma: 0,
        recommendedGrain: 0,
        bodySharpness: 0,
        faceSharpness: 0,
        recommendedSharpness: 0,
        bodyGrad: { gx: 0, gy: 0, meanL: 128 },
        faceGrad: { gx: 0, gy: 0, meanL: 128 },
        lightDirLabel: 'Frontal',
        bodyCast: { cr: 0, cb: 0 },
        faceCast: { cr: 0, cb: 0 },
        faceCx: W * 0.5,
        faceCy: H * 0.5,
      };
    }

    const box = Geo && Geo.computeMaskBoundingBox
      ? Geo.computeMaskBoundingBox(mergeFaceMask, W, H, 90)
      : { x: 0, y: 0, w: W, h: H };
    const rx0 = box ? box.x : 0;
    const ry0 = box ? box.y : 0;
    const rw = box ? box.w : W;
    const rh = box ? box.h : H;

    const dFinal = ctxF.getImageData(rx0, ry0, rw, rh).data;
    const dOrig = ctx1.getImageData(rx0, ry0, rw, rh).data;

    let fSumX = 0;
    let fSumY = 0;
    let fCnt = 0;
    for (let ly = 2; ly < rh - 2; ly += 2) {
      const gy = ry0 + ly;
      const mRow = gy * W;
      for (let lx = 2; lx < rw - 2; lx += 2) {
        if (mergeFaceMask[mRow + rx0 + lx] === 1) {
          fSumX += lx;
          fSumY += ly;
          fCnt++;
        }
      }
    }
    const localCx = fCnt > 0 ? fSumX / fCnt : rw * 0.5;
    const localCy = fCnt > 0 ? fSumY / fCnt : rh * 0.5;
    const faceSpan = Math.max(24, Math.min(rw, rh) * 0.45);

    const step = Math.max(1, Math.floor(Math.max(rw, rh) / 140));
    const faceNoises = [];
    const bodyNoises = [];
    const faceGrads = [];
    const bodyGrads = [];

    // Normal equations for 2D luminance plane L(dx, dy) = a*dx + b*dy + c
    let bSxx = 0, bSyy = 0, bSxy = 0, bSx = 0, bSy = 0, bSxl = 0, bSyl = 0, bSl = 0, bN = 0;
    let fSxx = 0, fSyy = 0, fSxy = 0, fSx = 0, fSy = 0, fSxl = 0, fSyl = 0, fSl = 0, fN = 0;

    let bCr = 0, bCb = 0, bCastN = 0;
    let fCr = 0, fCb = 0, fCastN = 0;

    for (let ly = 2; ly < rh - 2; ly += step) {
      const gy = ry0 + ly;
      const mRow = gy * W;
      for (let lx = 2; lx < rw - 2; lx += step) {
        const gx = rx0 + lx;
        const gIdx = mRow + gx;
        const isFace = mergeFaceMask[gIdx] === 1;
        if (isFace && edtToOutsideSq && edtToOutsideSq[gIdx] < 36) continue;

        const p = (ly * rw + lx) * 4;
        const src = isFace ? dFinal : dOrig;
        if (src[p + 3] < 200) continue;

        const r = src[p];
        const g = src[p + 1];
        const b = src[p + 2];
        const l0 = rgbLuma(r, g, b);

        const pL = p - 4;
        const pR = p + 4;
        const pU = p - rw * 4;
        const pD = p + rw * 4;
        const lL = rgbLuma(src[pL], src[pL + 1], src[pL + 2]);
        const lR = rgbLuma(src[pR], src[pR + 1], src[pR + 2]);
        const lU = rgbLuma(src[pU], src[pU + 1], src[pU + 2]);
        const lD = rgbLuma(src[pD], src[pD + 1], src[pD + 2]);

        const sob = Math.abs(lR - lL) + Math.abs(lD - lU);
        const lap = Math.abs(l0 - 0.25 * (lL + lR + lU + lD));

        const nx = (lx - localCx) / faceSpan;
        const ny = (ly - localCy) / faceSpan;
        const cr = r - g;
        const cb = b - g;

        if (isFace) {
          if (sob < 18) faceNoises.push(lap);
          else if (sob > 22) faceGrads.push(sob);
          fSxx += nx * nx;
          fSyy += ny * ny;
          fSxy += nx * ny;
          fSx += nx;
          fSy += ny;
          fSxl += nx * l0;
          fSyl += ny * l0;
          fSl += l0;
          fN++;
          fCr += cr;
          fCb += cb;
          fCastN++;
        } else {
          if (sob < 18) bodyNoises.push(lap);
          else if (sob > 22) bodyGrads.push(sob);
          bSxx += nx * nx;
          bSyy += ny * ny;
          bSxy += nx * ny;
          bSx += nx;
          bSy += ny;
          bSxl += nx * l0;
          bSyl += ny * l0;
          bSl += l0;
          bN++;
          bCr += cr;
          bCb += cb;
          bCastN++;
        }
      }
    }

    const median = (arr, fallback) => {
      if (!arr.length) return fallback;
      arr.sort((a, b) => a - b);
      return arr[Math.floor(arr.length * 0.5)];
    };

    // Scale Laplacian residual to Gaussian sigma equivalent (~1.35x)
    const bodyNoiseSigma = Math.round(median(bodyNoises, 0) * 1.35 * 100) / 100;
    const faceNoiseSigma = Math.round(median(faceNoises, 0) * 1.35 * 100) / 100;
    const noiseGap = Math.max(0, bodyNoiseSigma - faceNoiseSigma);
    const recommendedGrain = Math.round(Math.max(0, Math.min(90, noiseGap * 14)));

    const bodySharpness = Math.round(median(bodyGrads, 36) * 10) / 10;
    const faceSharpness = Math.round(median(faceGrads, 36) * 10) / 10;
    const sharpRatio = (bodySharpness - faceSharpness) / Math.max(18, faceSharpness);
    const recommendedSharpness = Math.round(Math.max(-75, Math.min(75, sharpRatio * 95)));

    const solvePlane = (sxx, syy, sxy, sx, sy, sxl, syl, sl, n) => {
      if (n < 24) return { gx: 0, gy: 0, meanL: 128 };
      const meanL = sl / n;
      const mx = sx / n;
      const my = sy / n;
      const cxx = sxx / n - mx * mx + 0.08;
      const cyy = syy / n - my * my + 0.08;
      const cxy = sxy / n - mx * my;
      const cxl = sxl / n - mx * meanL;
      const cyl = syl / n - my * meanL;
      const det = cxx * cyy - cxy * cxy;
      if (Math.abs(det) < 1e-6) return { gx: 0, gy: 0, meanL };
      const gx = Math.max(-45, Math.min(45, (cxl * cyy - cyl * cxy) / det));
      const gy = Math.max(-45, Math.min(45, (cyl * cxx - cxl * cxy) / det));
      return { gx: Math.round(gx * 100) / 100, gy: Math.round(gy * 100) / 100, meanL };
    };

    const bodyGrad = solvePlane(bSxx, bSyy, bSxy, bSx, bSy, bSxl, bSyl, bSl, bN);
    const faceGrad = solvePlane(fSxx, fSyy, fSxy, fSx, fSy, fSxl, fSyl, fSl, fN);

    let lightDirLabel = 'Frontal / Neutra';
    if (Math.abs(bodyGrad.gx) > 3.5 || Math.abs(bodyGrad.gy) > 3.5) {
      if (Math.abs(bodyGrad.gx) >= Math.abs(bodyGrad.gy)) {
        lightDirLabel = bodyGrad.gx > 0 ? 'Lateral Direita' : 'Lateral Esquerda';
      } else {
        lightDirLabel = bodyGrad.gy < 0 ? 'Superior (De Cima)' : 'Inferior (De Baixo)';
      }
    }

    const bodyCast = {
      cr: bCastN > 0 ? bCr / bCastN : 0,
      cb: bCastN > 0 ? bCb / bCastN : 0,
    };
    const faceCast = {
      cr: fCastN > 0 ? fCr / fCastN : 0,
      cb: fCastN > 0 ? fCb / fCastN : 0,
    };

    return {
      valid: bCastN > 10 && fCastN > 10,
      bodyNoiseSigma,
      faceNoiseSigma,
      recommendedGrain,
      bodySharpness,
      faceSharpness,
      recommendedSharpness,
      bodyGrad,
      faceGrad,
      lightDirLabel,
      bodyCast,
      faceCast,
      faceCx: rx0 + localCx,
      faceCy: ry0 + localCy,
      faceSpan,
    };
  }

  /**
   * Separable 5-tap Gaussian blur on a 1D Float32 luma buffer (roiW x roiH).
   * @param {Float32Array} src
   * @param {number} W
   * @param {number} H
   */
  function blurLumaSeparable(src, W, H) {
    const tmp = new Float32Array(W * H);
    const out = new Float32Array(W * H);
    for (let y = 0; y < H; y++) {
      const row = y * W;
      for (let x = 0; x < W; x++) {
        const xm2 = Math.max(0, x - 2);
        const xm1 = Math.max(0, x - 1);
        const xp1 = Math.min(W - 1, x + 1);
        const xp2 = Math.min(W - 1, x + 2);
        tmp[row + x] =
          (src[row + xm2] +
            4 * src[row + xm1] +
            6 * src[row + x] +
            4 * src[row + xp1] +
            src[row + xp2]) *
          0.0625;
      }
    }
    for (let y = 0; y < H; y++) {
      const ym2 = Math.max(0, y - 2) * W;
      const ym1 = Math.max(0, y - 1) * W;
      const y0 = y * W;
      const yp1 = Math.min(H - 1, y + 1) * W;
      const yp2 = Math.min(H - 1, y + 2) * W;
      for (let x = 0; x < W; x++) {
        out[y0 + x] =
          (tmp[ym2 + x] + 4 * tmp[ym1 + x] + 6 * tmp[y0 + x] + 4 * tmp[yp1 + x] + tmp[yp2 + x]) *
          0.0625;
      }
    }
    return out;
  }

  /**
   * Applies Step 5.5 Photographic Detail Polishing inside the feathered face region:
   * - ISO Grain / Noise Matching
   * - Lens Focus / Sharpness Matching
   * - 2D Directional Relighting
   * - Ambient Color Cast Matching
   * - Soft "Restore Original (img1)" Brush overlay
   *
   * @param {{
   *   inputFinalCanvas: HTMLCanvasElement,
   *   origImg1Canvas: HTMLCanvasElement,
   *   mergeFaceMask: Uint8Array,
   *   edtToOutsideSq: Float32Array | null,
   *   mergeBox?: RectBox | null,
   *   restoreOrigMask?: Uint8Array | null,
   *   options: DetailPolishOptions,
   *   metrics?: ReturnType<typeof analyzeDetailMetrics> | null
   * }} params
   */
  function applyDetailPolish(params) {
    const {
      inputFinalCanvas,
      origImg1Canvas,
      mergeFaceMask,
      edtToOutsideSq,
      mergeBox,
      restoreOrigMask = null,
      options,
    } = params;

    const W = inputFinalCanvas.width;
    const H = inputFinalCanvas.height;
    const metrics =
      params.metrics || analyzeDetailMetrics(inputFinalCanvas, origImg1Canvas, mergeFaceMask, edtToOutsideSq);

    const outCanvas = Ops.createCanvas(W, H);
    const outCtx = outCanvas.getContext('2d', { willReadFrequently: true });
    if (!outCtx) return { canvas: outCanvas, metrics };
    outCtx.drawImage(inputFinalCanvas, 0, 0);

    const enabled = options && options.enabled !== false;
    const grain = enabled ? Math.max(0, Math.min(100, Number(options.grainStrength ?? 0))) : 0;
    const sharp = enabled ? Math.max(-100, Math.min(100, Number(options.sharpnessAdjust ?? 0))) : 0;
    const relight = enabled ? Math.max(0, Math.min(100, Number(options.relightStrength ?? 0))) : 0;
    const relightBias = enabled ? Math.max(-100, Math.min(100, Number(options.relightBias ?? 0))) : 0;
    const castStr = enabled ? Math.max(0, Math.min(100, Number(options.ambientCastStrength ?? 0))) : 0;
    const featherPx = Math.max(4, Math.min(60, Number((options && options.featherPx) ?? 16)));

    let hasRestorePaint = false;
    if (restoreOrigMask && restoreOrigMask.length === W * H) {
      for (let i = 0; i < restoreOrigMask.length; i += 4) {
        if (restoreOrigMask[i] > 0) {
          hasRestorePaint = true;
          break;
        }
      }
      if (!hasRestorePaint) {
        for (let i = 0; i < restoreOrigMask.length; i++) {
          if (restoreOrigMask[i] > 0) {
            hasRestorePaint = true;
            break;
          }
        }
      }
    }

    if (
      grain === 0 &&
      sharp === 0 &&
      relight === 0 &&
      relightBias === 0 &&
      castStr === 0 &&
      !hasRestorePaint
    ) {
      return { canvas: outCanvas, metrics };
    }

    const baseBox = mergeBox || (Geo && Geo.computeMaskBoundingBox ? Geo.computeMaskBoundingBox(mergeFaceMask, W, H, 0) : null);
    let rx0 = baseBox ? Math.max(0, baseBox.x - 24) : 0;
    let ry0 = baseBox ? Math.max(0, baseBox.y - 24) : 0;
    let rx1 = baseBox ? Math.min(W, baseBox.x + baseBox.w + 24) : W;
    let ry1 = baseBox ? Math.min(H, baseBox.y + baseBox.h + 24) : H;

    if (hasRestorePaint && restoreOrigMask) {
      for (let y = 0; y < H; y++) {
        const row = y * W;
        for (let x = 0; x < W; x++) {
          if (restoreOrigMask[row + x] > 0) {
            if (x < rx0) rx0 = x;
            if (x + 1 > rx1) rx1 = x + 1;
            if (y < ry0) ry0 = y;
            if (y + 1 > ry1) ry1 = y + 1;
          }
        }
      }
    }

    const rw = Math.max(1, rx1 - rx0);
    const rh = Math.max(1, ry1 - ry0);

    const imgData = outCtx.getImageData(rx0, ry0, rw, rh);
    const data = imgData.data;

    let origData = null;
    if (hasRestorePaint && origImg1Canvas) {
      const ctx1 = origImg1Canvas.getContext('2d', { willReadFrequently: true });
      if (ctx1) {
        origData = ctx1.getImageData(rx0, ry0, rw, rh).data;
      }
    }

    /** @type {Float32Array | null} */
    let blurredLuma = null;
    /** @type {Float32Array | null} */
    let srcLuma = null;
    if (Math.abs(sharp) > 0.5) {
      srcLuma = new Float32Array(rw * rh);
      for (let i = 0, n = rw * rh; i < n; i++) {
        const p = i * 4;
        srcLuma[i] = rgbLuma(data[p], data[p + 1], data[p + 2]);
      }
      blurredLuma = blurLumaSeparable(srcLuma, rw, rh);
    }

    const faceCx = metrics.faceCx || W * 0.5;
    const faceCy = metrics.faceCy || H * 0.5;
    const span = Math.max(24, metrics.faceSpan || Math.min(rw, rh) * 0.45);

    const dGx = (metrics.bodyGrad.gx - metrics.faceGrad.gx) * (relight / 100) + (relightBias / 100) * 18;
    const dGy = (metrics.bodyGrad.gy - metrics.faceGrad.gy) * (relight / 100);

    const dCr = (metrics.bodyCast.cr - metrics.faceCast.cr) * (castStr / 100) * 0.65;
    const dCb = (metrics.bodyCast.cb - metrics.faceCast.cb) * (castStr / 100) * 0.65;

    const grainSigma =
      grain > 0
        ? (grain / 100) * Math.max(5.5, (metrics.bodyNoiseSigma - metrics.faceNoiseSigma * 0.5) * 1.45 + 4.5)
        : 0;

    for (let ly = 0; ly < rh; ly++) {
      const gy = ry0 + ly;
      const gRow = gy * W;
      const lRow = ly * rw;
      const ny = (gy - faceCy) / span;

      for (let lx = 0; lx < rw; lx++) {
        const gx = rx0 + lx;
        const gIdx = gRow + gx;
        const lIdx = lRow + lx;
        const p = lIdx * 4;

        let r = data[p];
        let g = data[p + 1];
        let b = data[p + 2];

        const inFace = mergeFaceMask[gIdx] === 1;
        if (inFace && data[p + 3] > 0) {
          let w = 1.0;
          if (edtToOutsideSq) {
            w = smoothstep(0, featherPx, Math.sqrt(Math.max(0, edtToOutsideSq[gIdx])));
          }

          if (w > 0.002) {
            // 1. Sharpness / Focus Matching
            if (blurredLuma && srcLuma && Math.abs(sharp) > 0.5) {
              const highFreq = srcLuma[lIdx] - blurredLuma[lIdx];
              let deltaL;
              if (sharp < 0) {
                // Soften to match blurrier body photo
                deltaL = -highFreq * Math.min(1, (-sharp / 100) * 1.05);
              } else {
                // Edge-clamped crisp unsharp boost
                deltaL = Math.max(-28, Math.min(28, highFreq * (sharp / 100) * 1.35));
              }
              deltaL *= w;
              r += deltaL;
              g += deltaL;
              b += deltaL;
            }

            // 2. 2D Directional Relighting
            if (Math.abs(dGx) > 0.05 || Math.abs(dGy) > 0.05) {
              const nx = (gx - faceCx) / span;
              const dLight = (dGx * nx + dGy * ny) * w;
              r += dLight;
              g += dLight;
              b += dLight;
            }

            // 3. Ambient Color Cast (beyond skin — hair, eyes, shadows)
            if (castStr > 0.5 && (Math.abs(dCr) > 0.05 || Math.abs(dCb) > 0.05)) {
              r += dCr * 0.67 * w;
              g -= (dCr + dCb) * 0.22 * w;
              b += dCb * 0.67 * w;
            }

            // 4. Deterministic Matched ISO Micro-Grain
            if (grainSigma > 0.05) {
              const nL = hashNoise(gx, gy, 101) * grainSigma * w;
              const nC1 = hashNoise(gx, gy, 307) * grainSigma * 0.16 * w;
              const nC2 = hashNoise(gx, gy, 709) * grainSigma * 0.16 * w;
              r += nL + nC1;
              g += nL - (nC1 + nC2) * 0.35;
              b += nL + nC2;
            }
          }
        }

        // 5. Soft Restore Original (imagem1) Brush overlay (can paint anywhere in ROI!)
        if (origData && restoreOrigMask) {
          const ra = restoreOrigMask[gIdx] / 255;
          if (ra > 0.002) {
            r = r * (1 - ra) + origData[p] * ra;
            g = g * (1 - ra) + origData[p + 1] * ra;
            b = b * (1 - ra) + origData[p + 2] * ra;
          }
        }

        data[p] = r < 0 ? 0 : r > 255 ? 255 : Math.round(r);
        data[p + 1] = g < 0 ? 0 : g > 255 ? 255 : Math.round(g);
        data[p + 2] = b < 0 ? 0 : b > 255 ? 255 : Math.round(b);
      }
    }

    outCtx.putImageData(imgData, rx0, ry0);
    return { canvas: outCanvas, metrics };
  }

  /**
   * Paints a soft circular stroke into an 8-bit alpha mask (`0..255`),
   * used for the Step 5.5 "Restaurar Original (imagem1)" brush.
   *
   * @param {Uint8Array} maskUint8
   * @param {number} W
   * @param {number} H
   * @param {Point} p0
   * @param {Point} p1
   * @param {number} radiusPx
   * @param {number} hardness 0..1
   * @param {boolean} isErase
   */
  function paintSoftBrushStroke(maskUint8, W, H, p0, p1, radiusPx, hardness = 0.45, isErase = false) {
    const r = Math.max(2, radiusPx);
    const dist = Math.hypot(p1.x - p0.x, p1.y - p0.y);
    const step = Math.max(1, r * 0.25);
    const nSteps = Math.max(1, Math.ceil(dist / step));
    const rCeil = Math.ceil(r);
    const hardEdge = Math.max(0.05, Math.min(0.95, hardness));

    for (let s = 0; s <= nSteps; s++) {
      const t = nSteps === 0 ? 0 : s / nSteps;
      const cx = p0.x + (p1.x - p0.x) * t;
      const cy = p0.y + (p1.y - p0.y) * t;
      const x0 = Math.max(0, Math.floor(cx - rCeil));
      const x1 = Math.min(W - 1, Math.ceil(cx + rCeil));
      const y0 = Math.max(0, Math.floor(cy - rCeil));
      const y1 = Math.min(H - 1, Math.ceil(cy + rCeil));

      for (let y = y0; y <= y1; y++) {
        const dy = y - cy;
        const row = y * W;
        for (let x = x0; x <= x1; x++) {
          const d = Math.hypot(x - cx, dy) / r;
          if (d >= 1) continue;
          const falloff =
            d <= hardEdge
              ? 1
              : 1 - smoothstep(hardEdge, 1, d);
          const idx = row + x;
          if (isErase) {
            const nextV = Math.round(maskUint8[idx] * (1 - falloff * 0.9));
            if (nextV < maskUint8[idx]) maskUint8[idx] = nextV;
          } else {
            const target = Math.round(falloff * 255);
            if (target > maskUint8[idx]) maskUint8[idx] = target;
          }
        }
      }
    }
  }

  /**
   * Paints solid circular dabs (`0` or `1`) along `p0 -> p1` into a binary mask `Uint8Array`,
   * returning the dirtied bounding box. Used for Step 1 & Step 3 mask brush (+ / -).
   *
   * @param {Uint8Array} maskUint8
   * @param {number} W
   * @param {number} H
   * @param {Point} p0
   * @param {Point} p1
   * @param {number} radiusPx
   * @param {0 | 1} value01
   */
  function paintBinaryMaskStroke(maskUint8, W, H, p0, p1, radiusPx, value01) {
    const r = Math.max(2, radiusPx);
    const rSq = r * r;
    const dist = Math.hypot(p1.x - p0.x, p1.y - p0.y);
    const step = Math.max(1, r * 0.3);
    const nSteps = Math.max(1, Math.ceil(dist / step));
    const rCeil = Math.ceil(r);

    let minX = W;
    let minY = H;
    let maxX = -1;
    let maxY = -1;

    for (let s = 0; s <= nSteps; s++) {
      const t = nSteps === 0 ? 0 : s / nSteps;
      const cx = p0.x + (p1.x - p0.x) * t;
      const cy = p0.y + (p1.y - p0.y) * t;
      const x0 = Math.max(0, Math.floor(cx - rCeil));
      const x1 = Math.min(W - 1, Math.ceil(cx + rCeil));
      const y0 = Math.max(0, Math.floor(cy - rCeil));
      const y1 = Math.min(H - 1, Math.ceil(cy + rCeil));
      if (x0 < minX) minX = x0;
      if (x1 > maxX) maxX = x1;
      if (y0 < minY) minY = y0;
      if (y1 > maxY) maxY = y1;

      for (let y = y0; y <= y1; y++) {
        const dy = y - cy;
        const dySq = dy * dy;
        const row = y * W;
        for (let x = x0; x <= x1; x++) {
          const dx = x - cx;
          if (dx * dx + dySq <= rSq) {
            maskUint8[row + x] = value01;
          }
        }
      }
    }

    return { minX, minY, maxX, maxY };
  }

  global.SplitMergeDetailPolish = {
    analyzeDetailMetrics,
    applyDetailPolish,
    paintSoftBrushStroke,
    paintBinaryMaskStroke,
  };
})(typeof self !== 'undefined' ? self : window);
