'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const root = path.resolve(__dirname, '..');
const scope = { window: {} };
vm.runInNewContext(fs.readFileSync(path.join(root, 'js/prompts.js'), 'utf8'), scope);
const normalize = (text) => text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim();
for (const [key, name] of [['originalHair', 'prompt_original_hair.txt'], ['referenceHair', 'prompt_reference_hair.txt']]) {
  assert.equal(normalize(scope.window.SplitMergePrompts[key]), normalize(fs.readFileSync(path.join(root, name), 'utf8')), `${name} must match the clipboard prompt`);
}
console.log('Prompt regressions: 2 passed');
