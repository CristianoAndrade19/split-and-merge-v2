const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const context = vm.createContext({ Uint8Array, Uint8ClampedArray, Float32Array, Float64Array, Int32Array });
context.self = context;
vm.runInContext(fs.readFileSync(path.join(__dirname, '../js/skinMatch.js'), 'utf8'), context);
const extract = context.SplitMergeSkinPost.extractSkinDistribution;
function fixture() {
  const width = 20, height = 20, rgba = new Uint8ClampedArray(width * height * 4), mask = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    const i = y * width + x;
    rgba.set(x < 5 ? [180, 120, 80, 255] : [255, 15, 20, 255], i * 4);
    mask[i] = x < 5 ? 1 : 0;
  }
  return { width, height, rgba, mask };
}
test('manual skin samples remain in the selected face/body region', () => {
  const f = fixture();
  const d = extract(f.rgba, f.mask, [{ x: 4, y: 10 }], f.width, f.height);
  assert.equal(d.valid, true);
  assert.deepEqual([...d.meanRgb], [180, 120, 80]);
  assert.ok([...d.indices].every(i => f.mask[i] === 1));
});
test('overlapping manual patches do not overweight duplicate pixels', () => {
  const f = fixture();
  const one = extract(f.rgba, f.mask, [{ x: 4, y: 10 }], f.width, f.height);
  const duplicate = extract(f.rgba, f.mask, [{ x: 4, y: 10 }, { x: 4, y: 10 }], f.width, f.height);
  assert.equal(duplicate.indices.length, one.indices.length);
  assert.deepEqual([...duplicate.meanRgb], [...one.meanRgb]);
});
test('invalid coordinates and transparent sample pixels are ignored', () => {
  const f = fixture();
  f.rgba[(10 * f.width + 4) * 4 + 3] = 0;
  const d = extract(f.rgba, f.mask, [{ x: NaN, y: 3 }, { x: Infinity, y: 0 }, { x: 4, y: 10 }], f.width, f.height);
  assert.ok(![...d.indices].includes(10 * f.width + 4));
  assert.ok([...d.indices].every(i => f.mask[i] === 1 && f.rgba[i * 4 + 3] >= 128));
});
