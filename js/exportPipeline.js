// Reconstruct the composition from retained originals, independently of editing proxies.
(function (global) {
  'use strict';
  const Ops = global.SplitMergeImageOps, Geo = global.SplitMergeGeometry;
  function resizeMask(mask, width, height, w, h, soft = false) {
    if (!mask) return null;
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) {
      const fy = Math.max(0, (y + .5) * height / h - .5), y0 = Math.min(height - 1, Math.floor(fy)), y1 = Math.min(height - 1, y0 + 1);
      for (let x = 0; x < w; x++) {
        if (!soft) { out[y * w + x] = mask[Math.min(height - 1, Math.floor((y + .5) * height / h)) * width + Math.min(width - 1, Math.floor((x + .5) * width / w))]; continue; }
        const fx = Math.max(0, (x + .5) * width / w - .5), x0 = Math.min(width - 1, Math.floor(fx)), x1 = Math.min(width - 1, x0 + 1);
        const dx = fx - x0, dy = fy - y0;
        out[y * w + x] = Math.round((mask[y0 * width + x0] * (1 - dx) + mask[y0 * width + x1] * dx) * (1 - dy) +
          (mask[y1 * width + x0] * (1 - dx) + mask[y1 * width + x1] * dx) * dy);
      }
    }
    return out;
  }
  function capture(state) {
    const keys = ['img2Transform', 'refinedTransform', 'finalMerge', 'detailPolish', 'skinPost', 'skinSamplesFace', 'skinSamplesBody',
      'selection1', 'faceIsOne1', 'mergeRegionMode', 'expandPx', 'customSelection2', 'customFaceIsOne2', 'customExtraExpandPx',
      'refinedTargetMode', 'matchImg2Density', 'skinTransition'];
    const result = Object.fromEntries(keys.map(key => [key, JSON.parse(JSON.stringify(state[key]))]));
    for (const key of ['img1', 'img2', 'imgRefined']) result[key] = state[key];
    for (const key of ['faceMask1', 'customRawMask2', 'restoreOrigMask']) result[key] = state[key]?.slice() || null;
    result.width = state.img1Canvas.width; result.height = state.img1Canvas.height;
    return result;
  }
  async function render(snapshot, { maxEdge = 0, stage = 6, memoryBudget = 768 * 1024 * 1024, signal, onProgress = () => {} } = {}) {
    if (!snapshot.img1 || !snapshot.img2 || !snapshot.imgRefined || !snapshot.faceMask1) throw new Error('Conclua a importação e o alinhamento antes de exportar.');
    const originals = [], owned = new Set();
    let output = null;
    const own = canvas => { owned.add(canvas); return canvas; };
    const release = canvas => { if (canvas && owned.delete(canvas)) Ops.releaseCanvas(canvas); };
    const checkpoint = async (progress, label) => {
      if (signal?.aborted) throw new DOMException('Exportação cancelada.', 'AbortError');
      onProgress({ progress, label });
      await new Promise(resolve => setTimeout(resolve, 0));
      if (signal?.aborted) throw new DOMException('Exportação cancelada.', 'AbortError');
    };
    const decode = async loaded => {
      const bytes = loaded._originalBytes || loaded._diskBytes;
      if (!bytes?.data) return loaded;
      const full = await Ops.loadImageFromBlob(new Blob([bytes.data], { type: bytes.type }), loaded.name, { originalBytes: bytes });
      originals.push(full.img); return full;
    };
    const releaseDecoded = loaded => {
      const index = originals.indexOf(loaded.img);
      if (index >= 0) { loaded.img.src = ''; originals.splice(index, 1); }
    };
    const fullWidth = snapshot.img1._origWidth || snapshot.width, fullHeight = snapshot.img1._origHeight || snapshot.height;
    const ratio = maxEdge > 0 ? Math.min(1, maxEdge / Math.max(fullWidth, fullHeight)) : 1;
    const W = Math.max(1, Math.round(fullWidth * ratio)), H = Math.max(1, Math.round(fullHeight * ratio));
    // Conservative working-set estimate. Avoid killing the browser before the user can choose a smaller output.
    const largestSource = Math.max(...[snapshot.img1, snapshot.img2, snapshot.imgRefined].map(source =>
      (source._origWidth || source.width) * (source._origHeight || source.height)));
    const perPixel = snapshot.finalMerge.mode === 'multiband' ? 192 : 112;
    const retainedBudget = global.SplitMergeEngine?.getEngineStatus?.().cacheBudgetBytes || 0;
    const estimate = W * H * perPixel + largestSource * 4 + Math.min(retainedBudget, W * H * 48);
    if (estimate > memoryBudget) throw new Error(`A exportação ${W}×${H} exige cerca de ${Math.ceil(estimate / 1048576)} MB. Escolha uma resolução menor nas opções de exportação.`);
    const sx = W / snapshot.width, sy = H / snapshot.height, scale = Math.sqrt(sx * sy);
    const transform = t => ({ ...t, x: t.x * sx, y: t.y * sy });
    const sized = (options, keys) => Object.fromEntries(Object.entries(options).map(([key, value]) => [key, keys.includes(key) ? value * scale : value]));
    try {
      await checkpoint(.03, 'Abrindo imagem original');
      const base = await decode(snapshot.img1);
      const orig = own(Ops.renderFittedWithPadding(base, { x: 0, y: 0, w: W, h: H }, W, H, { x: 0, y: 0, scale: 1 }).canvas);
      releaseDecoded(base);
      const faceMask = snapshot.selection1?.polygon?.length >= 3
        ? Geo.rasterizePolygonMask(snapshot.selection1.polygon.map(p => ({ x: p.x * sx, y: p.y * sy })), W, H)
        : resizeMask(snapshot.faceMask1, snapshot.width, snapshot.height, W, H);
      if (snapshot.selection1?.polygon?.length >= 3 && !snapshot.faceIsOne1) for (let i = 0; i < faceMask.length; i++) faceMask[i] = 1 - faceMask[i];
      await checkpoint(.15, 'Alinhando face na resolução de exportação');
      const faceSource = await decode(snapshot.img2);
      let aligned = own(Ops.renderFittedWithPadding(faceSource, { x: 0, y: 0, w: W, h: H }, W, H, transform(snapshot.img2Transform)).canvas);
      releaseDecoded(faceSource);
      if (snapshot.matchImg2Density) {
        const density = Ops.matchCanvasPixelDensity(aligned, orig, faceMask);
        if (density.canvas !== aligned) { release(aligned); aligned = own(density.canvas); }
      }
      // With a positive expansion the refined image replaces every corrected
      // face pixel. A smaller/custom return can leave part of that band visible.
      const mayKeepFacePixels = snapshot.mergeRegionMode === 'custom' || snapshot.expandPx < 0;
      const composed = own(mayKeepFacePixels
        ? global.SplitMergeSkinTransition.compose(aligned, orig, faceMask, null, snapshot.skinTransition)
        : Ops.uniteByComplementaryMask(aligned, orig, faceMask));
      release(aligned);
      let regionBase = faceMask;
      let radius = snapshot.expandPx * scale;
      if (snapshot.mergeRegionMode === 'custom') {
        if (snapshot.customSelection2?.polygon?.length >= 3) regionBase = Geo.rasterizePolygonMask(snapshot.customSelection2.polygon.map(p => ({ x: p.x * sx, y: p.y * sy })), W, H);
        else if (snapshot.customRawMask2) regionBase = resizeMask(snapshot.customRawMask2, snapshot.width, snapshot.height, W, H);
        if (regionBase !== faceMask && !snapshot.customFaceIsOne2) for (let i = 0; i < regionBase.length; i++) regionBase[i] = 1 - regionBase[i];
        radius = snapshot.customRawMask2 || snapshot.customSelection2?.polygon?.length ? snapshot.customExtraExpandPx * scale : 0;
      }
      const region = radius ? Geo.dilateMaskWithEDT(regionBase, Geo.computeEDT2DSq(regionBase, 1, W, H), Geo.computeEDT2DSq(regionBase, 0, W, H), radius) : regionBase;
      const box = Geo.computeMaskBoundingBox(region, W, H, 0);
      await checkpoint(.32, 'Alinhando refinamento');
      const refined = await decode(snapshot.imgRefined);
      const target = snapshot.refinedTargetMode === 'cropbox' && box ? box : { x: 0, y: 0, w: W, h: H };
      const refinedCanvas = own(Ops.renderFittedWithPadding(refined, target, W, H, transform(snapshot.refinedTransform)).canvas);
      releaseDecoded(refined);
      const face = own(Ops.isolateByMask(refinedCanvas, region, 1)); release(refinedCanvas);
      const body = own(Ops.isolateByMask(composed, region, 0)); release(composed);
      await checkpoint(.45, 'Calculando fusão final');
      const engine = global.SplitMergeEngine;
      const mergeParams = { facePreciseCanvas: face, corpoSemBordasCanvas: body, origFullCanvas: orig,
        mergeFaceMask: region, origFaceMask1: faceMask, mergeBox: box, options: sized(snapshot.finalMerge, ['radiusPx']) };
      let merged = engine ? await engine.runStep5MergeAsync(mergeParams) : null;
      if (merged?.canvas) own(merged.canvas);
      if (signal?.aborted) throw new DOMException('Exportação cancelada.', 'AbortError');
      if (engine && !merged) throw new DOMException('Exportação interrompida por outra edição.', 'AbortError');
      let result = own(merged && !merged.failed ? merged.canvas : global.SplitMergeSeam.mergeFinalAdvanced({ ...mergeParams,
        edtToOutsideSq: Geo.computeEDT2DSq(region, 0, W, H), edtInsideOrigFaceSq: Geo.computeEDT2DSq(faceMask, 0, W, H) }));
      release(face); release(body);
      if (stage >= 5.5) {
        await checkpoint(.67, 'Aplicando textura e restauração');
        const params = { inputFinalCanvas: result, origImg1Canvas: orig, mergeFaceMask: region,
          restoreOrigMask: resizeMask(snapshot.restoreOrigMask, snapshot.width, snapshot.height, W, H, true),
          restoreMaskVersion: 1, mergeBox: box, options: sized(snapshot.detailPolish, ['featherPx']), metrics: null };
        const details = engine ? await engine.runStep55DetailsAsync(params) : null;
        if (details?.canvas) own(details.canvas);
        if (signal?.aborted || engine && !details) throw new DOMException('Exportação cancelada.', 'AbortError');
        const next = own(details && !details.failed ? details.canvas : global.SplitMergeDetailPolish.applyDetailPolish({ ...params, edtToOutsideSq: Geo.computeEDT2DSq(region, 0, W, H) }).canvas);
        release(result); result = next;
      }
      if (stage >= 6) {
        await checkpoint(.82, 'Harmonizando pele');
        const points = list => list.map(p => ({ x: p.x * sx, y: p.y * sy }));
        const params = { inputFinalCanvas: result, origImg1Canvas: orig, mergeFaceMask: region, origFaceMask1: faceMask,
          faceSamples: points(snapshot.skinSamplesFace), bodySamples: points(snapshot.skinSamplesBody),
          options: sized(snapshot.skinPost, ['seamEqualizePx']), generateMaskPreview: false };
        const skin = engine ? await engine.runStep6SkinAsync(params) : null;
        if (skin?.canvas) own(skin.canvas);
        if (signal?.aborted || engine && !skin) throw new DOMException('Exportação cancelada.', 'AbortError');
        const next = own(skin && !skin.failed ? skin.canvas : global.SplitMergeSkinPost.applySkinPostProcess({ ...params, edtToOutsideSq: Geo.computeEDT2DSq(region, 0, W, H) }).canvas);
        release(result); result = next;
      }
      await checkpoint(1, 'Imagem pronta');
      output = result; owned.delete(output);
      return output;
    } finally {
      for (const canvas of owned) Ops.releaseCanvas(canvas);
      for (const image of originals) image.src = '';
      global.SplitMergeEngine?.clearComputeCache?.();
    }
  }
  global.SplitMergeExport = { capture, render, resizeMask };
})(window);
