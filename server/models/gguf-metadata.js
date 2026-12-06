import fsp from 'node:fs/promises';
import path from 'node:path';
import { listSplitGgufSiblings } from './split-gguf.js';

const GGUF_MAGIC = 0x46554747; 

const MAX_HEADER_BYTES = 64 * 1024 * 1024;
const INITIAL_READ_BYTES = 1024 * 1024;

const VALUE_TYPE = {
  UINT8: 0,
  INT8: 1,
  UINT16: 2,
  INT16: 3,
  UINT32: 4,
  INT32: 5,
  FLOAT32: 6,
  BOOL: 7,
  STRING: 8,
  ARRAY: 9,
  UINT64: 10,
  INT64: 11,
  FLOAT64: 12,
};

/**
 * @type {Record<number, [number, number]>}
 */
const GGML_TYPE_SIZES = {
  0: [1, 4], 
  1: [1, 2], 
  2: [32, 18], 
  3: [32, 20], 
  6: [32, 22], 
  7: [32, 24], 
  8: [32, 34], 
  9: [32, 36], 
  10: [256, 84], 
  11: [256, 110], 
  12: [256, 144], 
  13: [256, 176], 
  14: [256, 210], 
  15: [256, 292], 
  16: [256, 66], 
  17: [256, 74], 
  18: [256, 98], 
  19: [256, 50], 
  20: [32, 18], 
  21: [256, 110], 
  22: [256, 82], 
  23: [256, 136], 
  24: [1, 1], 
  25: [1, 2], 
  26: [1, 4], 
  27: [1, 8], 
  28: [1, 8], 
  29: [256, 56], 
  30: [1, 2], 
  34: [256, 54], 
  35: [256, 66], 
  39: [32, 17], 
};

// ── Reader ───────────────────────────────────────────────────────────────────

class HeaderReader {
  /** @param {import('node:fs/promises').FileHandle} handle */
  constructor(handle, fileSize) {
    this.handle = handle;
    this.fileSize = fileSize;
    this.buffer = Buffer.alloc(0);
    this.offset = 0;
  }

  /**
 * @param {number} count
 */
  async ensure(count) {
    const needed = this.offset + count;
    if (needed <= this.buffer.length) return;
    if (needed > MAX_HEADER_BYTES) throw new Error('GGUF header exceeds size limit');

    let target = Math.max(needed, this.buffer.length * 2, INITIAL_READ_BYTES);
    target = Math.min(target, this.fileSize, MAX_HEADER_BYTES);
    if (target <= this.buffer.length) throw new Error('GGUF header truncated');

    const next = Buffer.alloc(target);
    const { bytesRead } = await this.handle.read(next, 0, target, 0);
    if (bytesRead < needed) throw new Error('GGUF header truncated');
    this.buffer = bytesRead === target ? next : next.subarray(0, bytesRead);
  }

  async u8() {
    await this.ensure(1);
    const value = this.buffer.readUInt8(this.offset);
    this.offset += 1;
    return value;
  }

  async u16() {
    await this.ensure(2);
    const value = this.buffer.readUInt16LE(this.offset);
    this.offset += 2;
    return value;
  }

  async u32() {
    await this.ensure(4);
    const value = this.buffer.readUInt32LE(this.offset);
    this.offset += 4;
    return value;
  }

  async i32() {
    await this.ensure(4);
    const value = this.buffer.readInt32LE(this.offset);
    this.offset += 4;
    return value;
  }

  async f32() {
    await this.ensure(4);
    const value = this.buffer.readFloatLE(this.offset);
    this.offset += 4;
    return value;
  }

  async f64() {
    await this.ensure(8);
    const value = this.buffer.readDoubleLE(this.offset);
    this.offset += 8;
    return value;
  }

  async u64() {
    await this.ensure(8);
    const value = this.buffer.readBigUInt64LE(this.offset);
    this.offset += 8;
    return Number(value);
  }

