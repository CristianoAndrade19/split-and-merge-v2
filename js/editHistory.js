// Bounded undo/redo for masks. Brush transactions copy only touched 64px tiles.
(function (global) {
  'use strict';
  const TILE = 64;
  const clone = value => value == null ? value : JSON.parse(JSON.stringify(value));
  function createHistory({ maxBytes = 24 * 1024 * 1024, maxEntries = 60 } = {}) {
    const undoStack = [], redoStack = [];
    let pending = null, bytes = 0;
    function begin(key, mask, width, height, meta, label) {
      pending = { key, mask, width, height, before: clone(meta), label, tiles: new Map() };
    }
    function capture(x0, y0, x1, y1) {
      if (!pending) return;
      const { mask, width, height, tiles } = pending;
      x0 = Math.max(0, Math.floor(x0 / TILE)); y0 = Math.max(0, Math.floor(y0 / TILE));
      x1 = Math.min(Math.ceil(width / TILE) - 1, Math.floor(x1 / TILE));
      y1 = Math.min(Math.ceil(height / TILE) - 1, Math.floor(y1 / TILE));
      for (let ty = y0; ty <= y1; ty++) for (let tx = x0; tx <= x1; tx++) {
        const id = ty * Math.ceil(width / TILE) + tx;
        if (tiles.has(id)) continue;
        const x = tx * TILE, y = ty * TILE, w = Math.min(TILE, width - x), h = Math.min(TILE, height - y);
        const before = new Uint8Array(w * h);
        for (let row = 0; row < h; row++) before.set(mask.subarray((y + row) * width + x, (y + row) * width + x + w), row * w);
        tiles.set(id, { x, y, w, h, before });
      }
    }
    function push(entry) {
      for (const old of redoStack) bytes -= old.bytes;
      redoStack.length = 0;
      entry.bytes = entry.tiles.reduce((n, tile) => n + tile.before.byteLength + tile.after.byteLength, 0) +
        JSON.stringify(entry.before).length * 2 + JSON.stringify(entry.after).length * 2;
      undoStack.push(entry); bytes += entry.bytes;
      while (undoStack.length && (bytes > maxBytes || undoStack.length > maxEntries)) bytes -= undoStack.shift().bytes;
      return undoStack.includes(entry);
    }
    function commit(meta) {
      if (!pending) return false;
      const p = pending; pending = null;
      const tiles = [];
      for (const tile of p.tiles.values()) {
        const after = new Uint8Array(tile.before.length);
        let changed = false;
        for (let row = 0; row < tile.h; row++) {
          const start = (tile.y + row) * p.width + tile.x;
          after.set(p.mask.subarray(start, start + tile.w), row * tile.w);
        }
        for (let i = 0; i < after.length; i++) if (after[i] !== tile.before[i]) { changed = true; break; }
        if (changed) tiles.push({ ...tile, after });
      }
      if (!tiles.length && JSON.stringify(p.before) === JSON.stringify(meta)) return false;
      return push({ key: p.key, width: p.width, height: p.height, label: p.label, before: p.before, after: clone(meta), tiles });
    }
    function record(key, beforeMask, afterMask, width, height, beforeMeta, afterMeta, label) {
      const mask = beforeMask || new Uint8Array(width * height);
      begin(key, mask, width, height, beforeMeta, label);
      capture(0, 0, width - 1, height - 1);
      pending.mask = afterMask || new Uint8Array(width * height);
      return commit(afterMeta);
    }
    function apply(direction, getMask) {
      const from = direction === 'undo' ? undoStack : redoStack;
      const to = direction === 'undo' ? redoStack : undoStack;
      const entry = from[from.length - 1];
      if (!entry) return null;
      const mask = getMask(entry);
      if (!mask || mask.length !== entry.width * entry.height) return null;
      from.pop(); to.push(entry);
      for (const tile of entry.tiles) {
        const data = direction === 'undo' ? tile.before : tile.after;
        for (let row = 0; row < tile.h; row++) mask.set(data.subarray(row * tile.w, (row + 1) * tile.w), (tile.y + row) * entry.width + tile.x);
      }
      return { ...entry, meta: clone(direction === 'undo' ? entry.before : entry.after) };
    }
    function clear() { undoStack.length = redoStack.length = 0; pending = null; bytes = 0; }
    function status() { return { undo: undoStack.length, redo: redoStack.length, bytes, maxBytes, undoLabel: undoStack.at(-1)?.label || '', redoLabel: redoStack.at(-1)?.label || '' }; }
    return { begin, capture, commit, record, undo: get => apply('undo', get), redo: get => apply('redo', get), clear, status, cancel: () => { pending = null; } };
  }
  global.SplitMergeEditHistory = { createHistory };
})(window);
