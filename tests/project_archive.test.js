const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
global.window = {};
vm.runInThisContext(fs.readFileSync(path.join(__dirname, '../js/projectArchive.js'), 'utf8'));
const Archive = window.SplitMergeProjectArchive;
const base = () => ({
  metaRecord: { id: 'old-id', name: 'Teste ação', activeStep: 5.5, width: 16, height: 16,
    createdAt: 1, updatedAt: 2, meta: { version: 3, sourceOriginalSizes: { img1: { width: 32, height: 32 } },
      selection1: { type: 'auto-face', polygon: [], cutPath: [] }, finalMerge: { mode: 'multiband', radiusPx: 26 },
      detailPolish: { grainStrength: 22 }, skinPost: { method: 'oklab_ot', strength: 1 } } },
  blobsRecord: { id: 'old-id', img1Bytes: { data: Uint8Array.of(137, 80, 78, 71).buffer, type: 'image/png' },
    restoreMaskData: { width: 16, height: 16, encoding: 'u8', data: Uint8Array.from({ length: 256 }, (_, i) => i).buffer } },
});

test('binary archive round trip preserves metadata, all soft mask values and original bytes', async () => {
  const record = base();
  record.blobsRecord.img1OriginalBytes = { data: Uint8Array.of(9, 2, 7, 255).buffer, type: 'image/jpeg' };
  const file = await Archive.encode(record);
  assert.equal(file.type, Archive.MIME);
  const decoded = await Archive.decode(file);
  assert.deepEqual(decoded, record);
  assert.ok(file.size < 3000, 'no base64 expansion or RGBA mask allocation');
});

test('stage 3 transition widths survive project export and unknown modes are rejected', async () => {
  const record = base();
  for (const mode of ['auto', 'narrow', 'wide', 'off']) {
    record.metaRecord.meta.skinTransition = mode;
    const decoded = await Archive.decode(await Archive.encode(record));
    assert.equal(decoded.metaRecord.meta.skinTransition, mode);
  }
  record.metaRecord.meta.skinTransition = 'invalid';
  await assert.rejects(Archive.encode(record), /transição de pele/);
});

test('legacy Blob payloads and shared buffers round trip', async () => {
  const record = base();
  record.metaRecord.meta.version = 2;
  record.blobsRecord.img1Blob = new Blob(['pixels'], { type: 'image/png' });
  record.blobsRecord.img2Bytes = record.blobsRecord.img1Bytes;
  const decoded = await Archive.decode(await Archive.encode(record));
  assert.equal(await decoded.blobsRecord.img1Blob.text(), 'pixels');
  assert.equal(decoded.blobsRecord.img1Blob.type, 'image/png');
  assert.equal(decoded.blobsRecord.img1Bytes.data, decoded.blobsRecord.img2Bytes.data);
});

test('truncation, payload corruption, unknown formats and trailing data are rejected', async () => {
  const blob = await Archive.encode(base());
  const bytes = new Uint8Array(await blob.arrayBuffer());
  await assert.rejects(Archive.decode(new Blob([bytes.slice(0, -1)])), /inválido/);
  bytes[bytes.length - 1] ^= 1;
  await assert.rejects(Archive.decode(new Blob([bytes])), /corrompido/);
  await assert.rejects(Archive.decode(new Blob(['not a project file'])), /não é/);
  await assert.rejects(Archive.decode(new Blob([blob, 'extra'])), /adicionais/);
});

test('invalid dimensions, unsafe parameter ranges and prototype keys are rejected', async () => {
  let record = base();
  record.metaRecord.width = 1e9;
  await assert.rejects(Archive.encode(record), /Dimensões/);
  record = base();
  record.metaRecord.meta.finalMerge.radiusPx = 1e10;
  await assert.rejects(Archive.encode(record), /limite/);
  record = base();
  record.metaRecord.meta = JSON.parse('{"version":3,"__proto__":{"polluted":true}}');
  await assert.rejects(Archive.encode(record), /Chave/);
  record = base();
  record.metaRecord.meta.version = 99;
  await assert.rejects(Archive.encode(record), /mais recente/);
  record = base();
  record.metaRecord.meta.sourceOriginalSizes.img1.width = 1e9;
  await assert.rejects(Archive.encode(record), /originais/);
  record.metaRecord.meta.sourceOriginalSizes = 'invalid';
  await assert.rejects(Archive.encode(record), /originais/);
});

test('cancelled export/import do not finish and progress reports payload bytes', async () => {
  const record = base();
  record.blobsRecord.extra = { data: new Uint8Array(2 * 1024 * 1024).buffer, type: 'application/octet-stream' };
  const progress = [];
  const file = await Archive.encode(record, { onProgress: (p) => progress.push(p) });
  assert.equal(progress.at(-1).completed, progress.at(-1).total);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(Archive.encode(record, { signal: controller.signal }), { name: 'AbortError' });
  await assert.rejects(Archive.decode(file, { signal: controller.signal }), { name: 'AbortError' });
});
