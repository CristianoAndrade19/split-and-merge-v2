// @ts-check
(function (global) {
  'use strict';

  // Binary payloads follow a small JSON manifest. No base64 copies of the images.
  const MAGIC = new Uint8Array([83, 77, 80, 82, 79, 74, 49, 10]); // SMPROJ1\n
  const HEADER_BYTES = 16;
  const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
  const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024;
  const MAX_ASSETS = 64;
  const MAX_PIXELS = 100000000;
  const MIME = 'application/x-splitmerge-project';
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let bit = 0; bit < 8; bit++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }

  function checkAbort(signal) {
    if (signal && signal.aborted) throw new DOMException('Operação cancelada.', 'AbortError');
  }

  async function checksum(blob, signal, progress) {
    let crc = 0xffffffff;
    const chunkBytes = 1024 * 1024;
    for (let offset = 0; offset < blob.size; offset += chunkBytes) {
      checkAbort(signal);
      const chunk = new Uint8Array(await blob.slice(offset, offset + chunkBytes).arrayBuffer());
      for (let i = 0; i < chunk.length; i++) crc = crcTable[(crc ^ chunk[i]) & 255] ^ (crc >>> 8);
      if (progress) progress(chunk.length);
      // Allow cancellation and UI painting between chunks of a large photograph.
      if (blob.size > chunkBytes) await new Promise((resolve) => setTimeout(resolve, 0));
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  function validKey(key) {
    if (key === '__proto__' || key === 'prototype' || key === 'constructor' || key === '$smBinary') {
      throw new Error('Chave inválida no projeto.');
    }
  }

  function validateMeta(metaRecord) {
    if (!metaRecord || typeof metaRecord !== 'object' || Array.isArray(metaRecord)) {
      throw new Error('Metadados do projeto ausentes.');
    }
    const { width, height } = metaRecord;
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 ||
        width > 32768 || height > 32768 || width * height > MAX_PIXELS) {
      throw new Error('Dimensões do projeto inválidas ou acima do limite de importação.');
    }
    if (typeof metaRecord.name !== 'string' || metaRecord.name.length > 512) {
      throw new Error('Nome do projeto inválido.');
    }
    if (![1, 2, 3, 4, 5, 5.5, 6].includes(metaRecord.activeStep)) {
      throw new Error('Etapa do projeto inválida.');
    }
    const version = metaRecord.meta && metaRecord.meta.version;
    if (version !== undefined && (!Number.isInteger(version) || version < 1 || version > 4)) {
      throw new Error('Esta versão do projeto requer um aplicativo mais recente.');
    }
    const originals = metaRecord.meta && metaRecord.meta.sourceOriginalSizes;
    if (originals !== undefined && (originals === null || typeof originals !== 'object' || Array.isArray(originals))) {
      throw new Error('Dimensões dos originais inválidas.');
    }
    for (const name of ['img1', 'img2', 'imgRefined']) {
      const size = originals && originals[name];
      if (size !== null && size !== undefined && (!Number.isInteger(size.width) || !Number.isInteger(size.height) ||
          size.width <= 0 || size.height <= 0 || size.width > 32768 || size.height > 32768 || size.width * size.height > MAX_PIXELS)) {
        throw new Error('Dimensões dos originais inválidas ou acima do limite de importação.');
      }
    }
    if (metaRecord.meta) validateOptions(metaRecord.meta);
  }

  function validateOptions(meta) {
    if (meta.skinTransition !== undefined && !['auto', 'narrow', 'wide', 'off'].includes(meta.skinTransition)) {
      throw new Error('Modo de transição de pele inválido.');
    }
    const ranges = {
      scale: [0.001, 100], rotation: [-36000, 36000], x: [-10000000, 10000000], y: [-10000000, 10000000],
      expandPx: [-8192, 8192], customExtraExpandPx: [-8192, 8192], radiusPx: [0, 8192], featherPx: [0, 8192],
      colorMatchStrength: [0, 2], poissonReach: [0, 2], grainStrength: [0, 100], sharpnessAdjust: [-100, 100],
      relightStrength: [0, 100], relightBias: [-100, 100], ambientCastStrength: [0, 100],
      strength: [0, 3], lumaMatch: [0, 3], chromaMatch: [0, 3], maskSelectivity: [0, 1],
      seamEqualizePx: [0, 8192], borderMatchStrength: [0, 2], tempOffset: [-100, 100],
      tintOffset: [-100, 100], lightOffset: [-100, 100], satScale: [0, 4],
    };
    function visit(value, depth = 0) {
      if (depth > 16) throw new Error('Estrutura do projeto muito profunda.');
      if (!value || typeof value !== 'object') return;
      for (const [key, child] of Object.entries(value)) {
        validKey(key);
        const range = ranges[key];
        if (range && (typeof child !== 'number' || !Number.isFinite(child) || child < range[0] || child > range[1])) {
          throw new Error(`Parâmetro do projeto fora do limite: ${key}.`);
        }
        if (Array.isArray(child) && child.length > 100000) throw new Error('Lista do projeto muito extensa.');
        visit(child, depth + 1);
      }
    }
    visit(meta);
  }

  async function encode(record, options = {}) {
    validateMeta(record && record.metaRecord);
    if (!record.blobsRecord || typeof record.blobsRecord !== 'object') throw new Error('Imagens do projeto ausentes.');
    const assets = [];
    const memo = new Map();
    let nodeCount = 0;
    function pack(value, depth = 0) {
      if (++nodeCount > 500000 || depth > 24) throw new Error('Estrutura do projeto muito extensa.');
      if (value === null || value === undefined) return null;
      if (value instanceof Blob || value instanceof ArrayBuffer || ArrayBuffer.isView(value)) {
        if (memo.has(value)) return { $smBinary: memo.get(value), kind: value instanceof Blob ? 'blob' : 'buffer' };
        if (assets.length >= MAX_ASSETS) throw new Error('Muitos arquivos no projeto.');
        const blob = value instanceof Blob ? value : new Blob([value]);
        const index = assets.length;
        assets.push(blob);
        memo.set(value, index);
        return { $smBinary: index, kind: value instanceof Blob ? 'blob' : 'buffer' };
      }
      if (Array.isArray(value)) return value.map((v) => pack(v, depth + 1));
      if (typeof value === 'number') {
        if (!Number.isFinite(value)) throw new Error('Número inválido no projeto.');
        return value;
      }
      if (typeof value === 'string' || typeof value === 'boolean') return value;
      if (typeof value !== 'object') throw new Error('Tipo inválido no projeto.');
      const out = {};
      for (const [key, child] of Object.entries(value)) {
        validKey(key);
        out[key] = pack(child, depth + 1);
      }
      return out;
    }
    const document = pack(record);
    const payloadBytes = assets.reduce((sum, a) => sum + a.size, 0);
    if (payloadBytes > MAX_ARCHIVE_BYTES) throw new Error('Projeto acima do limite de arquivo de 1 GiB.');
    let done = 0;
    const descriptors = [];
    for (const blob of assets) {
      const crc32 = await checksum(blob, options.signal, (bytes) => {
        done += bytes;
        options.onProgress?.({ phase: 'export', completed: done, total: payloadBytes,
          fraction: payloadBytes ? done / payloadBytes : 1 });
      });
      descriptors.push({ size: blob.size, type: blob.type || 'application/octet-stream', crc32 });
    }
    checkAbort(options.signal);
    const manifest = new TextEncoder().encode(JSON.stringify({ format: 'SplitMergeProject', version: 1, assets: descriptors, document }));
    if (manifest.byteLength > MAX_MANIFEST_BYTES || HEADER_BYTES + manifest.byteLength + payloadBytes > MAX_ARCHIVE_BYTES) {
      throw new Error('Projeto acima do limite de arquivo.');
    }
    const header = new Uint8Array(HEADER_BYTES);
    header.set(MAGIC);
    new DataView(header.buffer).setUint32(8, manifest.length, true);
    new DataView(header.buffer).setUint32(12, 1, true);
    return new Blob([header, manifest, ...assets], { type: MIME });
  }

  async function decode(file, options = {}) {
    if (!(file instanceof Blob) || file.size < HEADER_BYTES || file.size > MAX_ARCHIVE_BYTES) {
      throw new Error('Arquivo de projeto inválido ou acima de 1 GiB.');
    }
    checkAbort(options.signal);
    const header = new Uint8Array(await file.slice(0, HEADER_BYTES).arrayBuffer());
    if (!MAGIC.every((v, i) => header[i] === v)) throw new Error('Este arquivo não é um projeto Split & Merge.');
    const view = new DataView(header.buffer);
    const manifestBytes = view.getUint32(8, true);
    if (view.getUint32(12, true) !== 1 || manifestBytes <= 0 || manifestBytes > MAX_MANIFEST_BYTES || HEADER_BYTES + manifestBytes > file.size) {
      throw new Error('Cabeçalho de projeto inválido.');
    }
    let manifest;
    try {
      manifest = JSON.parse(await file.slice(HEADER_BYTES, HEADER_BYTES + manifestBytes).text());
    } catch (_) {
      throw new Error('Metadados do arquivo corrompidos.');
    }
    if (manifest.format !== 'SplitMergeProject' || manifest.version !== 1 ||
        !Array.isArray(manifest.assets) || manifest.assets.length > MAX_ASSETS) throw new Error('Formato de projeto incompatível.');
    let offset = HEADER_BYTES + manifestBytes;
    let done = 0;
    const assets = [];
    const total = file.size - offset;
    for (const descriptor of manifest.assets) {
      if (!descriptor || !Number.isSafeInteger(descriptor.size) || descriptor.size < 0 ||
          offset + descriptor.size > file.size || typeof descriptor.type !== 'string' || descriptor.type.length > 128 ||
          !Number.isInteger(descriptor.crc32) || descriptor.crc32 < 0 || descriptor.crc32 > 0xffffffff) {
        throw new Error('Índice de arquivos do projeto inválido.');
      }
      const blob = file.slice(offset, offset + descriptor.size, descriptor.type);
      const crc = await checksum(blob, options.signal, (bytes) => {
        done += bytes;
        options.onProgress?.({ phase: 'import', completed: done, total,
          fraction: total ? done / total : 1 });
      });
      if (crc !== descriptor.crc32) throw new Error('O arquivo do projeto está incompleto ou corrompido.');
      assets.push({ blob, buffer: null });
      offset += descriptor.size;
    }
    if (offset !== file.size) throw new Error('Dados adicionais inesperados no projeto.');
    let nodeCount = 0;
    async function unpack(value, depth = 0) {
      if (++nodeCount > 500000 || depth > 24) throw new Error('Estrutura do projeto muito extensa.');
      if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
      if (typeof value === 'number') {
        if (!Number.isFinite(value)) throw new Error('Número inválido no projeto.');
        return value;
      }
      if (!value || typeof value !== 'object') throw new Error('Tipo inválido no projeto.');
      if (Object.prototype.hasOwnProperty.call(value, '$smBinary')) {
        if (Object.keys(value).length !== 2 || !Number.isInteger(value.$smBinary) ||
            value.$smBinary < 0 || value.$smBinary >= assets.length || !['blob', 'buffer'].includes(value.kind)) {
          throw new Error('Referência de imagem inválida.');
        }
        const asset = assets[value.$smBinary];
        if (value.kind === 'blob') return asset.blob;
        if (!asset.buffer) asset.buffer = await asset.blob.arrayBuffer();
        return asset.buffer;
      }
      if (Array.isArray(value)) {
        const out = [];
        for (const item of value) out.push(await unpack(item, depth + 1));
        return out;
      }
      const out = {};
      for (const [key, child] of Object.entries(value)) {
        validKey(key);
        out[key] = await unpack(child, depth + 1);
      }
      return out;
    }
    checkAbort(options.signal);
    const record = await unpack(manifest.document);
    validateMeta(record && record.metaRecord);
    if (!record.blobsRecord || typeof record.blobsRecord !== 'object' || Array.isArray(record.blobsRecord)) {
      throw new Error('Imagens do projeto ausentes.');
    }
    return record;
  }

  global.SplitMergeProjectArchive = { encode, decode, validateMeta, MIME, MAX_ARCHIVE_BYTES };
})(typeof window !== 'undefined' ? window : globalThis);
