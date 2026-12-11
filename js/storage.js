// @ts-check
/// <reference path="./types.js" />

(function (global) {
  'use strict';

  const DB_NAME = 'SplitMergeStudioDB';
  const DB_VERSION = 2;
  const STORE_SETTINGS = 'settings';
  const STORE_PROJECTS = 'projects';
  const STORE_BLOBS = 'project_blobs';
  const STORE_ASSETS = 'project_assets';
  const STORE_CHECKPOINTS = 'project_checkpoints';
  const SETTINGS_KEY = 'app';
  const CHECKPOINT_LIMIT = 6;
  const CHECKPOINT_INTERVAL_MS = 15000;
  const CHECKPOINT_EXTRA_BYTES = 64 * 1024 * 1024;

  /** @type {Promise<IDBDatabase> | null} */
  let dbPromise = null;
  let persistRequested = false;
  /** @type {Promise<any>} */
  let writeQueue = Promise.resolve();
  let assetReferences = new WeakMap();
  let assetBufferReferences = new WeakMap();
  let maskEncodingCache = new WeakMap();
  let canvasEncodingCache = new WeakMap();
  const normalizedBinary = new WeakMap();
  const metrics = { saves: 0, lastSaveMs: 0, lastWrittenBytes: 0, lastReusedBytes: 0,
    totalWrittenBytes: 0, totalReusedBytes: 0, lastCheckpointCount: 0, quotaRecoveries: 0,
    maskCacheHits: 0, imageCacheHits: 0 };

  /**
   * Snapshots an exact 8-bit mask without allocating a canvas or RGBA image.
   * Runs use five bytes (uint32 length + value); noisy masks fall back to raw bytes.
   * @param {Uint8Array | null} mask
   * @param {number} width
   * @param {number} height
   */
  function encodeMask(mask, width, height, revision = undefined) {
    if (!mask) return null;
    const size = width * height;
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 ||
        !Number.isSafeInteger(size) || mask.length !== size) {
      throw new Error('Dimensões inválidas da máscara do projeto.');
    }
    const cached = revision !== undefined ? maskEncodingCache.get(mask) : null;
    if (cached && cached.revision === revision && cached.width === width && cached.height === height) {
      metrics.maskCacheHits++;
      return cached.record;
    }
    const finish = (record) => {
      if (revision !== undefined) maskEncodingCache.set(mask, { revision, width, height, record });
      return record;
    };
    const bytes = new Uint8Array(size);
    const view = new DataView(bytes.buffer);
    let offset = 0;
    for (let start = 0; start < size;) {
      let end = start + 1;
      while (end < size && mask[end] === mask[start] && end - start < 0xffffffff) end++;
      if (offset + 5 >= size) {
        bytes.set(mask);
        return finish({ width, height, encoding: 'u8', data: bytes.buffer });
      }
      view.setUint32(offset, end - start, true);
      bytes[offset + 4] = mask[start];
      offset += 5;
      start = end;
    }
    return finish({ width, height, encoding: 'rle-u8', data: bytes.buffer.slice(0, offset) });
  }

  /** Decodes a mask only when its dimensions and complete payload are valid. */
  function decodeMask(record, width, height) {
    if (!record) return null;
    const size = width * height;
    if (record.width !== width || record.height !== height ||
        !Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 ||
        !Number.isSafeInteger(size) || !(record.data instanceof ArrayBuffer)) {
      throw new Error('Máscara salva incompatível com as dimensões da imagem.');
    }
    const bytes = new Uint8Array(record.data);
    if (record.encoding === 'u8') {
      if (bytes.length !== size) throw new Error('Máscara salva incompleta.');
      return bytes.slice();
    }
    if (record.encoding !== 'rle-u8' || bytes.length % 5 !== 0) {
      throw new Error('Formato inválido de máscara salva.');
    }
    const view = new DataView(record.data);
    const mask = new Uint8Array(size);
    let cursor = 0;
    for (let offset = 0; offset < bytes.length; offset += 5) {
      const length = view.getUint32(offset, true);
      if (!length || cursor + length > size) throw new Error('Máscara salva corrompida.');
      mask.fill(bytes[offset + 4], cursor, cursor + length);
      cursor += length;
    }
    if (cursor !== size) throw new Error('Máscara salva incompleta.');
    return mask;
  }

  /**
   * Opens (and caches) the IndexedDB connection cleanly.
   * @returns {Promise<IDBDatabase>}
   */
  function openDB() {
    if (typeof indexedDB === 'undefined') {
      return Promise.reject(new Error('IndexedDB indisponível neste navegador.'));
    }
    if (!persistRequested) {
      persistRequested = true;
      try {
        if (navigator.storage && typeof navigator.storage.persist === 'function') {
          navigator.storage.persist().catch(() => {});
        }
      } catch (_) {}
    }
    if (dbPromise) return dbPromise;

    dbPromise = new Promise((resolve, reject) => {
      try {
        const req = indexedDB.open(DB_NAME, DB_VERSION);
        req.onupgradeneeded = (ev) => {
          const db = /** @type {IDBOpenDBRequest} */ (ev.target).result;
          if (!db.objectStoreNames.contains(STORE_SETTINGS)) {
            db.createObjectStore(STORE_SETTINGS);
          }
          if (!db.objectStoreNames.contains(STORE_PROJECTS)) {
            const projStore = db.createObjectStore(STORE_PROJECTS, { keyPath: 'id' });
            projStore.createIndex('by_updatedAt', 'updatedAt', { unique: false });
          }
          if (!db.objectStoreNames.contains(STORE_BLOBS)) {
            db.createObjectStore(STORE_BLOBS, { keyPath: 'id' });
          }
          if (!db.objectStoreNames.contains(STORE_ASSETS)) {
            const assets = db.createObjectStore(STORE_ASSETS, { keyPath: 'id' });
            assets.createIndex('by_project', 'projectId', { unique: false });
          }
          if (!db.objectStoreNames.contains(STORE_CHECKPOINTS)) {
            const checkpoints = db.createObjectStore(STORE_CHECKPOINTS, { keyPath: 'id' });
            checkpoints.createIndex('by_project', 'projectId', { unique: false });
          }
        };
        req.onblocked = () => {
          dbPromise = null;
          reject(new Error('Feche outras abas antigas do aplicativo para atualizar o histórico.'));
        };
        req.onsuccess = () => {
          const db = req.result;
          db.onversionchange = () => {
            try {
              db.close();
            } catch (_) {}
            dbPromise = null;
          };
          resolve(db);
        };
        req.onerror = () => {
          dbPromise = null;
          reject(req.error || new Error('Falha ao abrir banco local em disco.'));
        };
      } catch (err) {
        dbPromise = null;
        reject(err);
      }
    });

    return dbPromise;
  }

  /**
   * Encodes an HTMLCanvasElement as a compressed Blob cleanly.
   * @param {HTMLCanvasElement | null | undefined} canvas
   * @param {string} [type='image/png']
   * @param {number} [quality=0.92]
   * @returns {Promise<Blob | null>}
   */
  function canvasToBlob(canvas, type = 'image/png', quality = 0.92) {
    return new Promise((resolve) => {
      if (!canvas || canvas.width <= 0 || canvas.height <= 0) {
        resolve(null);
        return;
      }
      try {
        canvas.toBlob((blob) => resolve(blob || null), type, quality);
      } catch (_) {
        resolve(null);
      }
    });
  }

  /**
   * Creates a lightweight JPEG thumbnail Blob for project history cards so RAM stays tiny.
   * @param {HTMLCanvasElement | null | undefined} canvas
   * @param {number} [maxSide=320]
   * @returns {Promise<Blob | null>}
   */
  async function createThumbnailBlob(canvas, maxSide = 320) {
    if (!canvas || canvas.width <= 0 || canvas.height <= 0) return null;
    const scale = Math.min(1, maxSide / Math.max(canvas.width, canvas.height));
    const w = Math.max(1, Math.round(canvas.width * scale));
    const h = Math.max(1, Math.round(canvas.height * scale));
    const thumb = document.createElement('canvas');
    thumb.width = w;
    thumb.height = h;
    const ctx = thumb.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#090b10';
    ctx.fillRect(0, 0, w, h);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'medium';
    ctx.drawImage(canvas, 0, 0, w, h);
    const blob = await canvasToBlob(thumb, 'image/jpeg', 0.78);
    try {
      thumb.width = 0;
      thumb.height = 0;
    } catch (_) {}
    return blob;
  }

  /**
   * Converts a Blob to an iOS-safe `{ data: ArrayBuffer, type: string }` record.
   * Raw Blob instances stored in iOS Safari IndexedDB frequently become unreadable across reloads.
   * @param {Blob | null | undefined} blob
   * @returns {Promise<{ data: ArrayBuffer, type: string } | null>}
   */
  async function blobToStoredBytes(blob) {
    if (!blob || !(blob instanceof Blob) || blob.size <= 0) return null;
    try {
      if (typeof blob.arrayBuffer === 'function') {
        const buf = await blob.arrayBuffer();
        if (!buf || buf.byteLength <= 0) return null;
        return { data: buf, type: blob.type || 'image/png' };
      }
    } catch (_) {}

    return new Promise((resolve) => {
      try {
        const reader = new FileReader();
        reader.onload = () => {
          const buf = /** @type {ArrayBuffer | null} */ (reader.result);
          if (buf && buf instanceof ArrayBuffer && buf.byteLength > 0) {
            resolve({ data: buf, type: blob.type || 'image/png' });
          } else {
            resolve(null);
          }
        };
        reader.onerror = () => resolve(null);
        reader.readAsArrayBuffer(blob);
      } catch (_) {
        resolve(null);
      }
    });
  }

  /**
   * Normalizes `{ data: ArrayBuffer | Uint8Array, type }` OR a legacy `Blob` into a valid `Blob | null`.
   * @param {any} entry
   * @param {string} [fallbackType='image/png']
   * @returns {Blob | null}
   */
  function storedToBlob(entry, fallbackType = 'image/png') {
    if (!entry) return null;
    if (entry instanceof Blob) {
      return entry.size > 0 ? entry : null;
    }
    if (entry instanceof ArrayBuffer) {
      return entry.byteLength > 0 ? new Blob([entry], { type: fallbackType }) : null;
    }
    if (ArrayBuffer.isView(entry)) {
      if (entry.byteLength <= 0) return null;
      const sliced = entry.buffer.slice(entry.byteOffset, entry.byteOffset + entry.byteLength);
      return new Blob([sliced], { type: fallbackType });
    }
    if (typeof entry === 'object' && entry.data) {
      const mime = entry.type || fallbackType;
      if (entry.data instanceof ArrayBuffer) {
        return entry.data.byteLength > 0 ? new Blob([entry.data], { type: mime }) : null;
      }
      if (ArrayBuffer.isView(entry.data)) {
        if (entry.data.byteLength <= 0) return null;
        const sliced = entry.data.buffer.slice(
          entry.data.byteOffset,
          entry.data.byteOffset + entry.data.byteLength
        );
        return new Blob([sliced], { type: mime });
      }
    }
    return null;
  }

  /**
   * Encodes an HTMLCanvasElement as iOS-safe `{ data: ArrayBuffer, type }` bytes.
   * @param {HTMLCanvasElement | null | undefined} canvas
   * @param {string} [type='image/png']
   * @param {number} [quality=0.92]
   * @returns {Promise<{ data: ArrayBuffer, type: string } | null>}
   */
  async function canvasToStoredBytes(canvas, type = 'image/png', quality = 0.92) {
    const blob = await canvasToBlob(canvas, type, quality);
    return blobToStoredBytes(blob);
  }

  /** Cache only when the caller provides the revision of an immutable canvas result. */
  function canvasToStoredBytesCached(canvas, type = 'image/png', quality = 0.92, revision = undefined) {
    if (!canvas || revision === undefined) return canvasToStoredBytes(canvas, type, quality);
    const key = `${type}:${quality}:${canvas.width}x${canvas.height}`;
    const cached = canvasEncodingCache.get(canvas);
    if (cached && cached.key === key && cached.revision === revision) {
      metrics.imageCacheHits++;
      return cached.promise;
    }
    const promise = canvasToStoredBytes(canvas, type, quality);
    canvasEncodingCache.set(canvas, { key, revision, promise });
    promise.then((result) => {
      if (!result && canvasEncodingCache.get(canvas)?.promise === promise) canvasEncodingCache.delete(canvas);
    });
    return promise;
  }

  /**
   * Creates a compact JPEG thumbnail stored as `{ data: ArrayBuffer, type: 'image/jpeg' }`.
   * @param {HTMLCanvasElement | null | undefined} canvas
   * @param {number} [maxSide=320]
   * @returns {Promise<{ data: ArrayBuffer, type: string } | null>}
   */
  async function createThumbnailStoredBytes(canvas, maxSide = 320) {
    const blob = await createThumbnailBlob(canvas, maxSide);
    return blobToStoredBytes(blob);
  }

  /**
   * Loads persisted app settings from IndexedDB, merged cleanly with defaults.
   * @param {AppSettings} defaults
   * @returns {Promise<AppSettings>}
   */
  async function loadSettings(defaults) {
    const base = { ...defaults };
    try {
      const db = await openDB();
      const stored = await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_SETTINGS, 'readonly');
        const req = tx.objectStore(STORE_SETTINGS).get(SETTINGS_KEY);
        req.onsuccess = () => resolve(req.result || null);
        req.onerror = () => reject(req.error);
      });
      if (stored && typeof stored === 'object') {
        Object.assign(base, stored);
      }
    } catch (_) {
      // Fallback gracefully when IndexedDB is blocked in private mode
      try {
        const cachedTheme = localStorage.getItem('sm_theme');
        if (cachedTheme) base.theme = cachedTheme;
      } catch (_) {}
    }
    return base;
  }

  /**
   * Saves app settings to disk (IndexedDB) and updates fast-boot theme hint.
   * @param {AppSettings} settings
   * @returns {Promise<boolean>}
   */
  async function saveSettings(settings) {
    try {
      if (settings && settings.theme) {
        try {
          localStorage.setItem('sm_theme', settings.theme);
        } catch (_) {}
      }
      const db = await openDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_SETTINGS, 'readwrite');
        tx.objectStore(STORE_SETTINGS).put({ ...settings }, SETTINGS_KEY);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => reject(tx.error);
      });
      return true;
    } catch (_) {
      return false;
    }
  }

  function queueWrite(run) {
    const next = writeQueue.then(run, run);
    writeQueue = next.catch(() => {});
    return next;
  }

  function uniqueId(prefix) {
    const suffix = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID() : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2)}`;
    return `${prefix}_${suffix}`;
  }

  function copyMeta(record) {
    return { ...record, meta: JSON.parse(JSON.stringify(record.meta || {})) };
  }

  function rememberAsset(value, assetId, projectId) {
    if (!value || typeof value !== 'object') return;
    assetReferences.set(value, { assetId, projectId });
    if (value.data instanceof ArrayBuffer) {
      const references = assetBufferReferences.get(value.data) || new Map();
      references.set(projectId + ':' + assetDescriptor(value), { assetId, projectId });
      assetBufferReferences.set(value.data, references);
    }
  }

  function assetDescriptor(value) {
    const descriptor = {};
    for (const key of Object.keys(value).sort()) if (key !== 'data') descriptor[key] = value[key];
    return JSON.stringify(descriptor);
  }

  async function normalizeAsset(value) {
    if (!value || typeof value !== 'object') return null;
    if (value.data instanceof ArrayBuffer) return value;
    const previous = normalizedBinary.get(value);
    if (previous) return previous;
    let normalized = null;
    if (value instanceof Blob) normalized = await blobToStoredBytes(value);
    else if (value instanceof ArrayBuffer) normalized = { data: value, type: 'application/octet-stream' };
    else if (ArrayBuffer.isView(value)) normalized = { data: value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength), type: 'application/octet-stream' };
    else if (ArrayBuffer.isView(value.data)) normalized = { ...value, data: value.data.buffer.slice(value.data.byteOffset, value.data.byteOffset + value.data.byteLength) };
    if (normalized) normalizedBinary.set(value, normalized);
    return normalized;
  }

  async function prepareAssets(projectId, blobsRecord) {
    const fields = {};
    const assets = new Map();
    const localBuffers = new WeakMap();
    for (const [key, original] of Object.entries(blobsRecord || {})) {
      if (key === 'id' || key === '_storageVersion' || key === 'fields') continue;
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') throw new Error('Campo de projeto inválido.');
      if (original === null || original === undefined) { fields[key] = { value: null }; continue; }
      const value = await normalizeAsset(original);
      if (!value) {
        fields[key] = { value: JSON.parse(JSON.stringify(original)) };
        continue;
      }
      const descriptor = projectId + ':' + assetDescriptor(value);
      const inSave = localBuffers.get(value.data) || new Map();
      const known = assetReferences.get(original) || assetReferences.get(value) ||
        assetBufferReferences.get(value.data)?.get(descriptor) || inSave.get(descriptor);
      const assetId = known && known.projectId === projectId ? known.assetId : uniqueId(projectId + '_asset');
      inSave.set(descriptor, { assetId, projectId });
      localBuffers.set(value.data, inSave);
      const bytes = value.data.byteLength;
      fields[key] = { assetId, bytes };
      assets.set(assetId, { id: assetId, projectId, value, original, bytes });
    }
    return { fields, assets };
  }

  function referencedAssets(fields, into = new Set()) {
    for (const entry of Object.values(fields || {})) if (entry && entry.assetId) into.add(entry.assetId);
    return into;
  }

  function checkpointFields(fields) {
    // A rendered output can be regenerated. Checkpoints retain exact sources and edits.
    const out = { ...fields };
    out.finalBytes = { value: null };
    out.finalBlob = { value: null };
    return out;
  }

  function checkpointSignature(meta, fields) {
    const edits = {};
    for (const [key, entry] of Object.entries(fields)) {
      if (key !== 'finalBytes' && key !== 'finalBlob') edits[key] = entry;
    }
    return JSON.stringify({ meta: meta.meta, width: meta.width, height: meta.height, fields: edits });
  }

  function trimCheckpoints(checkpoints, currentFields) {
    const kept = checkpoints.slice().sort((a, b) => b.savedAt - a.savedAt);
    const current = referencedAssets(currentFields);
    function extraBytes() {
      const extra = new Map();
      for (const checkpoint of kept) for (const field of Object.values(checkpoint.fields || {})) {
        if (field?.assetId && !current.has(field.assetId)) extra.set(field.assetId, field.bytes || 0);
      }
      return [...extra.values()].reduce((sum, bytes) => sum + bytes, 0);
    }
    while (kept.length > CHECKPOINT_LIMIT || (kept.length && extraBytes() > CHECKPOINT_EXTRA_BYTES)) kept.pop();
    return kept;
  }

  /** Atomic manifest update: unchanged immutable assets are referenced, never rewritten. */
  function writeProjectTransaction(db, metaRecord, prepared, options = {}) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction([STORE_PROJECTS, STORE_BLOBS, STORE_ASSETS, STORE_CHECKPOINTS], 'readwrite');
      const projects = tx.objectStore(STORE_PROJECTS);
      const manifests = tx.objectStore(STORE_BLOBS);
      const assetStore = tx.objectStore(STORE_ASSETS);
      const checkpoints = tx.objectStore(STORE_CHECKPOINTS);
      const oldRequest = checkpoints.index('by_project').getAll(metaRecord.id);
      const keysRequest = assetStore.index('by_project').getAllKeys(metaRecord.id);
      let oldCheckpoints = null;
      let assetKeys = null;
      let writtenBytes = 0;
      let reusedBytes = 0;
      let keptCount = 0;
      let failure = null;
      const fail = (error) => { failure = error; try { tx.abort(); } catch (_) { reject(error); } };
      const applyPlan = () => {
        if (!oldCheckpoints || !assetKeys) return;
        const now = Math.max(Date.now(), ...oldCheckpoints.map((c) => c.savedAt + 1));
        const signature = checkpointSignature(metaRecord, prepared.fields);
        const latest = oldCheckpoints.slice().sort((a, b) => b.savedAt - a.savedAt)[0];
        const capture = options.checkpoint === true || !latest ||
          (latest.signature !== signature && now - latest.savedAt >= CHECKPOINT_INTERVAL_MS);
        let newCheckpoint = null;
        if (capture) {
          newCheckpoint = {
            id: uniqueId(metaRecord.id + '_checkpoint'), projectId: metaRecord.id, savedAt: now,
            label: String(options.checkpointLabel || `Etapa ${metaRecord.activeStep}`).slice(0, 120),
            metaRecord: copyMeta(metaRecord), fields: checkpointFields(prepared.fields), signature,
          };
        }
        const candidates = newCheckpoint ? [...oldCheckpoints, newCheckpoint] : oldCheckpoints;
        const kept = trimCheckpoints(candidates, prepared.fields);
        const keptIds = new Set(kept.map((c) => c.id));
        keptCount = kept.length;
        for (const old of oldCheckpoints) if (!keptIds.has(old.id)) checkpoints.delete(old.id);
        if (newCheckpoint && keptIds.has(newCheckpoint.id)) checkpoints.add(newCheckpoint);
        const used = referencedAssets(prepared.fields);
        for (const cp of kept) referencedAssets(cp.fields, used);
        for (const key of assetKeys) if (!used.has(key)) assetStore.delete(key);
        for (const asset of prepared.assets.values()) {
          // count() checks existence without reading image bytes, also safe across browser tabs.
          const exists = assetStore.count(asset.id);
          exists.onsuccess = () => {
            try {
              if (exists.result) reusedBytes += asset.bytes;
              else {
                writtenBytes += asset.bytes;
                assetStore.put({ id: asset.id, projectId: asset.projectId, bytes: asset.bytes, value: asset.value });
              }
            } catch (error) { fail(error); }
          };
        }
        projects.put(metaRecord);
        manifests.put({ id: metaRecord.id, _storageVersion: 2, fields: prepared.fields });
      };
      const plan = () => { try { applyPlan(); } catch (error) { fail(error); } };
      oldRequest.onsuccess = () => { oldCheckpoints = oldRequest.result || []; plan(); };
      keysRequest.onsuccess = () => { assetKeys = keysRequest.result || []; plan(); };
      tx.oncomplete = () => resolve({ writtenBytes, reusedBytes, keptCount });
      tx.onabort = () => reject(failure || tx.error || new Error('Gravação do projeto interrompida.'));
      tx.onerror = () => {};
    });
  }

  /** Discards only recoverable historical assets under quota pressure, never current inputs. */
  function dropCheckpointsTransaction(db, projectId) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction([STORE_BLOBS, STORE_ASSETS, STORE_CHECKPOINTS], 'readwrite');
      const manifests = tx.objectStore(STORE_BLOBS);
      const assets = tx.objectStore(STORE_ASSETS);
      const checkpoints = tx.objectStore(STORE_CHECKPOINTS);
      const m = manifests.get(projectId);
      const c = checkpoints.index('by_project').getAllKeys(projectId);
      const a = assets.index('by_project').getAllKeys(projectId);
      let manifest, checkpointKeys, assetKeys;
      const prune = () => {
        if (manifest === undefined || checkpointKeys === undefined || assetKeys === undefined) return;
        const used = referencedAssets(manifest && manifest.fields);
        for (const key of checkpointKeys) checkpoints.delete(key);
        for (const key of assetKeys) if (!used.has(key)) assets.delete(key);
      };
      m.onsuccess = () => { manifest = m.result || null; prune(); };
      c.onsuccess = () => { checkpointKeys = c.result || []; prune(); };
      a.onsuccess = () => { assetKeys = a.result || []; prune(); };
      tx.oncomplete = () => resolve(true);
      tx.onabort = () => reject(tx.error);
    });
  }

  function saveProject(metaRecord, blobsRecord, options = {}) {
    if (!metaRecord || typeof metaRecord.id !== 'string' || !metaRecord.id) return Promise.reject(new Error('Projeto inválido.'));
    const snapshot = copyMeta(metaRecord);
    const fields = { ...blobsRecord };
    return queueWrite(async () => {
      const started = performance.now();
      const prepared = await prepareAssets(snapshot.id, fields);
      const db = await openDB();
      let result;
      try {
        result = await writeProjectTransaction(db, snapshot, prepared, options);
      } catch (err) {
        if (err?.name !== 'QuotaExceededError') throw err;
        await dropCheckpointsTransaction(db, snapshot.id);
        metrics.quotaRecoveries++;
        try { result = await writeProjectTransaction(db, snapshot, prepared, options); }
        catch (retry) {
          if (retry?.name === 'QuotaExceededError') throw new Error('Espaço insuficiente. Exporte ou apague projetos antigos no Histórico.');
          throw retry;
        }
      }
      for (const asset of prepared.assets.values()) {
        rememberAsset(asset.original, asset.id, snapshot.id);
        rememberAsset(asset.value, asset.id, snapshot.id);
      }
      metrics.saves++;
      metrics.lastSaveMs = Math.round((performance.now() - started) * 10) / 10;
      metrics.lastWrittenBytes = result.writtenBytes;
      metrics.lastReusedBytes = result.reusedBytes;
      metrics.totalWrittenBytes += result.writtenBytes;
      metrics.totalReusedBytes += result.reusedBytes;
      metrics.lastCheckpointCount = result.keptCount;
      return true;
    });
  }

  /**
   * Lists ONLY project metadata + small thumbnail blobs (never loads full images into RAM).
   * @returns {Promise<StoredProjectMeta[]>}
   */
  async function listProjects() {
    try {
      const db = await openDB();
      const items = await new Promise((resolve, reject) => {
        const tx = db.transaction(STORE_PROJECTS, 'readonly');
        const req = tx.objectStore(STORE_PROJECTS).getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
      });
      items.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
      return items;
    } catch (_) {
      return [];
    }
  }

  /**
   * Loads a single project metadata + binary blobs on demand.
   * @param {string} id
   * @returns {Promise<{ metaRecord: StoredProjectMeta, blobsRecord: any } | null>}
   */
  async function loadProject(id) {
    if (typeof id !== 'string' || !id) return null;
    const db = await openDB();
    return readProjectRecord(db, id);
  }

  function readProjectRecord(db, projectId, checkpointId = null) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction([STORE_PROJECTS, STORE_BLOBS, STORE_ASSETS, STORE_CHECKPOINTS], 'readonly');
      let metaRecord = null;
      let blobsRecord = null;
      let failure = null;
      const materialize = (record) => {
        if (!record) { blobsRecord = { id: projectId }; return; }
        if (record._storageVersion !== 2) { blobsRecord = record; return; }
        blobsRecord = { id: projectId };
        const requests = new Map();
        for (const [field, entry] of Object.entries(record.fields || {})) {
          if (!entry?.assetId) { blobsRecord[field] = entry ? entry.value : null; continue; }
          if (!requests.has(entry.assetId)) requests.set(entry.assetId, []);
          requests.get(entry.assetId).push(field);
        }
        for (const [assetId, fields] of requests) {
          const req = tx.objectStore(STORE_ASSETS).get(assetId);
          req.onsuccess = () => {
            const asset = req.result;
            if (!asset || asset.projectId !== projectId) {
              failure = new Error('Um arquivo deste projeto está ausente. Tente um ponto de recuperação.');
              failure.code = 'MISSING_ASSET';
              tx.abort();
              return;
            }
            rememberAsset(asset.value, assetId, projectId);
            for (const field of fields) blobsRecord[field] = asset.value;
          };
        }
      };
      if (checkpointId) {
        const cp = tx.objectStore(STORE_CHECKPOINTS).get(checkpointId);
        cp.onsuccess = () => {
          const record = cp.result;
          if (!record || record.projectId !== projectId) return;
          metaRecord = record.metaRecord;
          materialize({ _storageVersion: 2, fields: record.fields });
        };
      } else {
        const r1 = tx.objectStore(STORE_PROJECTS).get(projectId);
        const r2 = tx.objectStore(STORE_BLOBS).get(projectId);
        r1.onsuccess = () => { metaRecord = r1.result || null; };
        r2.onsuccess = () => materialize(r2.result || null);
      }
      tx.oncomplete = () => {
        resolve(metaRecord ? { metaRecord, blobsRecord: blobsRecord || { id: projectId } } : null);
      };
      tx.onabort = () => reject(failure || tx.error || new Error('Erro ao carregar projeto do disco.'));
      tx.onerror = () => {};
    });
  }

  async function listCheckpoints(projectId) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_CHECKPOINTS, 'readonly');
      const req = tx.objectStore(STORE_CHECKPOINTS).index('by_project').getAll(projectId);
      req.onsuccess = () => resolve((req.result || []).sort((a, b) => b.savedAt - a.savedAt).map((c) => ({
        id: c.id, projectId: c.projectId, savedAt: c.savedAt, label: c.label,
        activeStep: c.metaRecord.activeStep, name: c.metaRecord.name,
      })));
      req.onerror = () => reject(req.error);
    });
  }

  async function createCheckpoint(projectId, label = 'Ponto de recuperação') {
    await writeQueue;
    const record = await loadProject(projectId);
    if (!record) throw new Error('Projeto não encontrado.');
    await saveProject(record.metaRecord, record.blobsRecord, { checkpoint: true, checkpointLabel: label });
    return (await listCheckpoints(projectId))[0];
  }

  async function restoreCheckpoint(projectId, checkpointId) {
    await writeQueue;
    const db = await openDB();
    const checkpoint = await readProjectRecord(db, projectId, checkpointId);
    if (!checkpoint) throw new Error('Ponto de recuperação não encontrado.');
    // Preserve the state being replaced so a mistaken restoration can itself be undone.
    let current = null;
    try { current = await loadProject(projectId); }
    catch (error) {
      // Recovery must remain possible when the current manifest lost an asset.
      if (error.code !== 'MISSING_ASSET') throw error;
    }
    if (current) await saveProject(current.metaRecord, current.blobsRecord,
      { checkpoint: true, checkpointLabel: 'Antes da recuperação' });
    const meta = { ...checkpoint.metaRecord, id: projectId, updatedAt: Date.now() };
    if (current) { meta.name = current.metaRecord.name; meta.createdAt = current.metaRecord.createdAt; }
    await saveProject(meta, { ...checkpoint.blobsRecord, id: projectId },
      { checkpoint: true, checkpointLabel: 'Recuperação aplicada' });
    return { id: projectId, name: meta.name };
  }

  async function exportProject(projectId, options = {}) {
    if (!global.SplitMergeProjectArchive) throw new Error('Módulo de arquivo de projeto indisponível.');
    await writeQueue;
    const record = await loadProject(projectId);
    if (!record) throw new Error('Projeto não encontrado.');
    return global.SplitMergeProjectArchive.encode(record, options);
  }

  async function importProject(file, options = {}) {
    if (!global.SplitMergeProjectArchive) throw new Error('Módulo de arquivo de projeto indisponível.');
    const record = await global.SplitMergeProjectArchive.decode(file, options);
    const meta = record.metaRecord;
    const fields = record.blobsRecord;
    const base = storedToBlob(fields.img1Bytes || fields.img1Blob);
    if (!base || !base.size) throw new Error('A imagem corporal está ausente no arquivo de projeto.');
    for (const key of ['mask1Data', 'customMask2Data', 'restoreMaskData']) {
      if (fields[key]) {
        const mask = decodeMask(fields[key], meta.width, meta.height);
        if (key !== 'restoreMaskData' && mask.some((value) => value > 1)) throw new Error('Máscara de seleção inválida.');
      }
    }
    if (typeof createImageBitmap === 'function') {
      const checked = new Map();
      for (const key of ['img1Bytes', 'img1Blob', 'img2Bytes', 'img2Blob', 'imgRefinedBytes', 'imgRefinedBlob',
        'img1OriginalBytes', 'img2OriginalBytes', 'imgRefinedOriginalBytes']) {
        const entry = fields[key];
        if (!entry) continue;
        if (options.signal?.aborted) throw new DOMException('Operação cancelada.', 'AbortError');
        const identity = entry.data || entry;
        let dimensions = checked.get(identity);
        try {
          if (!dimensions) {
            const blob = storedToBlob(entry);
            if (!blob) throw new Error('Imagem inválida.');
            const bitmap = await createImageBitmap(blob);
            dimensions = { width: bitmap.width, height: bitmap.height };
            bitmap.close();
            checked.set(identity, dimensions);
          }
          const sourceName = key.endsWith('OriginalBytes') ? key.slice(0, -'OriginalBytes'.length) : null;
          const expected = sourceName ? meta.meta?.sourceOriginalSizes?.[sourceName] : null;
          if (dimensions.width * dimensions.height > 100000000 || dimensions.width > 32768 || dimensions.height > 32768 ||
              ((key === 'img1Bytes' || key === 'img1Blob') && (dimensions.width !== meta.width || dimensions.height !== meta.height)) ||
              (expected && (dimensions.width !== expected.width || dimensions.height !== expected.height))) {
            throw new Error('Dimensões de imagem incompatíveis com o projeto.');
          }
        } catch (_) { throw new Error(`Não foi possível validar a imagem do projeto: ${key}.`); }
      }
    }
    const id = uniqueId('proj_import');
    const now = Date.now();
    if (options.signal?.aborted) throw new DOMException('Operação cancelada.', 'AbortError');
    // Import always creates a new project, never overwrites a matching ID from an archive.
    const importedMeta = { ...meta, id, updatedAt: now, createdAt: now };
    await saveProject(importedMeta, { ...fields, id }, { checkpoint: true, checkpointLabel: 'Projeto importado' });
    if (options.signal?.aborted) {
      await deleteProject(id);
      throw new DOMException('Operação cancelada.', 'AbortError');
    }
    return { id, name: importedMeta.name };
  }

  function getStorageStats() {
    return { ...metrics, checkpointLimit: CHECKPOINT_LIMIT, checkpointExtraBytes: CHECKPOINT_EXTRA_BYTES };
  }

  function clearEncodingCaches() {
    maskEncodingCache = new WeakMap();
    canvasEncodingCache = new WeakMap();
  }

  /**
   * Renames a saved project cleanly on disk.
   * @param {string} id
   * @param {string} newName
   * @returns {Promise<boolean>}
   */
  async function renameProject(id, newName) {
    const clean = String(newName || '').trim();
    if (!clean) return false;
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_PROJECTS, 'readwrite');
      const store = tx.objectStore(STORE_PROJECTS);
      const req = store.get(id);
      req.onsuccess = () => {
        const rec = req.result;
        if (!rec) return;
        rec.name = clean;
        store.put(rec);
      };
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => reject(tx.error);
    });
  }

  /**
   * Deletes a single project (metadata + blobs) from disk.
   * @param {string} id
   * @returns {Promise<boolean>}
   */
  async function deleteProject(id) {
    return queueWrite(async () => {
      const db = await openDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction([STORE_PROJECTS, STORE_BLOBS, STORE_ASSETS, STORE_CHECKPOINTS], 'readwrite');
        tx.objectStore(STORE_PROJECTS).delete(id);
        tx.objectStore(STORE_BLOBS).delete(id);
        for (const name of [STORE_ASSETS, STORE_CHECKPOINTS]) {
          const store = tx.objectStore(name);
          const req = store.index('by_project').getAllKeys(id);
          req.onsuccess = () => { for (const key of req.result) store.delete(key); };
        }
        tx.oncomplete = () => resolve(true);
        tx.onabort = () => reject(tx.error);
      });
      return true;
    });
  }

  /**
   * Deletes all projects from disk without touching app settings.
   * @returns {Promise<boolean>}
   */
  async function clearAllProjects() {
    return queueWrite(async () => {
      const db = await openDB();
      await new Promise((resolve, reject) => {
        const tx = db.transaction([STORE_PROJECTS, STORE_BLOBS, STORE_ASSETS, STORE_CHECKPOINTS], 'readwrite');
        for (const name of [STORE_PROJECTS, STORE_BLOBS, STORE_ASSETS, STORE_CHECKPOINTS]) tx.objectStore(name).clear();
        tx.oncomplete = () => resolve(true);
        tx.onabort = () => reject(tx.error);
      });
      assetReferences = new WeakMap();
      assetBufferReferences = new WeakMap();
      return true;
    });
  }

  /**
   * Queries browser disk storage estimate cleanly.
   * @returns {Promise<{ supported: boolean, usage: number, quota: number }>}
   */
  async function estimateStorage() {
    try {
      if (navigator.storage && typeof navigator.storage.estimate === 'function') {
        const est = await navigator.storage.estimate();
        return {
          supported: true,
          usage: Number(est.usage || 0),
          quota: Number(est.quota || 0),
        };
      }
    } catch (_) {}
    return { supported: false, usage: 0, quota: 0 };
  }

  global.SplitMergeStorage = {
    encodeMask,
    decodeMask,
    openDB,
    canvasToBlob,
    createThumbnailBlob,
    blobToStoredBytes,
    storedToBlob,
    canvasToStoredBytes,
    canvasToStoredBytesCached,
    createThumbnailStoredBytes,
    loadSettings,
    saveSettings,
    saveProject,
    listProjects,
    loadProject,
    renameProject,
    deleteProject,
    clearAllProjects,
    estimateStorage,
    listCheckpoints,
    createCheckpoint,
    restoreCheckpoint,
    exportProject,
    importProject,
    getStorageStats,
    clearEncodingCaches,
    flush: () => writeQueue,
  };
})(window);
