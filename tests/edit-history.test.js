const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const context = vm.createContext({ Uint8Array });
context.window = context;
for (const name of ['editHistory', 'projectState']) vm.runInContext(fs.readFileSync(path.join(__dirname, `../js/${name}.js`), 'utf8'), context);
const create = context.SplitMergeEditHistory.createHistory;
const meta = { exists: true, selection: { polygon: [{ x: 1, y: 2 }] } };

test('local strokes store touched tiles, undo and redo exact soft weights', () => {
  const h = create(), width = 2048, height = 1440, mask = new Uint8Array(width * height);
  h.begin('restore', mask, width, height, meta, 'paint');
  h.capture(61, 61, 67, 67); h.capture(61, 61, 67, 67);
  for (let y = 61; y <= 67; y++) for (let x = 61; x <= 67; x++) mask[y * width + x] = x + y;
  const expected = mask.slice();
  assert.equal(h.commit(meta), true);
  assert.ok(h.status().bytes < 34000, 'four touched tiles, not the full image');
  h.undo(() => mask); assert.ok(mask.every(value => value === 0));
  h.redo(() => mask); assert.deepEqual(mask, expected);
});

test('metadata is isolated and changes without pixel edits are reversible', () => {
  const h = create(), mask = new Uint8Array(16), before = structuredClone(meta), after = structuredClone(meta);
  after.selection.polygon[0].x = 9;
  assert.equal(h.record('mask', mask, mask, 4, 4, before, after, 'invert'), true);
  before.selection.polygon[0].x = 500; after.selection.polygon[0].x = 600;
  assert.equal(h.undo(() => mask).meta.selection.polygon[0].x, 1);
  assert.equal(h.redo(() => mask).meta.selection.polygon[0].x, 9);
});

test('non-square edge tiles and clipped brushes restore exactly', () => {
  const h = create(), mask = new Uint8Array(71 * 69);
  h.begin('mask', mask, 71, 69, meta, 'edge'); h.capture(65, 65, 1000, 1000);
  mask[mask.length - 1] = 255; h.commit(meta);
  h.undo(() => mask); assert.equal(mask.at(-1), 0);
  h.redo(() => mask); assert.equal(mask.at(-1), 255);
});

test('clear, undo and redo preserve sparse masks', () => {
  const h = create(), original = new Uint8Array(128 * 128); original[20] = 83; original[10001] = 255;
  h.record('mask', original, null, 128, 128, { exists: true }, { exists: false }, 'clear');
  const restored = new Uint8Array(original.length);
  assert.equal(h.undo(() => restored).meta.exists, true); assert.deepEqual(restored, original);
  assert.equal(h.redo(() => restored).meta.exists, false); assert.ok(restored.every(value => value === 0));
});

test('a new edit discards redo and history obeys count and memory budgets', () => {
  const h = create({ maxEntries: 3, maxBytes: 20000 }), mask = new Uint8Array(64 * 64);
  const stroke = value => { h.begin('mask', mask, 64, 64, {}, 'paint'); h.capture(0, 0, 1, 1); mask[0] = value; h.commit({}); };
  stroke(1); stroke(2); h.undo(() => mask); stroke(3); assert.equal(h.status().redo, 0);
  for (let i = 4; i < 12; i++) stroke(i);
  assert.ok(h.status().bytes <= 20000); assert.ok(h.status().undo <= 3);
  h.clear(); assert.equal(h.status().bytes, 0); assert.equal(h.undo(() => mask), null);
});

test('no-op and cancelled strokes do not consume undo entries', () => {
  const h = create(), mask = new Uint8Array(16);
  h.begin('mask', mask, 4, 4, {}, 'noop'); h.capture(0, 0, 3, 3); assert.equal(h.commit({}), false);
  h.begin('mask', mask, 4, 4, {}, 'cancel'); h.capture(0, 0, 3, 3); h.cancel(); assert.equal(h.commit({}), false);
  assert.equal(h.status().undo, 0);
});

test('wrong document dimensions never consume or apply undo', () => {
  const h = create(), mask = new Uint8Array(16);
  h.begin('mask', mask, 4, 4, {}, 'paint'); h.capture(0, 0, 3, 3); mask[0] = 1; h.commit({});
  assert.equal(h.undo(() => new Uint8Array(12)), null); assert.equal(h.status().undo, 1);
});

test('pipeline invalidation cancels only downstream jobs and advances revisions', () => {
  const stages = [], pipeline = context.SplitMergeProjectState.createPipeline({ bumpStageSeq: stage => stages.push(stage) });
  pipeline.invalidate(5.5, false);
  assert.deepEqual(stages, [5.5, 6]); assert.equal(pipeline.dirty[5], false);
  assert.equal(pipeline.revisions[5.5], 1); assert.equal(pipeline.revision, 1);
  pipeline.invalidate(2); assert.equal(pipeline.dirty[2], true); assert.equal(pipeline.dirty.step3RebuildBase, true);
});
