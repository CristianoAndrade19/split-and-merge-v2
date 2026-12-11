// Browser acceptance checks: real originals/proxies, Worker export and editor project UI.
async function runExportRegression() {
  const Ops = SplitMergeImageOps, Export = SplitMergeExport, Storage = SplitMergeStorage;
  const passed = [], report = {};
  const check = (value, label) => { if (!value) throw new Error(label); passed.push(label); };
  const sameBytes = (a, b) => {
    const x = new Uint8Array(a.buffer || a, a.byteOffset || 0, a.byteLength);
    const y = new Uint8Array(b.buffer || b, b.byteOffset || 0, b.byteLength);
    return x.length === y.length && x.every((value, i) => value === y[i]);
  };
  const pixels = canvas => canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, canvas.width, canvas.height).data;
  const expectAbort = async (promise, label) => {
    let error;
    try { const unexpected = await promise; if (unexpected?.getContext) Ops.releaseCanvas(unexpected); }
    catch (caught) { error = caught; }
    check(error?.name === 'AbortError', label);
  };
  const wait = async (predicate, timeout = 20000) => {
    const start = performance.now();
    while (!await predicate()) {
      if (performance.now() - start > timeout) throw new Error('Timed out waiting for export/import UI.');
      await new Promise(resolve => setTimeout(resolve, 30));
    }
  };

  const original = Ops.createCanvas(128, 96), ctx = original.getContext('2d');
  const image = ctx.createImageData(128, 96);
  for (let y = 0; y < 96; y++) for (let x = 0; x < 128; x++) {
    const i = (y * 128 + x) * 4;
    image.data.set([(x * 17 + y * 3) & 255, (x * 5 + y * 11) & 255, (x * 13 + y * 7) & 255, 255], i);
  }
  // One transparent pixel away from regular sampling positions catches sampled-alpha detection.
  image.data.set([0, 0, 0, 0], (37 * 128 + 31) * 4);
  ctx.putImageData(image, 0, 0);
  const originalBlob = await Storage.canvasToBlob(original, 'image/png');
  const originalBytes = await originalBlob.arrayBuffer();
  const loaded = await Ops.loadImageFromBlob(originalBlob, 'original-with-alpha.png', { maxEdge: 32 });
  const proxy = Ops.sourceToCanvas(loaded.img);
  check(loaded.width === 32 && loaded.height === 24 && loaded._origWidth === 128 && loaded._origHeight === 96,
    'editing proxy retains original dimensions');
  check(sameBytes(originalBytes, loaded._originalBytes.data), 'original compressed bytes remain exact after proxy creation');
  check(loaded._diskBytes.type === 'image/png' && pixels(proxy).some((value, i) => i % 4 === 3 && value < 255),
    'isolated transparency survives lossless editing proxy');

  const state = SplitMergeProjectState.createState({});
  Object.assign(state, {
    img1: loaded, img2: loaded, imgRefined: loaded, img1Canvas: proxy,
    faceMask1: Uint8Array.from({ length: 32 * 24 }, (_, i) => Number(i < 32 * 12)),
    rawMask1: null, selection1: null, expandPx: 0, matchImg2Density: false,
    restoreOrigMask: new Uint8Array(32 * 24),
  });
  state.detailPolish.enabled = false;
  state.skinPost.enabled = false;
  const snapshot = Export.capture(state);
  const beforeMask = snapshot.faceMask1[0];
  state.faceMask1[0] = 1 - beforeMask;
  state.finalMerge.radiusPx = 91;
  check(snapshot.faceMask1[0] === beforeMask && snapshot.finalMerge.radiusPx === 28,
    'export snapshot isolates mask and parameter edits');
  state.faceMask1[0] = beforeMask;

  const progress = [];
  let result = await Export.render(snapshot, { stage: 6, onProgress: update => progress.push(update.progress) });
  check(result.width === 128 && result.height === 96, 'export reconstructs original resolution above proxy resolution');
  check(sameBytes(pixels(original), pixels(result)), 'disabled enhancements export exact original pixels through real Worker');
  check(pixels(result)[(37 * 128 + 31) * 4 + 3] === 0, 'original export preserves isolated transparent pixel');
  check(progress[0] > 0 && progress.at(-1) === 1 && progress.every((value, i) => !i || value >= progress[i - 1]),
    'original export reports ordered progress through completion');
  report.original = [result.width, result.height]; report.proxy = [proxy.width, proxy.height];
  Ops.releaseCanvas(result);
  result = await Export.render(snapshot, { maxEdge: 64, stage: 5 });
  check(result.width === 64 && result.height === 48, 'export resolution limit preserves aspect ratio');
  Ops.releaseCanvas(result);
  const binary = Export.resizeMask(new Uint8Array([0, 1, 1, 0]), 2, 2, 8, 8);
  const soft = Export.resizeMask(new Uint8Array([0, 255, 255, 0]), 2, 2, 8, 8, true);
  check(binary.every(value => value === 0 || value === 1) && new Set(soft).size > 2,
    'binary masks stay binary and soft restoration weights interpolate');

  const preCancelled = new AbortController(); preCancelled.abort();
  await expectAbort(Export.render(snapshot, { signal: preCancelled.signal }), 'pre-cancelled export stops');
  const duringStages = new AbortController();
  await expectAbort(Export.render(snapshot, { signal: duringStages.signal,
    onProgress: update => { if (update.progress >= .32) duringStages.abort(); } }), 'export cancels between reconstruction stages');
  const lateCancel = new AbortController();
  const engine = SplitMergeEngine, actualMerge = engine.runStep5MergeAsync;
  let workerReply = null;
  try {
    engine.runStep5MergeAsync = async options => {
      const reply = await actualMerge(options); workerReply = reply?.canvas;
      lateCancel.abort(); return reply;
    };
    await expectAbort(Export.render(snapshot, { signal: lateCancel.signal }), 'export cancels when Worker completes after cancellation');
    check(workerReply && workerReply.width === 0 && workerReply.height === 0,
      'late cancelled Worker result releases its pixel allocation');
  } finally { engine.runStep5MergeAsync = actualMerge; }
  let budgetError = null;
  try { await Export.render({ ...snapshot, img2: { ...loaded, _origWidth: 10000, _origHeight: 10000 } }, { memoryBudget: 64 * 1048576 }); }
  catch (error) { budgetError = error; }
  check(budgetError?.message.includes('resolução menor'), 'memory guard accounts for a large non-base original before decoding');
  Ops.releaseCanvas(original); Ops.releaseCanvas(proxy); loaded.img.src = '';

  // Exercise user-facing controls and the real app save/open closures, without exposing app state.
  const sourceId = localStorage.getItem('sm_active_project_id');
  check(!!sourceId && document.querySelector('.step-btn.active')?.dataset.step === '6', 'real editor fixture is ready at stage 6');
  document.getElementById('btnProjectArchive').click();
  const link = document.getElementById('readyProjectDownload');
  await wait(() => !link.hidden && link.download.endsWith('.smproj') && document.getElementById('processingStatus').hidden);
  const archiveBlob = await fetch(link.href).then(response => response.blob());
  const archived = await SplitMergeProjectArchive.decode(archiveBlob);
  check(archived.metaRecord.id === sourceId && archived.metaRecord.meta.version === 4, 'project toolbar exports current saved editor project');
  check(archived.blobsRecord.img1OriginalBytes?.data.byteLength > 0 && archived.blobsRecord.img2OriginalBytes?.data.byteLength > 0 &&
    archived.blobsRecord.imgRefinedOriginalBytes?.data.byteLength > 0, 'project toolbar archive includes all source originals');
  check(archived.blobsRecord.mask1Data?.data || archived.blobsRecord.mask1Data?.buffer || archived.blobsRecord.mask1Data,
    'project toolbar archive includes editable face mask');

  const transfer = new DataTransfer();
  transfer.items.add(new File([archiveBlob], 'roundtrip.smproj', { type: SplitMergeProjectArchive.MIME }));
  const input = document.getElementById('projectArchiveInput');
  input.files = transfer.files; input.dispatchEvent(new Event('change', { bubbles: true }));
  await wait(() => localStorage.getItem('sm_active_project_id') !== sourceId && document.getElementById('processingStatus').hidden);
  const importedId = localStorage.getItem('sm_active_project_id');
  const imported = await Storage.loadProject(importedId);
  check(importedId && importedId !== sourceId && !!await Storage.loadProject(sourceId), 'editor import opens a new project and retains source project');
  for (const field of ['img1OriginalBytes', 'img2OriginalBytes', 'imgRefinedOriginalBytes']) {
    check(sameBytes(archived.blobsRecord[field].data, imported.blobsRecord[field].data), `editor archive roundtrip preserves ${field}`);
  }
  const dimensions = archived.metaRecord;
  check(sameBytes(Storage.decodeMask(archived.blobsRecord.mask1Data, dimensions.width, dimensions.height),
    Storage.decodeMask(imported.blobsRecord.mask1Data, dimensions.width, dimensions.height)), 'editor archive roundtrip restores exact editable mask');
  const archivedRestore = Storage.decodeMask(archived.blobsRecord.restoreMaskData, dimensions.width, dimensions.height);
  const importedRestore = Storage.decodeMask(imported.blobsRecord.restoreMaskData, dimensions.width, dimensions.height);
  check(archivedRestore && importedRestore && new Set(archivedRestore).size > 2 && sameBytes(archivedRestore, importedRestore),
    'editor archive roundtrip restores exact soft brush weights');
  check(JSON.stringify(imported.metaRecord.meta.finalMerge) === JSON.stringify(archived.metaRecord.meta.finalMerge) &&
    JSON.stringify(imported.metaRecord.meta.skinPost) === JSON.stringify(archived.metaRecord.meta.skinPost) &&
    document.querySelector('.step-btn.active')?.dataset.step === '6', 'editor archive roundtrip restores adjustments and active stage');
  check(!document.querySelector('.app-shell').inert, 'import releases editor interaction lock');
  report.archiveBytes = archiveBlob.size;

  document.getElementById('exportMaxEdge').value = '0';
  document.getElementById('btnExportOriginal').click();
  await wait(() => link.download.endsWith('.png') && document.getElementById('processingStatus').hidden, 30000);
  const png = await fetch(link.href).then(response => response.blob());
  const bitmap = await createImageBitmap(png);
  check(bitmap.width === imported.metaRecord.meta.sourceOriginalSizes.img1.width &&
    bitmap.height === imported.metaRecord.meta.sourceOriginalSizes.img1.height, 'real editor prepares downloadable PNG at retained original resolution');
  bitmap.close();
  check(!document.querySelector('.app-shell').inert, 'PNG export releases editor interaction lock');

  // Hold an in-flight save while a real edit and archive request queue another snapshot.
  document.getElementById('btnViewHistory').click();
  await wait(() => document.getElementById('btnHistSaveNow'));
  const actualThumbnail = Storage.createThumbnailStoredBytes;
  const actualFinalEncoder = Storage.canvasToStoredBytesCached;
  let releaseFirstSave, firstSaveEntered = false, thumbnailCalls = 0, invalidFinalEncodes = 0;
  const firstSaveGate = new Promise(resolve => { releaseFirstSave = resolve; });
  Storage.createThumbnailStoredBytes = async (...args) => {
    const bytes = await actualThumbnail(...args);
    if (++thumbnailCalls === 1) { firstSaveEntered = true; await firstSaveGate; }
    else if (thumbnailCalls === 2) await new Promise(resolve => setTimeout(resolve, 100));
    return bytes;
  };
  Storage.canvasToStoredBytesCached = (...args) => {
    if (!args[0]?.width || !args[0]?.height) invalidFinalEncodes++;
    return actualFinalEncoder(...args);
  };
  try {
    document.getElementById('btnHistSaveNow').click();
    await wait(() => firstSaveEntered);
    document.getElementById('btnViewStudio').click();
    const protection = document.getElementById('chkSkinProtect');
    const expectedProtection = !protection.checked;
    protection.checked = expectedProtection;
    protection.dispatchEvent(new Event('change', { bubbles: true }));
    const previousUrl = link.href;
    document.getElementById('btnProjectArchive').click();
    releaseFirstSave();
    await wait(() => link.href !== previousUrl && link.download.endsWith('.smproj') && document.getElementById('processingStatus').hidden);
    const newestArchive = await SplitMergeProjectArchive.decode(await fetch(link.href).then(response => response.blob()));
    check(thumbnailCalls >= 2 && newestArchive.metaRecord.meta.skinPost.protectFeatures === expectedProtection,
      'archive request waits for all queued snapshots during an overlapping save');
    check(invalidFinalEncodes === 0, 'save skips derived canvases released by an edit during thumbnail encoding');

    // Open another project before the 500 ms autosave timer can persist the next change.
    const nextProtection = !expectedProtection;
    const nextCheckbox = document.getElementById('chkSkinProtect');
    nextCheckbox.checked = nextProtection;
    nextCheckbox.dispatchEvent(new Event('change', { bubbles: true }));
    document.getElementById('btnViewHistory').click();
    await wait(() => document.querySelector(`[data-hist-open="${sourceId}"]`));
    document.querySelector(`[data-hist-open="${sourceId}"]`).click();
    await wait(() => localStorage.getItem('sm_active_project_id') === sourceId && document.getElementById('viewHistory').hidden &&
      !SplitMergeEngine.getEngineStatus().pendingJobs);
    check((await Storage.loadProject(importedId)).metaRecord.meta.skinPost.protectFeatures === nextProtection,
      'opening another project flushes edits before cancelling the autosave timer');
    check((await Storage.loadProject(sourceId)).metaRecord.meta.skinPost.protectFeatures === archived.metaRecord.meta.skinPost.protectFeatures,
      'project switch keeps the destination project parameters intact');
  } finally {
    releaseFirstSave();
    Storage.createThumbnailStoredBytes = actualThumbnail;
    Storage.canvasToStoredBytesCached = actualFinalEncoder;
  }
  return { passed, ...report };
}
