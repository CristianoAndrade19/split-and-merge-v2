// @ts-check
(function (global) {
  'use strict';
  const STEPS = [2, 3, 4, 5, 5.5, 6];
  function generateProjectId() {
    return `proj_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
  }
  function createState(settings) {
    return {
    /** @type {'studio' | 'history' | 'settings'} */
    activeView: 'studio',
    /** @type {'all' | 'in_progress' | 'completed'} */
    historyFilter: 'all',
    /** @type {1 | 2 | 3 | 4 | 5 | 5.5 | 6} */
    activeStep: 1,
    showGuides: true,
    targetDataFolder: '4',
    step6Subtab: 'engine', // 'engine' | 'fine' | 'samples'
    precisionCut: false,
    /** @type {AppSettings} */
    appSettings: { ...settings },
    currentProjectId: generateProjectId(),
    currentProjectName: '',
    currentProjectCreatedAt: Date.now(),

    // --- Step 1: imagem1 (Cortar e isolar corpo + definir Corpo vs Face fixo) ---
    /** @type {LoadedImage | null} */
    img1: null,
    /** @type {HTMLCanvasElement | null} */
    img1Canvas: null,
    /** @type {SelectionShape | null} */
    selection1: null,
    /** @type {{ selection: SelectionShape, rawMask: Uint8Array | null, faceIsOne: boolean } | null} */
    prevSelection1: null,
    /** @type {Uint8Array | null} */
    rawMask1: null,
    faceIsOne1: true,
    /** @type {Uint8Array | null} */
    faceMask1: null,
    /** @type {Float32Array | null} */
    edtFace1OutSq: null,
    /** @type {Float32Array | null} */
    edtFace1InSq: null,
    /** @type {HTMLCanvasElement | null} */
    corpo1Canvas: null,
    /** @type {HTMLCanvasElement | null} */
    face1Canvas: null,
    /** @type {HTMLCanvasElement | null} */
    mask1OverlayCanvas: null,
    faceCentroid1: { x: 0, y: 0, count: 0 },
    bodyCentroid1: { x: 0, y: 0, count: 0 },
    /** @type {'split' | 'body' | 'face'} */
    step1View: 'split',
    /** @type {'cut' | 'pan' | 'brush-add' | 'brush-erase'} */
    step1Tool: 'cut',
    maskBrushSize: 28,

    // --- Step 2: imagem2 (Padding transparente + ajuste manual + isolar face) ---
    /** @type {LoadedImage | null} */
    img2: null,
    matchImg2Density: true,
    /** @type {any} */
    img1DensityInfo: null,
    /** @type {any} */
    img2DensityResult: null,
    /** @type {LayerTransform} */
    img2Transform: { x: 0, y: 0, scale: 1, rotation: 0, flipX: false },
    img2OnionOpacity: 0.35,
    showAnatomicGuides: false,
    flickerActive: false,
    /** @type {{ eye1L: Point | null, eye1R: Point | null, eye2L: Point | null, eye2R: Point | null }} */
    eyeCalib: { eye1L: null, eye1R: null, eye2L: null, eye2R: null },
    /** @type {HTMLCanvasElement | null} */
    img2AlignedCanvas: null,
    /** @type {ReturnType<typeof Ops.computeFittedPlacement> | null} */
    img2Placement: null,
    /** @type {HTMLCanvasElement | null} */
    face2Canvas: null,
    /** @type {'align' | 'face' | 'split'} */
    step2View: 'align',

    // --- Step 3: imagemMerge (Unir corpo + face & isolar face+bordas imprecisas / corpo sem bordas) ---
    /** @type {HTMLCanvasElement | null} */
    imgMergeCanvas: null,
    /** @type {'expand' | 'custom'} */
    mergeRegionMode: 'expand',
    skinTransition: 'auto',
    expandPx: 36,
    /** @type {SelectionShape | null} */
    customSelection2: null,
    /** @type {{ selection: SelectionShape, rawMask: Uint8Array | null, faceIsOne: boolean } | null} */
    prevCustomSelection2: null,
    /** @type {Uint8Array | null} */
    customRawMask2: null,
    customFaceIsOne2: true,
    customExtraExpandPx: 0,
    /** @type {Float32Array | null} */
    edtCustomOutSq: null,
    /** @type {Float32Array | null} */
    edtCustomInSq: null,
    /** @type {Uint8Array | null} */
    mergeFaceMask: null,
    /** @type {Float32Array | null} */
    edtMergeInsideSq: null,
    /** @type {RectBox | null} */
    mergeFaceBox: null,
    exportCroppedMode: false,
    /** @type {HTMLCanvasElement | null} */
    faceImprecisaCanvas: null,
    /** @type {HTMLCanvasElement | null} */
    corpoSemBordasCanvas: null,
    /** @type {HTMLCanvasElement | null} */
    mergeOverlayCanvas: null,
    mergeFaceCentroid: { x: 0, y: 0, count: 0 },
    mergeBodyCentroid: { x: 0, y: 0, count: 0 },
    /** @type {'split' | 'face-imp' | 'body-clean'} */
    step3View: 'split',
    /** @type {'cut' | 'pan' | 'brush-add' | 'brush-erase'} */
    step3Tool: 'cut',

    // --- Step 4: IA + (face + bordas imprecisas) = (face + bordas precisas) ---
    /** @type {LoadedImage | null} */
    imgRefined: null,
    /** @type {'full' | 'cropbox'} */
    refinedTargetMode: 'full',
    /** @type {LayerTransform} */
    refinedTransform: { x: 0, y: 0, scale: 1 },
    refinedOnionOpacity: 0.32,
    /** @type {HTMLCanvasElement | null} */
    refinedAlignedCanvas: null,
    /** @type {ReturnType<typeof Ops.computeFittedPlacement> | null} */
    refinedPlacement: null,
    /** @type {HTMLCanvasElement | null} */
    facePrecisaCanvas: null,
    /** @type {'align' | 'isolated'} */
    step4View: 'align',

    // --- Step 5: (face + bordas precisas) + (corpo sem bordas imprecisas) = imagemFinal ---
    /** @type {FinalMergeOptions} */
    finalMerge: {
      mode: 'none',
      radiusPx: 28,
      colorMatchStrength: 0,
      prioritizeSkin: true,
      poissonReach: 0.75,
      protectCoreFace: true,
    },
    /** @type {HTMLCanvasElement | null} */
    imgFinalUnblendedCanvas: null,
    /** @type {HTMLCanvasElement | null} */
    imgFinalCanvas: null,
    /** @type {'final' | 'compare-raw' | 'compare-merge' | 'compare-img1'} */
    step5View: 'final',
    compareRatio: 0.5,

    // --- Step 5.5: Ajustar Detalhes (Grão, Nitidez, Luz 2D, Cast, Pincel Original) ---
    /** @type {DetailPolishOptions} */
    detailPolish: {
      enabled: true,
      grainStrength: 0,
      sharpnessAdjust: 0,
      relightStrength: 0,
      relightBias: 0,
      ambientCastStrength: 0,
      featherPx: 16,
    },
    /** @type {any} */
    detailMetrics: null,
    /** @type {HTMLCanvasElement | null} */
    imgDetailsCanvas: null,
    /** @type {Uint8Array | null} */
    restoreOrigMask: null,
    /** @type {Uint8Array | null} */
    prevRestoreOrigMask: null,
    /** @type {'details' | 'compare-pre' | 'compare-img1'} */
    step55View: 'details',
    /** @type {'pan' | 'restore-add' | 'restore-erase'} */
    step55Tool: 'pan',
    restoreBrushSize: 32,
    restoreBrushHardness: 0.45,

    // --- Step 6: Pós-Processamento — Igualar Tom de Pele (Face × Corpo) ---
    /** @type {SkinPostOptions} */
    skinPost: {
      enabled: true,
      method: 'oklab_ot',
      direction: 'face_to_body',
      strength: 1.0,
      lumaMatch: 0.88,
      chromaMatch: 1.0,
      maskSelectivity: 0.72,
      protectFeatures: true,
      seamEqualizePx: 36,
      borderMatchStrength: 0.9,
      borderMutualMeet: true,
      tempOffset: 0,
      tintOffset: 0,
      lightOffset: 0,
      satScale: 1.0,
    },
    /** @type {Point[]} */
    skinSamplesFace: [],
    /** @type {Point[]} */
    skinSamplesBody: [],
    /** @type {'pan' | 'sample-face' | 'sample-body'} */
    step6Tool: 'pan',
    /** @type {'post' | 'compare-pre' | 'compare-raw' | 'compare-img1' | 'skin-mask'} */
    step6View: 'post',
    /** @type {HTMLCanvasElement | null} */
    imgPostCanvas: null,
    /** @type {HTMLCanvasElement | null} */
    skinMaskPreviewCanvas: null,
    /** @type {HTMLCanvasElement | null} */
    _step6PreviewCanvas: null,
    /** @type {HTMLCanvasElement | null} */
    _step6PreviewMaskCanvas: null,
    /** @type {SkinDiagnostics | null} */
    skinDiagnostics: null,

    // --- Architecture (v4.0 Proxy + Worker + WebGL2) & Studio Pro UX ---
    /** @type {'off' | 'heatmap' | 'zebra'} */
    inspectMode: 'off',
    /** @type {HTMLCanvasElement | null} */
    _inspectOverlayCanvas: null,
    _inspectOverlayKey: '',
    /** @type {{ A: any, B: any, C: any }} */
    studioSnapshots: { A: null, B: null, C: null },
    /** @type {'A' | 'B' | 'C' | null} */
    activeSnapshotSlot: null,
    /** @type {string | null} */
    activePresetId: null,
    _restoreMaskVersion: 0,
    /** @type {HTMLCanvasElement | null} */
    _step5PreviewCanvas: null,
    /** @type {HTMLCanvasElement | null} */
    _step55PreviewCanvas: null,
  };

  }
  function createPipeline(engine) {
    const dirty = Object.fromEntries(STEPS.map(step => [step, false]));
    dirty.step3RebuildBase = true;
    const revisions = Object.fromEntries(STEPS.map(step => [step, 0]));
    let revision = 0;
    function invalidate(startStep, rebuildMergeBase = true) {
      revision++;
      for (const step of STEPS) if (step >= startStep) {
        dirty[step] = true;
        revisions[step]++;
        if (step >= 5 && engine) engine.bumpStageSeq(step);
      }
      if (startStep <= 3 && rebuildMergeBase) dirty.step3RebuildBase = true;
    }
    return { dirty, revisions, invalidate, get revision() { return revision; } };
  }
  global.SplitMergeProjectState = { createState, createPipeline, generateProjectId };
})(window);