  async i64() {
    await this.ensure(8);
    const value = this.buffer.readBigInt64LE(this.offset);
    this.offset += 8;
    return Number(value);
  }

  async string() {
    const length = await this.u64();
    if (length < 0 || length > MAX_HEADER_BYTES) throw new Error('GGUF string length invalid');
    await this.ensure(length);
    const value = this.buffer.toString('utf8', this.offset, this.offset + length);
    this.offset += length;
    return value;
  }

  async skipString() {
    const length = await this.u64();
    if (length < 0 || length > MAX_HEADER_BYTES) throw new Error('GGUF string length invalid');
    await this.ensure(length);
    this.offset += length;
  }
}

// ── Scalars ──────────────────────────────────────────────────────────────────

/**
 * @param {HeaderReader} reader
 * @param {number} type
 */
async function readScalar(reader, type) {
  switch (type) {
    case VALUE_TYPE.UINT8:
      return reader.u8();
    case VALUE_TYPE.INT8:
      return (await reader.u8()) << 24 >> 24;
    case VALUE_TYPE.UINT16:
      return reader.u16();
    case VALUE_TYPE.INT16:
      return (await reader.u16()) << 16 >> 16;
    case VALUE_TYPE.UINT32:
      return reader.u32();
    case VALUE_TYPE.INT32:
      return reader.i32();
    case VALUE_TYPE.FLOAT32:
      return reader.f32();
    case VALUE_TYPE.BOOL:
      return (await reader.u8()) !== 0;
    case VALUE_TYPE.STRING:
      return reader.string();
    case VALUE_TYPE.UINT64:
      return reader.u64();
    case VALUE_TYPE.INT64:
      return reader.i64();
    case VALUE_TYPE.FLOAT64:
      return reader.f64();
    default:
      throw new Error(`Unknown GGUF value type ${type}`);
  }
}

/**
 * @param {HeaderReader} reader
 * @param {number} type
 */
async function readValue(reader, type) {
  if (type !== VALUE_TYPE.ARRAY) return readScalar(reader, type);

  const itemType = await reader.u32();
  const count = await reader.u64();
  if (count < 0 || count > 1e8) throw new Error('GGUF array length invalid');

  const collect = count <= 1024 && itemType !== VALUE_TYPE.ARRAY && itemType !== VALUE_TYPE.STRING;
  const items = [];
  for (let i = 0; i < count; i += 1) {
    if (itemType === VALUE_TYPE.STRING) {
      await reader.skipString();
      continue;
    }
    if (itemType === VALUE_TYPE.ARRAY) throw new Error('Nested GGUF arrays are not supported');
    const value = await readScalar(reader, itemType);
    if (collect) items.push(value);
  }
  return collect ? items : { arrayLength: count };
}

/** @param {unknown} value */
function asNumber(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (Array.isArray(value)) {
    const nums = value.filter((v) => typeof v === 'number' && Number.isFinite(v));
    return nums.length ? Math.max(...nums) : 0;
  }
  return 0;
}

/** @param {unknown} value */
function countPositiveEntries(value) {
  if (!Array.isArray(value)) return 0;
  return value.filter((v) => typeof v === 'number' && Number.isFinite(v) && v > 0).length;
}

// ── Hybrid ───────────────────────────────────────────────────────────────────

/**
 * @param {number} nLayers
 * @param {number} interval
 * @param {number} [nextn]
 */
export function countHybridFullAttentionLayers(nLayers, interval, nextn = 0) {
  if (!(nLayers > 0)) return 0;
  if (!(interval > 1)) return nLayers;
  const extra = Math.max(0, nextn);
  const trunk = Math.max(0, nLayers - extra);
  let full = 0;
  for (let i = 0; i < trunk; i += 1) {
    if ((i + 1) % interval === 0) full += 1;
  }
  return full + extra;
}

/**
 * @param {unknown} value
 * @param {number} nLayers
 */
