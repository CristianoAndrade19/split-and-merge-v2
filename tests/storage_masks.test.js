// Run: node tests/storage_masks.test.js
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
global.window = {};
vm.runInThisContext(fs.readFileSync(path.join(__dirname, '../js/storage.js'), 'utf8'));
const { encodeMask, decodeMask } = window.SplitMergeStorage;
let seed = 731;
const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
let count = 0;
for (let sample = 0; sample < 200; sample++) {
  const w = 1 + random() % 91;
  const h = 1 + random() % 73;
  const input = Uint8Array.from({ length: w * h }, (_, i) =>
    sample % 3 === 0 ? random() % 256 : sample % 3 === 1 ? (i > w * h / 2 ? 1 : 0) : 0);
  const expected = input.slice();
  const encoded = encodeMask(input, w, h);
  assert.ok(encoded.data.byteLength <= input.length);
  input.fill(77); // Stored snapshots must not alias the editable mask.
  const decoded = decodeMask(encoded, w, h);
  assert.deepEqual(decoded, expected);
  decoded.fill(123);
  assert.deepEqual(decodeMask(encoded, w, h), expected);
  count++;
}
const soft = Uint8Array.from({ length: 256 }, (_, i) => i);
assert.deepEqual(decodeMask(encodeMask(soft, 16, 16), 16, 16), soft);
const solid = encodeMask(new Uint8Array(1024 * 1024), 1024, 1024);
assert.equal(solid.data.byteLength, 5);
assert.throws(() => decodeMask(solid, 512, 2048), /dimensões/);
assert.throws(() => encodeMask(new Uint8Array(2), 1, 3), /Dimensões/);
for (const record of [
  { encoding: 'u8', data: new ArrayBuffer(1) },
  { encoding: 'unknown', data: new ArrayBuffer(6) },
  { encoding: 'rle-u8', data: new ArrayBuffer(4) },
  { encoding: 'rle-u8', data: new ArrayBuffer(5) },
  { encoding: 'rle-u8', data: Uint8Array.of(7, 0, 0, 0, 255).buffer },
  { encoding: 'rle-u8', data: Uint8Array.of(1, 0, 0, 0, 255).buffer },
]) assert.throws(() => decodeMask({ width: 3, height: 2, ...record }, 3, 2));
assert.equal(encodeMask(null, 10, 10), null);
assert.equal(decodeMask(null, 10, 10), null);
console.log(`PASS: ${count} mask round trips, all 256 restore weights, snapshot isolation, compression and corruption checks.`);
