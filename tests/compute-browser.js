// Real browser checks for cache correctness, memory bounds and GPU/CPU agreement.
async function runComputeRegression() {
  const O = SplitMergeImageOps, G = SplitMergeGeometry, E = SplitMergeEngine;
  const passed = [], gpuErrors = [];
  const check = (condition, name) => { if (!condition) throw new Error(name); passed.push(name); };
  const pixels = canvas => canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
  const equal = (a, b) => a.length === b.length && a.every((value, i) => value === b[i]);
  const W = 144, H = 160, N = W * H;
  const make = offset => {
    const c = O.createCanvas(W, H), ctx = c.getContext('2d'), im = ctx.createImageData(W, H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4, shade = (x * 7 + y * 3) % 40;
      im.data.set([140 + shade + offset, 92 + shade + offset * .5, 66 + shade, 255], i);
    }
    ctx.putImageData(im, 0, 0); return c;
  };
  const source = make(20), original = make(0), mask = new Uint8Array(N), restore = new Uint8Array(N);
  for (let y = 20; y < 110; y++) for (let x = 25; x < 115; x++) mask[y * W + x] = 1;
  restore[40 * W + 50] = 127;
  const edt = G.computeEDT2DSq(mask, 0, W, H), box = G.computeMaskBoundingBox(mask, W, H, 0);
  const common = { inputFinalCanvas: source, origImg1Canvas: original, mergeFaceMask: mask,
    origFaceMask1: mask, edtToOutsideSq: edt, mergeBox: box, restoreOrigMask: restore, restoreMaskVersion: 1 };
  const skinOptions = { enabled: true, direction: 'mutual', strength: .8, lumaMatch: .88, chromaMatch: 1,
    maskSelectivity: .72, protectFeatures: true, seamEqualizePx: 16, borderMatchStrength: .8,
    borderMutualMeet: true, tempOffset: 1, tintOffset: 2, lightOffset: 1, satScale: 1.02 };
  E.clearComputeCache(); E.resetPerformanceMetrics();
  for (const mode of ['multiband', 'feather', 'lab_skin', 'luma_chroma', 'edge_aware', 'poisson', 'multiband']) {
    for (const protectCoreFace of [true, false]) {
      for (const radiusPx of [9, 28]) {
        const p = { facePreciseCanvas: source, corpoSemBordasCanvas: original, origFullCanvas: original,
          mergeFaceMask: mask, origFaceMask1: mask, edtToOutsideSq: edt, edtInsideOrigFaceSq: edt, mergeBox: box,
          options: { mode, radiusPx, protectCoreFace, colorMatchStrength: .7, prioritizeSkin: true, poissonReach: .65 } };
        const expected = SplitMergeSeam.mergeFinalAdvanced(p), actual = await E.runStep5MergeAsync(p);
        check(actual?.canvas && equal(pixels(expected), pixels(actual.canvas)), `cached merge ${mode}/${radiusPx}/${protectCoreFace} matches CPU`);
        O.releaseCanvas(expected); O.releaseCanvas(actual.canvas);
      }
    }
  }
  check(E.getPerformanceMetrics().resourceUploads === 3, 'merge parameter changes reuse immutable input pixels');
  E.clearComputeCache(); E.resetPerformanceMetrics();
  for (const method of ['oklab_ot', 'cdf_curves', 'melanin_hemo', 'zones_lgg', 'spatial_oklab']) {
    for (const direction of ['face_to_body', 'body_to_face', 'mutual']) {
      const p = { ...common, faceSamples: [{ x: 26, y: 60 }], bodySamples: [{ x: 20, y: 60 }],
        options: { ...skinOptions, method, direction }, generateMaskPreview: true };
      const expected = SplitMergeSkinPost.applySkinPostProcess(p), actual = await E.runStep6SkinAsync(p);
      check(actual?.canvas && equal(pixels(expected.canvas), pixels(actual.canvas)), `cached ${method}/${direction} matches CPU`);
      check(equal(pixels(expected.maskPreviewCanvas), pixels(actual.maskPreviewCanvas)), `cached ${method}/${direction} mask matches CPU`);
      for (const c of [expected.canvas, expected.maskPreviewCanvas, actual.canvas, actual.maskPreviewCanvas]) O.releaseCanvas(c);
    }
  }
  check(E.getPerformanceMetrics().resourceUploads === 3, 'one upload per immutable image/mask across 15 grades');
  const featureSource = make(20), featureContext = featureSource.getContext('2d');
  featureContext.fillStyle = 'rgb(0,0,0)'; featureContext.fillRect(60, 60, 1, 1);
  const protectedOutput = SplitMergeSkinPost.applySkinPostProcess({ ...common, inputFinalCanvas: featureSource,
    options: { ...skinOptions, method: 'oklab_ot', direction: 'face_to_body', maskSelectivity: 0, tempOffset: 10 } });
  const blackPixel = pixels(protectedOutput.canvas).slice((60 * W + 60) * 4, (60 * W + 60) * 4 + 3);
  check(blackPixel.every(value => value === 0), 'feathering preserves explicitly excluded dark feature pixels');
  O.releaseCanvas(featureSource); O.releaseCanvas(protectedOutput.canvas);
  const metrics = SplitMergeDetailPolish.analyzeDetailMetrics(source, original, mask, edt);
  for (const sharpnessAdjust of [-70, 0, 75]) {
    const options = { enabled: true, grainStrength: 45, sharpnessAdjust, relightStrength: 30,
      relightBias: 20, ambientCastStrength: 30, featherPx: 9.5 };
    const p = { ...common, options, metrics };
    const expected = SplitMergeDetailPolish.applyDetailPolish(p).canvas;
    const target = O.createCanvas(W, H), actual = E.renderStep55WebGL({ ...p, targetCanvas: target });
    check(Boolean(actual), 'WebGL2 preview available');
    const a = pixels(expected), b = pixels(actual);
    let sum = 0, maximum = 0;
    for (let i = 0; i < a.length; i++) if (i % 4 !== 3) {
      const error = Math.abs(a[i] - b[i]); sum += error; maximum = Math.max(maximum, error);
    }
    const mean = sum / (N * 3); gpuErrors.push({ sharpnessAdjust, mean, maximum });
    check(mean <= .25 && maximum <= 2, `GPU details agree within rounding (${sharpnessAdjust})`);
    O.releaseCanvas(expected); O.releaseCanvas(target);
  }
  const before = E.getPerformanceMetrics().bytesSent;
  restore[40 * W + 50] = 255;
  const detail = await E.runStep55DetailsAsync({ ...common, restoreMaskVersion: 2, metrics,
    options: { enabled: false, featherPx: 16 } });
  check(detail?.canvas && E.getPerformanceMetrics().bytesSent - before === N, 'restoration revision transfers only its mask');
  O.releaseCanvas(detail.canvas);

  E.setMemoryBudget(16 * 1024 * 1024);
  const big = O.createCanvas(1536, 1536), big2 = O.createCanvas(1536, 1536), bigMask = new Uint8Array(1536 * 1536);
  big.getContext('2d').fillRect(0, 0, 1536, 1536); big2.getContext('2d').fillRect(0, 0, 1536, 1536);
  bigMask.fill(1, 1000, 1200);
  for (let repeat = 0; repeat < 2; repeat++) {
    const output = await E.runStep55DetailsAsync({ inputFinalCanvas: big, origImg1Canvas: big2,
      mergeFaceMask: bigMask, options: { enabled: false }, metrics });
    check(Boolean(output?.canvas), 'evicted inputs are resent correctly');
    check(E.getEngineStatus().cacheBytes <= 16 * 1024 * 1024, 'retained Worker memory stays within budget');
    O.releaseCanvas(output.canvas);
  }
  O.releaseCanvas(big); O.releaseCanvas(big2);
  E.clearComputeCache();
  check(E.getEngineStatus().cacheBytes === 0, 'explicit cache release frees retained memory');
  E.setMemoryBudget(128 * 1024 * 1024);
  O.releaseCanvas(source); O.releaseCanvas(original); E.releaseWebGLResources();
  return { passed: passed.length, checks: passed, gpuErrors };
}