function countNonRecurrentLayers(value, nLayers) {
  if (!Array.isArray(value) || value.length === 0) return 0;
  if (value.every((v) => typeof v === 'boolean')) {
    return Math.max(0, Math.min(nLayers, value.filter((v) => !v).length));
  }
  if (value.every((v) => typeof v === 'number' && Number.isFinite(v))) {
    return Math.max(0, Math.min(nLayers, value.filter((v) => v === 0).length));
  }
  return 0;
}

/**
 * @param {unknown} value
 * @param {number} nLayers
 * @returns {{ swaPeriod: number, fullLayers: number }}
 */
function readSwaPattern(value, nLayers) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return { swaPeriod: value, fullLayers: 0 };
  }
  if (Array.isArray(value) && value.length > 0 && value.every((v) => typeof v === 'boolean')) {
    const windowed = value.filter(Boolean).length;
    return { swaPeriod: 0, fullLayers: Math.max(0, Math.min(nLayers, value.length - windowed)) };
  }
  return { swaPeriod: 0, fullLayers: 0 };
}

/**
 * @param {string} arch
 * @param {number} nLayers
 * @param {Record<string, unknown>} kv
 * @param {{ swaPeriod: number, fullLayers: number }} swa
 * @param {GgufTensorSummary} tensors
 */
function resolveHybridAttention(arch, nLayers, kv, swa, tensors) {
  let fullLayers = swa.fullLayers;
  let swaPeriod = swa.swaPeriod;
  const interval = asNumber(kv[`${arch}.full_attention_interval`]);
  const nextn = asNumber(kv[`${arch}.nextn_predict_layers`]);

  if (!fullLayers) {
    const kvHeads = kv[`${arch}.attention.head_count_kv`];
    const positive = countPositiveEntries(kvHeads);
    if (Array.isArray(kvHeads) && positive > 0 && positive < nLayers) {
      fullLayers = positive;
    }
  }

  if (!fullLayers) {
    fullLayers = countNonRecurrentLayers(kv[`${arch}.attention.recurrent_layers`], nLayers);
  }

  if (!fullLayers && tensors.ssmLayerCount > 0 && tensors.ssmLayerCount < nLayers) {
    fullLayers = nLayers - tensors.ssmLayerCount;
  }

  if (interval > 1) {
    if (!swaPeriod) swaPeriod = interval;
    if (!fullLayers) fullLayers = countHybridFullAttentionLayers(nLayers, interval, nextn);
  }

  return {
    swaPeriod,
    fullLayers,
    fullAttentionInterval: interval > 1 ? interval : 0,
    nextnPredictLayers: nextn > 0 ? nextn : 0,
  };
}

/**
 * @typedef {object} GgufTensorSummary
 * @property {number} layerBytes
 * @property {number} fixedBytes Embedding / output tensors, minus `hostResidentBytes`.
 * @property {number} hostResidentBytes Tensors llama.cpp keeps in host memory at every `-ngl`.
 * @property {number} expertBytes MoE expert tensors (`*_exps`), a subset of `layerBytes`.
 * @property {number} tokenEmbdBytes `token_embd.weight`, a subset of `fixedBytes`.
 * @property {number} outputBytes `output.weight`, a subset of `fixedBytes`; 0 when embeddings are tied.
 * @property {number} lastBlockIndex Highest `blk.N` index in this file (-1 when none).
 * @property {number} lastBlockBytes Tensor bytes of that block — the MTP layer when the model has one.
 * @property {number} nVocab
 * @property {number} ssmLayerCount
 * @property {boolean} pleOnly
 */

/**
 * Tensors llama.cpp never offloads: the per-layer / n-gram embedding table (Gemma 3n, Qwen4)
 * is a row lookup, so it stays on the CPU (mmapped, lazily read) whatever `-ngl` says.
 * Counting it as VRAM made Qwen4-35B-A3B look 11 GB larger on the GPU than it is.
 */
