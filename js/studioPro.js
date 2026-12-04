// @ts-check
/// <reference path="./types.js" />

(function (global) {
  'use strict';

  const Ops = global.SplitMergeImageOps;
  const Geo = global.SplitMergeGeometry;

  /**
   * 1-Tap Calibrated Studio Presets combining Step 5.5 (Photography/Grain/Light/Cast)
   * and Step 6 (Scientific Skin Post-Processing).
   */
  const STUDIO_PRESETS = [
    {
      id: 'night_warm',
      icon: '🌙',
      title: 'Luz Quente Noturna',
      sub: 'Grão ISO alto • Cast âmbar',
      detailPolish: {
        enabled: true,
        grainStrength: 45,
        sharpnessAdjust: -12,
        relightStrength: 45,
        relightBias: 0,
        ambientCastStrength: 58,
        featherPx: 18,
      },
      skinPost: {
        enabled: true,
        method: 'oklab_ot',
        strength: 0.92,
        lumaMatch: 0.78,
        chromaMatch: 0.95,
        borderMatchStrength: 0.85,
        seamEqualizePx: 42,
      },
    },
    {
      id: 'direct_flash',
      icon: '⚡',
      title: 'Flash Direto',
      sub: 'Nitidez alta • Costura firme',
      detailPolish: {
        enabled: true,
        grainStrength: 12,
        sharpnessAdjust: 18,
        relightStrength: 20,
        relightBias: 0,
        ambientCastStrength: 16,
        featherPx: 14,
      },
      skinPost: {
        enabled: true,
        method: 'oklab_ot',
        strength: 0.88,
        lumaMatch: 0.85,
        chromaMatch: 0.88,
        borderMatchStrength: 0.72,
        seamEqualizePx: 30,
      },
    },
    {
      id: 'outdoor_day',
      icon: '☀️',
      title: 'Luz de Dia Externa',
      sub: 'Relight natural • Oklab espacial',
      detailPolish: {
        enabled: true,
        grainStrength: 18,
        sharpnessAdjust: 6,
        relightStrength: 55,
        relightBias: 0,
        ambientCastStrength: 32,
        featherPx: 16,
      },
      skinPost: {
        enabled: true,
        method: 'spatial_oklab',
        strength: 0.9,
        lumaMatch: 0.8,
        chromaMatch: 0.92,
        borderMatchStrength: 0.8,
        seamEqualizePx: 36,
      },
    },
    {
      id: 'studio_portrait',
      icon: '📸',
      title: 'Retrato Estúdio',
      sub: 'Microdetalhe • Melanina × Hemo',
      detailPolish: {
        enabled: true,
        grainStrength: 8,
        sharpnessAdjust: 14,
        relightStrength: 38,
        relightBias: 0,
        ambientCastStrength: 18,
        featherPx: 16,
      },
      skinPost: {
        enabled: true,
        method: 'melanin_hemo',
        strength: 0.86,
        lumaMatch: 0.76,
        chromaMatch: 0.9,
        borderMatchStrength: 0.78,
        seamEqualizePx: 34,
      },
    },
    {
      id: 'vintage_lowq',
      icon: '🎞️',
      title: 'Foto Antiga / Baixa Qual.',
      sub: 'Foco suave • Grão fílmico',
      detailPolish: {
        enabled: true,
        grainStrength: 70,
        sharpnessAdjust: -36,
        relightStrength: 34,
        relightBias: 0,
        ambientCastStrength: 62,
        featherPx: 22,
      },
      skinPost: {
        enabled: true,
        method: 'cdf_curves',
        strength: 0.94,
        lumaMatch: 0.82,
        chromaMatch: 0.94,
        borderMatchStrength: 0.9,
        seamEqualizePx: 52,
      },
    },
  ];

  /**
   * Generates a lightweight <=640px inspection overlay canvas for Steps 5 / 5.5 / 6:
   * - 'heatmap': ΔE Seam Divergence Heatmap (emerald = clean, yellow/orange/red = mismatch near seam)
   * - 'zebra': High-contrast diagonal Seam Zebra along the boundary ring
   *
   * @param {HTMLCanvasElement} currentCanvas
   * @param {HTMLCanvasElement} origImg1Canvas
   * @param {Uint8Array} mergeFaceMask
   * @param {Float32Array | null} edtToOutsideSq
   * @param {'heatmap' | 'zebra'} mode
   * @returns {HTMLCanvasElement | null}
   */
  function buildInspectionOverlayCanvas(
    currentCanvas,
    origImg1Canvas,
    mergeFaceMask,
    edtToOutsideSq,
    mode
  ) {
    if (!currentCanvas || !origImg1Canvas || !mergeFaceMask) return null;
    if (mode !== 'heatmap' && mode !== 'zebra') return null;

    const W = currentCanvas.width;
    const H = currentCanvas.height;
    if (W < 4 || H < 4) return null;

    const maxEdge = 640;
    const scale = Math.max(W, H) > maxEdge ? maxEdge / Math.max(W, H) : 1;
    const pw = Math.max(16, Math.round(W * scale));
    const ph = Math.max(16, Math.round(H * scale));

    const curSmall = Ops.createCanvas(pw, ph);
    const curCtx = curSmall.getContext('2d', { willReadFrequently: true });
    if (!curCtx) return null;
    curCtx.drawImage(currentCanvas, 0, 0, pw, ph);
    const curData = curCtx.getImageData(0, 0, pw, ph).data;

    let origData = null;
    if (mode === 'heatmap') {
      const origSmall = Ops.createCanvas(pw, ph);
      const oCtx = origSmall.getContext('2d', { willReadFrequently: true });
      if (oCtx) {
        oCtx.drawImage(origImg1Canvas, 0, 0, pw, ph);
        origData = oCtx.getImageData(0, 0, pw, ph).data;
      }
      Ops.releaseCanvas(origSmall);
    }

    // Downsample binary mask & compute cheap proxy EDT so inspection runs in <8ms on iPhone
    const smallMask = new Uint8Array(pw * ph);
    for (let y = 0; y < ph; y++) {
      const sy = Math.min(H - 1, Math.floor((y + 0.5) / scale));
      const sRow = sy * W;
      const dRow = y * pw;
      for (let x = 0; x < pw; x++) {
        const sx = Math.min(W - 1, Math.floor((x + 0.5) / scale));
        smallMask[dRow + x] = mergeFaceMask[sRow + sx];
      }
    }

    const edtIn = Geo ? Geo.computeEDT2DSq(smallMask, 0, pw, ph) : null;
    const edtOut = mode === 'heatmap' && Geo ? Geo.computeEDT2DSq(smallMask, 1, pw, ph) : null;

    // Reference outer skin/body ring color per coarse sector for local seam comparison
    let outerSumL = 0;
    let outerSumA = 0;
    let outerSumB = 0;
    let outerCount = 0;

    if (mode === 'heatmap' && edtOut) {
      for (let i = 0, n = pw * ph; i < n; i++) {
        if (smallMask[i] === 0 && curData[i * 4 + 3] > 200) {
          const d = Math.sqrt(Math.max(0, edtOut[i]));
          if (d >= 2 && d <= 22) {
            const p = i * 4;
            const r = curData[p];
            const g = curData[p + 1];
            const b = curData[p + 2];
            outerSumL += 0.2126 * r + 0.7152 * g + 0.0722 * b;
            outerSumA += r - g;
            outerSumB += 0.5 * (r + g) - b;
            outerCount++;
          }
        }
      }
    }

    const refL = outerCount > 0 ? outerSumL / outerCount : 128;
    const refA = outerCount > 0 ? outerSumA / outerCount : 0;
    const refB = outerCount > 0 ? outerSumB / outerCount : 0;

    const outImg = curCtx.createImageData(pw, ph);
    const dst = outImg.data;
    const ringMax = mode === 'zebra' ? 5.5 : Math.max(18, Math.round(36 * scale));

    for (let y = 0; y < ph; y++) {
      const row = y * pw;
      for (let x = 0; x < pw; x++) {
        const i = row + x;
        const p = i * 4;
        const dIn = edtIn ? Math.sqrt(Math.max(0, edtIn[i])) : smallMask[i] ? 10 : 0;
        const dOut = edtOut ? Math.sqrt(Math.max(0, edtOut[i])) : smallMask[i] ? 0 : 10;

        if (mode === 'zebra') {
          if (smallMask[i] === 1 && dIn <= ringMax) {
            const stripe = ((x + y) >> 2) & 1;
            if (dIn <= 1.6) {
              dst[p] = 245;
              dst[p + 1] = 158;
              dst[p + 2] = 11;
              dst[p + 3] = 235;
            } else if (stripe) {
              dst[p] = 34;
              dst[p + 1] = 211;
              dst[p + 2] = 238;
              dst[p + 3] = 185;
            } else {
              dst[p] = 2;
              dst[p + 1] = 6;
              dst[p + 2] = 23;
              dst[p + 3] = 175;
            }
          }
          continue;
        }

        // 'heatmap': Compare seam ring pixels against outer ring / original base
        if (smallMask[i] === 1 && dIn > 0 && dIn <= ringMax && curData[p + 3] > 20) {
          const r = curData[p];
          const g = curData[p + 1];
          const b = curData[p + 2];

          let baseR = origData ? origData[p] : r;
          let baseG = origData ? origData[p + 1] : g;
          let baseB = origData ? origData[p + 2] : b;

          const lCur = 0.2126 * r + 0.7152 * g + 0.0722 * b;
          const aCur = r - g;
          const bCur = 0.5 * (r + g) - b;

          const lOrig = 0.2126 * baseR + 0.7152 * baseG + 0.0722 * baseB;
          const aOrig = baseR - baseG;
          const bOrig = 0.5 * (baseR + baseG) - baseB;

          // Blend outer body reference near the seam + original local gradient further inside
          const wOuter = dIn <= 8 ? 0.75 : 0.35;
          const tL = refL * wOuter + lOrig * (1 - wOuter);
          const tA = refA * wOuter + aOrig * (1 - wOuter);
          const tB = refB * wOuter + bOrig * (1 - wOuter);

          const diff =
            Math.sqrt(
              Math.pow((lCur - tL) * 0.28, 2) +
                Math.pow((aCur - tA) * 0.36, 2) +
                Math.pow((bCur - tB) * 0.28, 2)
            ) *
            (dIn <= 2 ? 1.25 : 1.0);

          const fade = Math.max(0.25, 1 - dIn / (ringMax + 1));
          if (diff < 2.5) {
            dst[p] = 16;
            dst[p + 1] = 185;
            dst[p + 2] = 129;
            dst[p + 3] = Math.round(95 * fade);
          } else if (diff < 6.0) {
            dst[p] = 250;
            dst[p + 1] = 204;
            dst[p + 2] = 21;
            dst[p + 3] = Math.round(165 * fade);
          } else if (diff < 11.0) {
            dst[p] = 249;
            dst[p + 1] = 115;
            dst[p + 2] = 22;
            dst[p + 3] = Math.round(195 * fade);
          } else {
            dst[p] = 244;
            dst[p + 1] = 63;
            dst[p + 2] = 94;
            dst[p + 3] = Math.round(220 * fade);
          }
          if (dIn <= 1.5) {
            dst[p + 3] = Math.max(dst[p + 3], 220);
          }
        } else if (smallMask[i] === 0 && dOut > 0 && dOut <= 1.5) {
          dst[p] = 255;
          dst[p + 1] = 255;
          dst[p + 2] = 255;
          dst[p + 3] = 140;
        }
      }
    }

    curCtx.putImageData(outImg, 0, 0);
    return curSmall;
  }

  /**
   * Serializes a lightweight studio parameter snapshot for A/B/C branching.
   * @param {'A' | 'B' | 'C'} slot
   * @param {any} state
   */
  function createSnapshotRecord(slot, state) {
    return {
      slot,
      savedAt: Date.now(),
      finalMerge: { ...state.finalMerge },
      detailPolish: { ...state.detailPolish },
      skinPost: { ...state.skinPost },
      activePresetId: state.activePresetId || null,
      deltaEAfter:
        state.skinDiagnostics && state.skinDiagnostics.valid
          ? Math.round(state.skinDiagnostics.deltaEAfter * 10) / 10
          : null,
    };
  }

  /**
   * Formats short caption for a snapshot button.
   * @param {any} snap
   */
  function formatSnapshotSub(snap) {
    if (!snap) return 'Vazio';
    const dStr =
      snap.deltaEAfter !== null && snap.deltaEAfter !== undefined
        ? `ΔE ${snap.deltaEAfter.toFixed(1)}`
        : 'Salvo';
    if (snap.activePresetId) {
      const p = STUDIO_PRESETS.find((x) => x.id === snap.activePresetId);
      if (p) return `${p.icon} ${dStr}`;
    }
    return dStr;
  }

  global.SplitMergeStudioPro = {
    STUDIO_PRESETS,
    buildInspectionOverlayCanvas,
    createSnapshotRecord,
    formatSnapshotSub,
  };
})(window);
