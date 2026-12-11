// Local MediaPipe inference stays off the UI thread, including first-use GPU compilation.
const vendor = new URL('../assets/vendor/', self.location.href).href;
let backend = null;
let model = null;
let modelKind = '';
let delegate = '';
let queue = Promise.resolve();

async function ensureModel(kind) {
  if (!backend) {
    const vision = await import(vendor + 'mediapipe-0.10.18/vision_bundle.mjs');
    backend = { vision, fileset: await vision.FilesetResolver.forVisionTasks(vendor + 'mediapipe-0.10.18/wasm') };
  }
  if (model && modelKind === kind) return false;
  if (model) model.close();
  model = null;
  modelKind = '';
  const factory = kind === 'segment' ? backend.vision.ImageSegmenter : backend.vision.FaceLandmarker;
  const options = kind === 'segment'
    ? { runningMode: 'IMAGE', outputCategoryMask: true, outputConfidenceMasks: false }
    : { runningMode: 'IMAGE', numFaces: 1, outputFacialTransformationMatrixes: true };
  const modelAssetPath = vendor + (kind === 'segment'
    ? 'models/selfie_multiclass_256x256-float32-v1.tflite' : 'models/face_landmarker-float16-v1.task');
  try {
    model = await factory.createFromOptions(backend.fileset, { ...options, baseOptions: { modelAssetPath, delegate: 'GPU' } });
    delegate = 'GPU';
  } catch (_) {
    model = await factory.createFromOptions(backend.fileset, { ...options, baseOptions: { modelAssetPath, delegate: 'CPU' } });
    delegate = 'CPU';
  }
  modelKind = kind;
  return true;
}

async function run(message) {
  const { id, kind, pixels, width, height } = message;
  let canvas = null;
  try {
    if (!['segment', 'landmark'].includes(kind) || !Number.isInteger(width) || !Number.isInteger(height) ||
      width < 1 || height < 1 || width > 512 || height > 512 || !(pixels instanceof ArrayBuffer) || pixels.byteLength !== width * height * 4) {
      throw new Error('Entrada inválida para detector.');
    }
    self.postMessage({ id, progress: 'Preparando modelo local em segundo plano...' });
    const createdModel = await ensureModel(kind);
    canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas do detector indisponível.');
    context.putImageData(new ImageData(new Uint8ClampedArray(pixels), width, height), 0, 0);
    self.postMessage({ id, progress: 'Analisando imagem em segundo plano...' });
    const start = performance.now();
    let result;
    const transfers = [];
    if (kind === 'segment') {
      let nativeResult = null;
      try {
        nativeResult = model.segment(canvas);
        const mask = nativeResult.categoryMask;
        if (!mask) throw new Error('Máscara não retornada pelo modelo.');
        const categories = new Uint8Array(mask.getAsUint8Array());
        result = { categories, width: mask.width || width, height: mask.height || height,
          labels: model.getLabels(), qualityScores: Array.from(nativeResult.qualityScores || []) };
        transfers.push(categories.buffer);
      } finally {
        if (nativeResult?.close) nativeResult.close();
        else nativeResult?.categoryMask?.close();
      }
    } else result = model.detect(canvas);
    self.postMessage({ id, ok: true, result, createdModel, elapsedMs: Math.round(performance.now() - start), delegate }, transfers);
  } catch (error) {
    try { model?.close(); } catch (_) {}
    model = null;
    modelKind = '';
    self.postMessage({ id, ok: false, error: String(error?.message || error) });
  } finally {
    if (canvas) canvas.width = canvas.height = 0;
  }
}

self.onmessage = (event) => {
  queue = queue.then(() => run(event.data), () => run(event.data));
};
