'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const path = require('node:path');
const fs = require('node:fs');
const env = vm.createContext({ Float32Array, Float64Array, Uint8Array, Uint8ClampedArray, Int32Array });
env.self = env;
for (const name of ['geometry', 'skinMatch', 'skinTransition']) {
  vm.runInContext(fs.readFileSync(path.join(__dirname, '../js/' + name + '.js'), 'utf8'), env);
}
const transition = env.SplitMergeSkinTransition;
const w = 240, h = 192;
const curved = x => Math.round(130 + 9 * Math.cos(x / 30));
const get = (rgba, x, y) => Array.from(rgba.subarray((y * w + x) * 4, (y * w + x) * 4 + 3));
function fixture(face, body, cut = curved) {
  const src = new Uint8ClampedArray(w * h * 4), ref = new Uint8ClampedArray(src.length);
  const mask = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const x = i % w, y = Math.floor(i / w);
    mask[i] = y < cut(x) ? 1 : 0;
    src.set(face, i * 4); ref.set(body, i * 4);
    src[i * 4 + 3] = ref[i * 4 + 3] = 255;
  }
  return { src, ref, mask, edt: env.SplitMergeGeometry.computeEDT2DSq(mask, 0, w, h) };
}
function render(f, mode = 'auto') {
  const out = f.src.slice();
  transition.apply(out, f.ref, f.mask, w, h, f.edt, mode);
  return out;
}
const gap = (a, b) => Math.max(...a.map((v, i) => Math.abs(v - b[i])));

// Swatches for coverage only. Monk Skin Tone Scale, Ellis Monk (2019),
// https://skintone.google/ CC BY 4.0. The algorithm does not use this palette.
const tones = 'f6ede4 f3e7db f7ead0 eadaba d7bd96 a07e56 825c43 604134 3a312a 292420'
  .split(' ').map(hex => hex.match(/../g).map(channel => parseInt(channel, 16)));
test('curved cuts across all ten tones, both lighter and darker targets', () => {
  for (const face of tones) for (const body of tones) {
    const f = fixture(face, body);
    const out = render(f);
    for (let x = 0; x < w; x += 9) {
      const y = curved(x) - 1;
      const residual = gap(get(out, x, y), body);
      assert.ok(residual <= Math.max(3, gap(face, body) * .13), JSON.stringify({ face, body, residual }));
      assert.deepEqual(get(out, x, y - 50), face, 'face core stays unchanged');
      assert.deepEqual(get(out, x, y + 1), face, 'the pass never writes outside the face mask');
    }
  }
});
test('no new hard edge inside the band, with a smooth ramp to both endpoints', () => {
  for (const [face, body] of [[tones[0], tones[9]], [tones[9], tones[0]]]) {
    const f = fixture(face, body, () => 120), out = render(f);
    let previous = body;
    for (let y = 119; y > 70; y--) {
      const pixel = get(out, 120, y);
      assert.ok(gap(pixel, previous) <= 11);
      assert.ok(gap(pixel, face) <= gap(previous, face) + 1);
      previous = pixel;
    }
    assert.deepEqual(previous, face);
  }
});
test('opposite local lighting changes are solved separately and fine texture survives', () => {
  const f = fixture([158, 114, 85], [158, 114, 85], () => 120);
  for (let i = 0; i < w * h; i++) {
    const d = i % w < 120 ? 49 : -37;
    for (let c = 0; c < 3; c++) {
      f.src[i * 4 + c] += i % 2 ? 3 : -3;
      f.ref[i * 4 + c] += d + (i % 2 ? 3 : -3);
    }
  }
  const out = render(f);
  for (const x of [40, 200]) {
    assert.ok(gap(get(out, x, 119), get(f.ref, x, 120)) <= 3);
    assert.ok(get(out, x + 1, 114)[1] - get(out, x, 114)[1] >= 4);
  }
});
test('neutral hair, blue fabric, saturated lipstick and transparent pixels remain intact', () => {
  const f = fixture([172, 116, 96], [220, 172, 140], () => 120);
  const guards = [[22, 22, 22, 255], [38, 70, 165, 255], [203, 18, 60, 255], [170, 110, 91, 0], [170, 110, 91, 115]];
  guards.forEach((color, x) => f.src.set(color, (w * 117 + 80 + x) * 4));
  const before = f.src.slice(), untouchedBody = f.ref.slice(), untouchedMask = f.mask.slice();
  const out = render(f);
  guards.forEach((color, x) => assert.deepEqual(Array.from(out.subarray((w * 117 + 80 + x) * 4, (w * 117 + 81 + x) * 4)), color));
  assert.deepEqual(f.ref, untouchedBody);
  assert.deepEqual(f.mask, untouchedMask);
  assert.ok(out.every((v, i) => i % 4 !== 3 || before[i] === v));
  assert.notDeepEqual(get(out, 120, 119), get(before, 120, 119));
});
test('missing sides, transparent padding and no matching material never tint the face', () => {
  const f = fixture(tones[6], tones[2]);
  const orig = f.mask.slice();
  for (const bit of [0, 1]) {
    f.mask.fill(bit);
    assert.deepEqual(render(f), f.src);
  }
  f.mask.set(orig);
  for (let i = 3; i < f.ref.length; i += 4) f.ref[i] = 0;
  assert.deepEqual(render(f), f.src);
  const clothed = fixture(tones[5], [24, 74, 180]);
  assert.deepEqual(render(clothed), clothed.src);
});
test('transparent cutouts work without relying on hidden colors or overlapping images', () => {
  const f = fixture(tones[5], tones[2]);
  for (let i = 0; i < f.mask.length; i++) {
    if (f.mask[i]) f.ref[i * 4 + 3] = 0;
    else f.src[i * 4 + 3] = 0;
  }
  assert.ok(gap(get(render(f), 118, curved(118) - 1), tones[2]) <= 2);
});
test('the same photograph on both sides preserves the original shadow across a cut', () => {
  const f = fixture(tones[4], tones[4]);
  for (let i = 0; i < f.mask.length; i++) {
    for (let c = 0; c < 3; c++) f.src[i * 4 + c] -= f.mask[i] ? 32 : 0;
  }
  f.ref.set(f.src);
  assert.deepEqual(render(f), f.src);
});
test('off is pixel-exact and width modes do not stack adjustments', () => {
  const f = fixture(tones[3], tones[8], () => 120), before = f.src.slice();
  const narrow = render(f, 'narrow'), auto = render(f), wide = render(f, 'wide');
  const at = img => get(img, 120, 100)[1];
  assert.ok(at(narrow) > at(auto) && at(auto) > at(wide));
  assert.deepEqual(render(f, 'off'), before);
  assert.deepEqual(render(f), auto);
  assert.deepEqual(f.src, before);
});
