// @ts-check
// Web Worker dedicado para cálculos pesados das Etapas 5, 5.5 e 6 sem travar a UI (60 FPS no Mobile)
/* global importScripts, SplitMergeGeometry, SplitMergeSeam, SplitMergeDetailPolish, SplitMergeSkinPost */

importScripts(
  './geometry.js',
  './imageOps.js',
  './seamMerge.js',
  './detailPolish.js',
  './skinMatch.js'
);

/**
 * Converts an RGBA ArrayBuffer into an OffscreenCanvas for worker pixel pipelines.
 * @param {ArrayBuffer} buf
 * @param {number} W
 * @param {number} H
 * @returns {any}
 */
function rgbaToOffscreen(buf, W, H) {
  const c = new OffscreenCanvas(W, H);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (ctx) {
    const img = new ImageData(new Uint8ClampedArray(buf), W, H);
    ctx.putImageData(img, 0, 0);
  }
  return c;
}

/**
 * Extracts raw RGBA pixels as a Uint8ClampedArray whose .buffer can be zero-copy transferred.
 * @param {any} canvas
 * @param {number} W
 * @param {number} H
 * @returns {Uint8ClampedArray}
 */
function offscreenToRgba(canvas, W, H) {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return new Uint8ClampedArray(W * H * 4);
  return ctx.getImageData(0, 0, W, H).data;
}

self.onmessage = function (e) {
  const msg = e.data || {};
  const { jobId, type, payload } = msg;

  try {
    const Geo = self.SplitMergeGeometry;
    const Seam = self.SplitMergeSeam;
    const DetailPolish = self.SplitMergeDetailPolish;
    const SkinPost = self.SplitMergeSkinPost;

    if (type === 'step5_merge') {
      const { W, H, faceRgba, bodyRgba, origRgba, mergeFaceMask, origFaceMask1, mergeBox, options } =
        payload;
      const faceCanvas = rgbaToOffscreen(faceRgba, W, H);
      const bodyCanvas = rgbaToOffscreen(bodyRgba, W, H);
      const origCanvas = rgbaToOffscreen(origRgba, W, H);

      const edtToOutsideSq = Geo.computeEDT2DSq(mergeFaceMask, 0, W, H);
      const edtInsideOrigFaceSq =
        options && options.protectCoreFace && origFaceMask1
          ? Geo.computeEDT2DSq(origFaceMask1, 0, W, H)
          : null;

      const outCanvas = Seam.mergeFinalAdvanced({
        facePreciseCanvas: faceCanvas,
        corpoSemBordasCanvas: bodyCanvas,
        origFullCanvas: origCanvas,
        mergeFaceMask,
        origFaceMask1: origFaceMask1 || null,
        edtToOutsideSq,
        edtInsideOrigFaceSq,
        mergeBox: mergeBox || null,
        options,
      });

      const outRgba = offscreenToRgba(outCanvas, W, H);
      self.postMessage(
        { jobId, ok: true, result: { W, H, outRgba: outRgba.buffer } },
        [outRgba.buffer]
      );
      return;
    }

    if (type === 'step55_details') {
      const { W, H, finalRgba, origRgba, mergeFaceMask, restoreOrigMask, mergeBox, options, metrics } =
        payload;
      const finalCanvas = rgbaToOffscreen(finalRgba, W, H);
      const origCanvas = rgbaToOffscreen(origRgba, W, H);
      const edtToOutsideSq = Geo.computeEDT2DSq(mergeFaceMask, 0, W, H);

      const res = DetailPolish.applyDetailPolish({
        inputFinalCanvas: finalCanvas,
        origImg1Canvas: origCanvas,
        mergeFaceMask,
        edtToOutsideSq,
        mergeBox: mergeBox || null,
        restoreOrigMask: restoreOrigMask || null,
        options,
        metrics: metrics || null,
      });

      const outRgba = offscreenToRgba(res.canvas, W, H);
      self.postMessage(
        {
          jobId,
          ok: true,
          result: { W, H, outRgba: outRgba.buffer, metrics: res.metrics },
        },
        [outRgba.buffer]
      );
      return;
    }

    if (type === 'step6_skin') {
      const {
        W,
        H,
        finalRgba,
        origRgba,
        mergeFaceMask,
        origFaceMask1,
        faceSamples,
        bodySamples,
        options,
        generateMaskPreview,
      } = payload;
      const finalCanvas = rgbaToOffscreen(finalRgba, W, H);
      const origCanvas = rgbaToOffscreen(origRgba, W, H);
      const edtToOutsideSq = Geo.computeEDT2DSq(mergeFaceMask, 0, W, H);

      const res = SkinPost.applySkinPostProcess({
        inputFinalCanvas: finalCanvas,
        origImg1Canvas: origCanvas,
        mergeFaceMask,
        origFaceMask1: origFaceMask1 || null,
        edtToOutsideSq,
        faceSamples: faceSamples || [],
        bodySamples: bodySamples || [],
        options,
        generateMaskPreview: Boolean(generateMaskPreview),
      });

      const outRgba = offscreenToRgba(res.canvas, W, H);
      const transfers = [outRgba.buffer];
      let maskBuf = null;
      if (res.maskPreviewCanvas) {
        const mRgba = offscreenToRgba(res.maskPreviewCanvas, W, H);
        maskBuf = mRgba.buffer;
        transfers.push(maskBuf);
      }

      self.postMessage(
        {
          jobId,
          ok: true,
          result: {
            W,
            H,
            outRgba: outRgba.buffer,
            maskRgba: maskBuf,
            diagnostics: res.diagnostics,
          },
        },
        transfers
      );
      return;
    }

    self.postMessage({ jobId, ok: false, error: `Unknown worker job type: ${type}` });
  } catch (err) {
    self.postMessage({
      jobId,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