const HOST_RESIDENT_TENSORS = new Set(['per_layer_token_embd.weight']);

/** MoE expert weights — what `--n-cpu-moe` and `--fit` move to system RAM first. */
const EXPERT_TENSOR = /\.ffn_(?:gate|up|down|gate_up)_exps\./;

/**
 * @param {HeaderReader} reader
 * @param {number} tensorCount
 * @returns {Promise<GgufTensorSummary>}
 */
async function readTensorIndex(reader, tensorCount) {
  let layerBytes = 0;
  let fixedBytes = 0;
  let hostResidentBytes = 0;
  let expertBytes = 0;
  let tokenEmbdBytes = 0;
  let outputBytes = 0;
  let lastBlockIndex = -1;
  let lastBlockBytes = 0;
  let nVocab = 0;
  let pleOnly = false;
  const ssmLayers = new Set();

  for (let i = 0; i < tensorCount; i += 1) {
    const name = await reader.string();
    if (tensorCount === 1) pleOnly = name === 'per_layer_token_embd.weight';
    const nDims = await reader.u32();
    if (nDims > 4) throw new Error('GGUF tensor rank invalid');
    const dims = [];
    for (let d = 0; d < nDims; d += 1) dims.push(await reader.u64());
    const type = await reader.u32();
    await reader.u64(); 

    const elements = dims.reduce((acc, d) => acc * d, 1);
    const [blockSize, blockBytes] = GGML_TYPE_SIZES[type] ?? [1, 4];
    const bytes = (elements / blockSize) * blockBytes;

    if (HOST_RESIDENT_TENSORS.has(name)) {
      hostResidentBytes += bytes;
    } else if (name.startsWith('blk.')) {
      layerBytes += bytes;
      if (EXPERT_TENSOR.test(name)) expertBytes += bytes;
      const dot = name.indexOf('.', 4);
      const idx = dot > 4 ? Number(name.slice(4, dot)) : NaN;
      if (Number.isInteger(idx) && name.includes('.ssm_')) ssmLayers.add(idx);
      if (Number.isInteger(idx) && idx > lastBlockIndex) {
        lastBlockIndex = idx;
        lastBlockBytes = 0;
      }
      if (idx === lastBlockIndex) lastBlockBytes += bytes;
    } else {
      fixedBytes += bytes;
      if (name === 'token_embd.weight') tokenEmbdBytes += bytes;
      if (name === 'output.weight') outputBytes += bytes;
    }

    if (name === 'token_embd.weight' && dims.length >= 2) nVocab = dims[1];
  }

  return {
    layerBytes,
    fixedBytes,
    hostResidentBytes,
    expertBytes,
    tokenEmbdBytes,
    outputBytes,
    lastBlockIndex,
    lastBlockBytes,
    nVocab,
    ssmLayerCount: ssmLayers.size,
    pleOnly,
  };
}

// ── Header ───────────────────────────────────────────────────────────────────

/**
 * @typedef {object} GgufMetadata
 * @property {string} arch
 * @property {string} [tokenizerPre]
 * @property {boolean} [pleOnly]
 * @property {number} nLayers
 * @property {number} nHead
 * @property {number} nKvHeads
 * @property {number} headDim
 * @property {number} nEmbd
 * @property {number} nVocab
 * @property {number} nExperts
 * @property {number} swaWindow
 * @property {number} swaPeriod
 * @property {number} nFullAttentionLayers
 * @property {number} fullAttentionInterval
 * @property {number} swaHeadDim
 * @property {number} indexerKeyLength `{arch}.attention.indexer.key_length` (sparse-attention indexer cache).
 * @property {number} trainCtx
 * @property {number} layerBytes
 * @property {number} fixedBytes
 * @property {number} hostResidentBytes
 * @property {number} expertBytes
 * @property {number} tokenEmbdBytes
 * @property {number} outputBytes
 * @property {number} lastBlockIndex
 * @property {number} lastBlockBytes
 * @property {number} splitCount
 * @property {number} fileSizeBytes
 */

