async function runStorageHistoryRegression() {
  const S = SplitMergeStorage;
  const passed = [];
  const check = (value, label) => { if (!value) throw new Error(label); passed.push(label); };
  await new Promise((resolve, reject) => {
    const req = indexedDB.open('SplitMergeStudioDB', 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('settings');
      const projects = req.result.createObjectStore('projects', { keyPath: 'id' });
      projects.createIndex('by_updatedAt', 'updatedAt', { unique: false });
      req.result.createObjectStore('project_blobs', { keyPath: 'id' });
      req.transaction.objectStore('settings').put({ theme: 'obsidian-mono' }, 'app');
    };
    req.onsuccess = () => { req.result.close(); resolve(); };
    req.onerror = () => reject(req.error);
  });
  check((await S.loadSettings({ theme: 'obsidian-cyan' })).theme === 'obsidian-mono',
    'database upgrade preserves existing settings');
  const sameBytes = (a, b) => a.byteLength === b.byteLength && new Uint8Array(a).every((v, i) => v === new Uint8Array(b)[i]);
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 16;
  canvas.getContext('2d').fillRect(0, 0, 16, 16);
  const source = await S.canvasToStoredBytes(canvas);
  const bulk = { data: new Uint8Array(8 * 1024 * 1024).buffer, type: 'application/octet-stream' };
  const mask = Uint8Array.from({ length: 256 }, (_, i) => i);
  const encoded = S.encodeMask(mask, 16, 16, 1);
  check(S.encodeMask(mask, 16, 16, 1) === encoded, 'unchanged mask revision reuses encoded bytes');
  mask[5] = 200;
  const changedMask = S.encodeMask(mask, 16, 16, 2);
  check(changedMask !== encoded && S.decodeMask(changedMask, 16, 16)[5] === 200, 'new mask revision updates exact weights');
  const firstImage = await S.canvasToStoredBytesCached(canvas, 'image/png', .92, 1);
  check(await S.canvasToStoredBytesCached(canvas, 'image/png', .92, 1) === firstImage, 'unchanged output revision skips PNG encoding');
  canvas.getContext('2d').fillStyle = 'red';
  canvas.getContext('2d').fillRect(0, 0, 16, 16);
  check(await S.canvasToStoredBytesCached(canvas, 'image/png', .92, 2) !== firstImage, 'changed output revision reencodes');

  const meta = { id: 'history-test', name: 'Teste ação', width: 16, height: 16, activeStep: 5.5,
    status: 'completed', createdAt: Date.now(), updatedAt: Date.now(),
    meta: { version: 3, marker: 0, sourceOriginalSizes: { img1: { width: 16, height: 16 } },
      selection1: { type: 'auto-face', polygon: [], cutPath: [] } } };
  const fields = { id: meta.id, img1Bytes: source, img1OriginalBytes: { ...source },
    restoreMaskData: changedMask, bulk, finalBytes: source };
  await S.saveProject(meta, fields);
  const initialStats = S.getStorageStats();
  check(initialStats.lastWrittenBytes === bulk.data.byteLength + source.data.byteLength + changedMask.data.byteLength,
    'first save deduplicates source/original/final sharing the same bytes');
  meta.meta.marker = 1;
  await S.saveProject(meta, fields, { checkpoint: true, checkpointLabel: 'marker 1' });
  check(S.getStorageStats().lastWrittenBytes === 0 && S.getStorageStats().lastReusedBytes >= bulk.data.byteLength,
    'parameter-only save rewrites zero binary bytes');
  const record = await S.loadProject(meta.id);
  check(sameBytes(record.blobsRecord.restoreMaskData.data, changedMask.data), 'mask reads exactly from asset references');
  await S.saveProject({ ...record.metaRecord, updatedAt: Date.now() }, record.blobsRecord);
  check(S.getStorageStats().lastWrittenBytes === 0, 'loaded image references are reused on the next save');
  const recover = (await S.listCheckpoints(meta.id)).find((p) => p.label === 'marker 1');
  meta.meta.marker = 2;
  await S.saveProject(meta, fields, { checkpoint: true, checkpointLabel: 'marker 2' });
  await S.restoreCheckpoint(meta.id, recover.id);
  check((await S.loadProject(meta.id)).metaRecord.meta.marker === 1, 'checkpoint restores previous parameters');
  check((await S.listCheckpoints(meta.id)).some((p) => p.label === 'Antes da recuperação'), 'recovery preserves the state being replaced');
  for (let i = 0; i < 9; i++) {
    meta.meta.marker = i + 10;
    await S.saveProject(meta, fields, { checkpoint: true, checkpointLabel: `edit ${i}` });
  }
  const checkpoints = await S.listCheckpoints(meta.id);
  check(checkpoints.length === 6, 'checkpoint count is bounded');
  check(checkpoints[0].label === 'edit 8', 'checkpoint order remains stable for rapid saves');

  const db = await S.openDB();
  const readStore = (store, method, key) => new Promise((resolve, reject) => {
    const tx = db.transaction(store, 'readonly'), req = tx.objectStore(store)[method](key);
    req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
  });
  const manifest = await readStore('project_blobs', 'get', meta.id);
  check(manifest._storageVersion === 2 && !manifest.img1Bytes && manifest.fields.img1Bytes.assetId,
    'manifest contains references rather than repeated image payloads');
  const assetCount = await readStore('project_assets', 'count');
  check(assetCount === 3, 'checkpoints share immutable assets without duplicating originals');

  const originalPut = IDBObjectStore.prototype.put;
  let quotaInjected = false;
  IDBObjectStore.prototype.put = function (...args) {
    if (this.name === 'project_assets' && !quotaInjected) {
      quotaInjected = true;
      throw new DOMException('Synthetic quota pressure', 'QuotaExceededError');
    }
    return originalPut.apply(this, args);
  };
  try {
    await S.saveProject(meta, { ...fields, quotaFixture: { data: Uint8Array.of(1, 2, 3).buffer, type: 'application/octet-stream' } });
  } finally { IDBObjectStore.prototype.put = originalPut; }
  check(quotaInjected && S.getStorageStats().quotaRecoveries === 1,
    'quota pressure prunes historical assets and retries an atomic save');
  check((await S.loadProject(meta.id)).blobsRecord.bulk.data.byteLength === bulk.data.byteLength,
    'quota recovery preserves all current source bytes');

  const exported = await S.exportProject(meta.id);
  const progress = [];
  const imported = await S.importProject(exported, { onProgress: (p) => progress.push(p) });
  check(imported.id !== meta.id, 'import creates a separate project instead of overwriting');
  const importedRecord = await S.loadProject(imported.id);
  check(sameBytes(importedRecord.blobsRecord.img1OriginalBytes.data, source.data), 'portable project preserves original source bytes');
  check(sameBytes(importedRecord.blobsRecord.restoreMaskData.data, changedMask.data), 'portable project preserves soft masks');
  check(importedRecord.metaRecord.meta.marker === 18, 'portable project preserves parameters');
  check(progress.length && progress.at(-1).completed === progress.at(-1).total, 'archive progress reaches complete payload');
  const broken = new Uint8Array(await exported.arrayBuffer());
  broken[broken.length - 1] ^= 1;
  let rejected = false;
  try { await S.importProject(new Blob([broken])); } catch (_) { rejected = true; }
  check(rejected && (await S.listProjects()).length === 2, 'corrupt archive leaves saved projects untouched');
  const wrongOriginalSize = await SplitMergeProjectArchive.decode(exported);
  wrongOriginalSize.metaRecord.meta.sourceOriginalSizes.img1.width = 32;
  rejected = false;
  try { await S.importProject(await SplitMergeProjectArchive.encode(wrongOriginalSize)); } catch (_) { rejected = true; }
  check(rejected && (await S.listProjects()).length === 2,
    'original dimensions are checked against image bytes even when payloads are shared');

  // Directly insert the old database record shape, then migrate it through normal save.
  const legacyMeta = { ...meta, id: 'legacy', meta: { version: 2 } };
  const legacyFields = { id: 'legacy', img1Blob: new Blob([source.data], { type: source.type }), mask1Bytes: source };
  await new Promise((resolve, reject) => {
    const tx = db.transaction(['projects', 'project_blobs'], 'readwrite');
    tx.objectStore('projects').put(legacyMeta);tx.objectStore('project_blobs').put(legacyFields);
    tx.oncomplete = resolve;tx.onabort = () => reject(tx.error);
  });
  const legacy = await S.loadProject('legacy');
  check(legacy.blobsRecord.img1Blob instanceof Blob, 'legacy inline Blob records remain readable');
  await S.saveProject(legacy.metaRecord, legacy.blobsRecord);
  check((await readStore('project_blobs', 'get', 'legacy'))._storageVersion === 2, 'legacy records migrate atomically on save');
  check((await S.loadProject('legacy')).blobsRecord.img1Blob.data instanceof ArrayBuffer, 'legacy images are converted to durable bytes');
  await S.deleteProject('legacy');
  check(await S.loadProject('legacy') === null && (await S.listCheckpoints('legacy')).length === 0,
    'delete removes project and recovery points');
  const recoveryMeta = { ...meta, id: 'missing-current-asset', meta: { version: 3 } };
  await S.saveProject(recoveryMeta, { id: recoveryMeta.id, img1Bytes: source }, { checkpoint: true });
  const healthy = (await S.listCheckpoints(recoveryMeta.id))[0];
  await S.saveProject(recoveryMeta, { id: recoveryMeta.id, img1Bytes: source,
    extra: { data: Uint8Array.of(1, 2).buffer, type: 'application/octet-stream' } }, { checkpoint: true });
  const damaged = await readStore('project_blobs', 'get', recoveryMeta.id);
  await new Promise((resolve, reject) => {
    const tx = db.transaction('project_assets', 'readwrite');
    tx.objectStore('project_assets').delete(damaged.fields.extra.assetId);
    tx.oncomplete = resolve;tx.onabort = () => reject(tx.error);
  });
  await S.restoreCheckpoint(recoveryMeta.id, healthy.id);
  check(!(await S.loadProject(recoveryMeta.id)).blobsRecord.extra,
    'healthy checkpoint restores even when a current asset is missing');
  const budgetMeta = { ...meta, id: 'history-budget', meta: { version: 3 } };
  for (let i = 0; i < 3; i++) {
    await S.saveProject(budgetMeta, { id: budgetMeta.id, img1Bytes: source,
      historyFixture: { data: new ArrayBuffer(35 * 1024 * 1024), type: 'application/octet-stream' } },
    { checkpoint: true });
  }
  check((await S.listCheckpoints(budgetMeta.id)).length === 2,
    'historical-only assets respect the 64 MiB budget');
  check((await S.loadProject(budgetMeta.id)).blobsRecord.historyFixture.data.byteLength === 35 * 1024 * 1024,
    'history budget never deletes the current input');
  await S.clearAllProjects();
  check((await S.listProjects()).length === 0 && await readStore('project_assets', 'count') === 0 &&
    await readStore('project_checkpoints', 'count') === 0, 'clear removes manifests and orphan assets');
  canvas.width = canvas.height = 0;
  return { passed: passed.length, checks: passed, initialWrittenBytes: initialStats.lastWrittenBytes,
    unchangedWrittenBytes: 0, bulkBytesAvoidedPerSave: bulk.data.byteLength };
}