/**
 * @param {string} filePath
 * @returns {Promise<GgufMetadata>}
 */
export async function parseGgufHeader(filePath) {
  const handle = await fsp.open(filePath, 'r');
  try {
    const stat = await handle.stat();
    return await parseGgufHeaderFromSource(handle, stat.size);
  } finally {
    await handle.close();
  }
}

/**
 * Parse a GGUF header from any byte source with a FileHandle-style `read` — a local file, or
 * HTTP range reads of a Hugging Face file (see hf-gguf-meta.js), which is how Discover sizes a
 * model before it is downloaded.
 * @param {{ read: (buffer: Buffer, offset: number, length: number, position: number) => Promise<{ bytesRead: number }> }} source
 * @param {number} size Total file size in bytes.
 * @returns {Promise<GgufMetadata>}
 */
export async function parseGgufHeaderFromSource(source, size) {
  const reader = new HeaderReader(source, size);

  if ((await reader.u32()) !== GGUF_MAGIC) throw new Error('Not a GGUF file');
  const version = await reader.u32();
  if (version < 2 || version > 3) throw new Error(`Unsupported GGUF version ${version}`);

  const tensorCount = await reader.u64();
  const kvCount = await reader.u64();
  if (tensorCount > 1e6 || kvCount > 1e5) throw new Error('GGUF header counts invalid');

  /** @type {Record<string, unknown>} */
  const kv = {};
  for (let i = 0; i < kvCount; i += 1) {
    const key = await reader.string();
    const type = await reader.u32();
    kv[key] = await readValue(reader, type);
  }

  const arch = typeof kv['general.architecture'] === 'string' ? kv['general.architecture'] : '';
  const tokenizerPre = kv['tokenizer.ggml.pre'];
  const tensors = await readTensorIndex(reader, tensorCount);

  const nLayers = asNumber(kv[`${arch}.block_count`]);
  const nEmbd = asNumber(kv[`${arch}.embedding_length`]);
  const nHead = asNumber(kv[`${arch}.attention.head_count`]);
  const nKvHeadsRaw = asNumber(kv[`${arch}.attention.head_count_kv`]);
  const nKvHeads = nKvHeadsRaw > 0 ? nKvHeadsRaw : nHead;
  const keyLength = asNumber(kv[`${arch}.attention.key_length`]);
  const headDim = keyLength > 0 ? keyLength : nHead > 0 ? Math.floor(nEmbd / nHead) : 0;
  const swaKeyLength = asNumber(kv[`${arch}.attention.key_length_swa`]);
  const swa = readSwaPattern(kv[`${arch}.attention.sliding_window_pattern`], nLayers);
  const hybrid = resolveHybridAttention(arch, nLayers, kv, swa, tensors);

  const tokens = kv['tokenizer.ggml.tokens'];
  const tokenCount =
    tokens && typeof tokens === 'object' && 'arrayLength' in tokens
      ? Number(tokens.arrayLength)
      : 0;

  return {
    arch,
    ...(typeof tokenizerPre === 'string' ? { tokenizerPre } : {}),
    ...(tensors.pleOnly ? { pleOnly: true } : {}),
    nLayers,
    nHead,
    nKvHeads,
    headDim,
    nEmbd,
    nVocab: tensors.nVocab || asNumber(kv[`${arch}.vocab_size`]) || tokenCount,
    nExperts: asNumber(kv[`${arch}.expert_count`]),
    swaWindow: asNumber(kv[`${arch}.attention.sliding_window`]),
    swaPeriod: hybrid.swaPeriod,
    nFullAttentionLayers: hybrid.fullLayers,
    fullAttentionInterval: hybrid.fullAttentionInterval,
    nextnPredictLayers: hybrid.nextnPredictLayers,
    swaHeadDim: swaKeyLength,
    indexerKeyLength: asNumber(kv[`${arch}.attention.indexer.key_length`]),
    trainCtx: asNumber(kv[`${arch}.context_length`]),
    layerBytes: tensors.layerBytes,
    fixedBytes: tensors.fixedBytes,
    hostResidentBytes: tensors.hostResidentBytes,
    expertBytes: tensors.expertBytes,
    tokenEmbdBytes: tensors.tokenEmbdBytes,
    outputBytes: tensors.outputBytes,
    lastBlockIndex: tensors.lastBlockIndex,
    lastBlockBytes: tensors.lastBlockBytes,
    splitCount: Math.max(1, asNumber(kv['split.count'])),
    fileSizeBytes: size,
  };
}

/** @type {Map<string, GgufMetadata>} */
const cache = new Map();
const CACHE_LIMIT = 64;

/**
 * @param {string} filePath
 * @returns {Promise<GgufMetadata | null>}
 */
export async function readGgufMetadata(filePath) {
  const resolved = path.resolve(String(filePath || ''));
  if (!/\.gguf(?:_file)?$/i.test(resolved)) return null;

  let stat;
  try {
    stat = await fsp.stat(resolved);
    if (!stat.isFile()) return null;
  } catch {
    return null;
  }

  const key = `${resolved}:${stat.size}:${stat.mtimeMs}`;
  const hit = cache.get(key);
  if (hit) return hit;

  let parsed;
  try {
    parsed = await parseGgufHeader(resolved);
  } catch {
    return null;
  }

  if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value);
  cache.set(key, parsed);
  return parsed;
}

/** Per-tensor byte totals that add up across the shards of a split GGUF. */
const SUMMED_TENSOR_FIELDS = [
  'layerBytes', 'fixedBytes', 'hostResidentBytes', 'expertBytes', 'tokenEmbdBytes', 'outputBytes',
];

/**
 * Fold one shard's tensor bytes into the shard-00001 header. Only shard 00001 carries the
 * architecture keys, so everything else comes from `base`.
 * @param {GgufMetadata} base
 * @param {Partial<GgufMetadata> | null | undefined} shard
 * @returns {GgufMetadata}
 */
export function addShardTensorBytes(base, shard) {
  if (!shard) return base;
  const out = { ...base };
  for (const field of SUMMED_TENSOR_FIELDS) {
    out[field] = (Number(base[field]) || 0) + (Number(shard[field]) || 0);
  }
  // The last block may sit in any shard, or straddle two.
  const baseLast = Number.isInteger(base.lastBlockIndex) ? base.lastBlockIndex : -1;
  const shardLast = Number.isInteger(shard.lastBlockIndex) ? shard.lastBlockIndex : -1;
  if (shardLast > baseLast) {
    out.lastBlockIndex = shardLast;
    out.lastBlockBytes = Number(shard.lastBlockBytes) || 0;
  } else if (shardLast === baseLast && shardLast >= 0) {
    out.lastBlockBytes = (Number(base.lastBlockBytes) || 0) + (Number(shard.lastBlockBytes) || 0);
  }
  return out;
}

/**
 * Header facts for the whole model: shard 00001's header with every sibling shard's tensor
 * bytes added in. A single-file GGUF reads exactly like readGgufMetadata. Siblings that are
 * missing or unreadable are skipped — the estimate degrades, the read does not fail.
 * @param {string} filePath
 * @returns {Promise<GgufMetadata | null>}
 */
export async function readSplitGgufMetadata(filePath) {
  const head = await readGgufMetadata(filePath);
  if (!head || !(head.splitCount > 1)) return head;
  let siblings = [];
  try {
    siblings = await listSplitGgufSiblings(path.resolve(filePath), head.splitCount, { allowMissingLast: true });
  } catch {
    return head;
  }
  let merged = head;
  for (const sibling of siblings) {
    merged = addShardTensorBytes(merged, await readGgufMetadata(sibling.filePath));
  }
  return merged;
}

export function clearGgufMetadataCache() {
  cache.clear();
}
