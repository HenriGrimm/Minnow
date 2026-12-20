/** @typedef {import('./model-geometry.d.mts').ModelGeometry} ModelGeometry */

// ── Constants ────────────────────────────────────────────────────────────────

/** @typedef {string | { k?: string, v?: string }} KvCacheType */

export const GIB = 1024 ** 3;

export const KV_TYPE_BYTES = {
  f32: 4,
  f16: 2,
  bf16: 2,
  q8_0: 34 / 32,
  q5_1: 24 / 32,
  q5_0: 22 / 32,
  q4_1: 20 / 32,
  q4_0: 18 / 32,
  iq4_nl: 18 / 32,
  // TurboQuant cache types from llama.cpp forks such as turbo3-cuda, bits per value / 8.
  turbo4: 4.25 / 8,
  turbo3: 3.125 / 8,
  turbo3_tcq: 3.25 / 8,
  turbo2: 2.125 / 8,
  turbo2_tcq: 2.25 / 8,
  'turbo1.5': 2 / 8,
};

/**
 * GiB of weights per billion parameters, measured from published GGUF builds rather than
 * derived from the nominal bit width.
 *
 * Two corrections are baked in. A k-quant file is larger than its name implies, because the
 * token embedding and output head are kept at higher precision — Q4_K_M lands near 4.9
 * bits/weight, not 4. And a "byte per weight" is 1e9 bytes per billion parameters, which is
 * 0.931 GiB, so a table written in bytes/weight overstates every entry by 7% once the number
 * is compared against a VRAM figure the OS reports in GiB.
 *
 * These only matter for models that are not downloaded yet; anything on disk is measured.
 */
export const WEIGHT_GIB_PER_BILLION = {
  F32: 3.73,
  F16: 1.86,
  BF16: 1.86,
  Q8_0: 0.99,
  FP8: 0.95,
  INT8: 0.95,
  W8A8: 0.95,
  W8A16: 0.95,
  'AWQ-8bit': 0.95,
  'GPTQ-Int8': 0.95,
  'mlx-8bit': 0.97,
  'FP8-Mixed': 0.95,
  Q6_K: 0.77,
  'mlx-6bit': 0.74,
  Q5_K_M: 0.67,
  Q5_K_S: 0.65,
  Q4_K_M: 0.57,
  Q4_K_S: 0.54,
  Q4_0: 0.54,
  IQ4_XS: 0.52,
  Q3_K_M: 0.47,
  IQ3_XXS: 0.38,
  Q2_K: 0.37,
  IQ2_XXS: 0.28,
  FP4: 0.53,
  NVFP4: 0.53,
  MXFP4: 0.53,
  NF4: 0.53,
  INT4: 0.53,
  W4A16: 0.53,
  'AWQ-4bit': 0.53,
  'GPTQ-Int4': 0.53,
  'mlx-4bit': 0.55,
  'FP4-MoE-Mixed': 0.55,
};

/** Fallback when a quant label is not in the table (assume a 4-bit k-quant). */
export const DEFAULT_WEIGHT_GIB_PER_BILLION = 0.57;

/**
 * Persistent per-device backend allocations that exist before any tensor is loaded:
 * driver context, BLAS workspaces, allocator slack. Measured as the gap between
 * llama.cpp's own buffer accounting and process VRAM use.
 */
const BACKEND_OVERHEAD_GIB = {
  cuda: 0.3,
  rocm: 0.35,
  hip: 0.35,
  vulkan: 0.25,
  sycl: 0.25,
  metal: 0.08,
  mps: 0.08,
  cpu: 0.06,
};

/** Host-side allocations that exist for any run, GPU or not. */
export const HOST_OVERHEAD_GIB = 0.15;

/** llama.cpp's default micro-batch (`-ub`). */
export const DEFAULT_UBATCH = 512;

/**
 * Compute buffer a vision projector (`--mmproj`) reserves on its device, on top of its weights.
 * llama.cpp sizes it for the largest image the projector accepts: Qwen4-35B-A3B's mmproj-F16
 * reserved 248 MiB on CUDA (warmup at 1472x1472, llama.cpp b12973), and llama.cpp's own
 * worst-case figure for that projector was weights + 273 MiB of compute across GPU and host.
 */
export const MMPROJ_COMPUTE_BYTES = 256 * 1024 * 1024;

/**
 * Memory a vision projector needs once attached: its file plus its compute buffer.
 * @param {number} fileBytes size of the `mmproj*.gguf` on disk
 * @returns {number} 0 when there is no projector
 */
export function projectorBytesFor(fileBytes) {
  const bytes = Math.max(0, Number(fileBytes) || 0);
  return bytes > 0 ? bytes + MMPROJ_COMPUTE_BYTES : 0;
}

/**
 * Live `ubatch x n_embd` f32 tensors in a llama-family graph. The graph is reserved for the
 * worst case, so this counts concurrent scratch across attention and FFN, not the total.
 */
const GRAPH_SCRATCH_TENSORS = 6;

/**
 * Reserved-graph bytes per vocabulary entry per micro-batch token. Measured on llama.cpp b12973
 * (CUDA, flash attention): Qwen4-35B-A3B and Qwen3.5-9B (248k vocab) reserve 0.33 MiB per
 * batch token, Gemma-4-26B-A4B (262k) 0.41 MiB, i.e. ~1.4-1.6 B. The old 4 B (one f32 logits
 * row per batch token) tripled the buffer: llama.cpp keeps logits for the outputs only.
 */
const GRAPH_VOCAB_BYTES = 1.6;

// ── KV cache ─────────────────────────────────────────────────────────────────

/** @param {string | null | undefined} cacheType */
export function kvElementBytes(cacheType) {
  const key = String(cacheType ?? 'f16').toLowerCase();
  return KV_TYPE_BYTES[key] ?? KV_TYPE_BYTES.f16;
}

/**
 * K and V element sizes. llama.cpp *can* quantize the two caches independently
 * (`--cache-type-k` / `--cache-type-v`), but Minnow launches matching types only —
 * mixed pairs fragment the CUDA flash-attn graph. A `{k, v}` pair is still accepted
 * here so occupancy estimates of a saved mismatch stay honest. A plain string means
 * both sides share it.
 * @param {KvCacheType | null | undefined} cacheType
 * @returns {{ k: number, v: number }}
 */
export function kvElementBytesPair(cacheType) {
  if (cacheType && typeof cacheType === 'object') {
    return { k: kvElementBytes(cacheType.k), v: kvElementBytes(cacheType.v) };
  }
  const both = kvElementBytes(cacheType);
  return { k: both, v: both };
}

/**
 * Full-attention layers in a model — the ones whose cache grows with context. Sliding-window
 * layers never exceed their window no matter how long the context gets.
 *
 * An exact per-layer count from the GGUF header wins; otherwise 1 layer in `swaPeriod` keeps
 * full attention, and a `swaPeriod` of 1 means the model has no windowing at all.
 * @param {ModelGeometry} geometry
 */
export function fullAttentionLayers(geometry) {
  if (geometry.nFullAttentionLayers && geometry.nFullAttentionLayers > 0) {
    return Math.min(geometry.nLayers, geometry.nFullAttentionLayers);
  }
  const period = geometry.swaPeriod > 1 ? geometry.swaPeriod : 1;
  if (period <= 1) return geometry.nLayers;
  return Math.ceil(geometry.nLayers / period);
}

/**
 * KV cache bytes for a context length.
 *
 * K and V are summed separately because llama.cpp lets them carry different quantizations.
 * Sliding-window layers are charged for their window plus one micro-batch of headroom,
 * which is what llama.cpp allocates for them, and use their own head size when the
 * architecture narrows them.
 * @param {ModelGeometry} geometry
 * @param {number} ctx
 * @param {KvCacheType} [cacheType]
 * @param {{ ubatch?: number, parallel?: number, swaFull?: boolean }} [opts]
 */
export function kvCacheBytes(geometry, ctx, cacheType = 'f16', opts = {}) {
  const tokens = Math.max(0, ctx);
  if (!tokens) return 0;
  const ubatch = opts.ubatch ?? DEFAULT_UBATCH;
  const { k: kBytes, v: vBytes } = kvElementBytesPair(cacheType);
  const kvBytes = kBytes + vBytes;

  const fullLayers = fullAttentionLayers(geometry);
  const windowedLayers = geometry.nLayers - fullLayers;
  const windowTokens = opts.swaFull
    ? tokens
    : Math.min(tokens, (geometry.swaWindow || 0) + ubatch);
  const swaHeadDim = geometry.swaHeadDim || geometry.headDim;

  const fullBytes = kvBytes * geometry.nKvHeads * geometry.headDim;
  const windowBytes = kvBytes * geometry.nKvHeads * swaHeadDim;

  return (
    fullBytes * fullLayers * tokens +
    windowBytes * windowedLayers * windowTokens +
    indexerBytesPerToken(geometry) * tokens
  );
}

/** llama.cpp stores the sparse-attention indexer keys as f32, whatever `--cache-type-k` says. */
const INDEXER_ELEMENT_BYTES = 4;

/**
 * Indexer cache bytes per token (sparse-attention models such as Qwen4): one f32 key of
 * `indexerKeyLength` per full-attention layer. Measured against llama-server's own
 * "indexer KV cache" line (1280 MiB at 262144 tokens over 10 layers of 128).
 * @param {ModelGeometry} geometry
 */
function indexerBytesPerToken(geometry) {
  const width = Number(geometry.indexerKeyLength) || 0;
  if (!(width > 0)) return 0;
  return width * INDEXER_ELEMENT_BYTES * fullAttentionLayers(geometry);
}

/**
 * Bytes of KV cache added per extra token of context — the number that makes "can I raise
 * the context?" answerable without re-running the whole estimate. Windowed layers contribute
 * nothing here; their cost is a fixed floor, not a slope.
 * @param {ModelGeometry} geometry
 * @param {KvCacheType} [cacheType]
 */
export function kvBytesPerToken(geometry, cacheType = 'f16') {
  const { k, v } = kvElementBytesPair(cacheType);
  return (
    (k + v) * fullAttentionLayers(geometry) * geometry.nKvHeads * geometry.headDim +
    indexerBytesPerToken(geometry)
  );
}

/**
 * Compute-graph buffer. Dominated by a vocabulary-sized term (`n_vocab x ubatch`), which is why
 * a 0.6B model with a 152k vocabulary reserves nearly as much scratch as an 8B one.
 *
 * Assumes flash attention, which is llama.cpp's default (`--flash-attn auto`). Without it the
 * graph also holds `n_head x ctx x ubatch` attention scores, which at long context is larger
 * than everything else here combined.
 * @param {ModelGeometry} geometry
 * @param {{ ubatch?: number }} [opts]
 */
export function computeBufferBytes(geometry, opts = {}) {
  const ubatch = opts.ubatch ?? DEFAULT_UBATCH;
  const logits = geometry.nVocab * ubatch * GRAPH_VOCAB_BYTES;
  const scratch = ubatch * geometry.nEmbd * 4 * GRAPH_SCRATCH_TENSORS;
  return logits + scratch;
}

/** Draft-context compute buffer as a share of the target's at the default micro-batch. */
const MTP_DRAFT_COMPUTE_SHARE = 0.56;

/** Only use the Metal calibration for the measured Qwen4-35B sparse attention layout. */
export function isQwen4Metal(geometry, backend) {
  return String(backend).toLowerCase().includes('metal') && geometry.indexerKeyLength === 128 &&
    geometry.nEmbd === 2048 && geometry.nKvHeads === 2 && geometry.headDim === 256;
}

/**
 * llama.cpp b12973 on M5 Max reserves sparse attention scratch for the longest
 * sequence each slot can see. With a 2048 micro-batch, moving a shared four-slot
 * pool from 576 Ki to 1024 Ki tokens added 7427 MiB (target) and 5627 MiB (draft).
 * Approximate bytes per sequence-token × batch-token from those slopes and the
 * one-slot trace. Separate partitions only need their own sequence length.
 * @param {MemoryEstimateInput} input
 * @param {number} ctx
 * @param {number} ubatch
 */
function qwen4MetalBuffers(input, ctx, ubatch) {
  const { geometry } = input;
  const slots = Math.max(1, Math.trunc(Number(input.parallel) || 1));
  const sequence = input.kvUnified ? ctx : Math.ceil(ctx / slots);
  // Scratch does not fall in proportion to smaller batches. At -ub 512, two
  // shared slots and 278528 tokens, both graphs still reserved ~1.35 GiB each.
  const cells = sequence * Math.max(1024, ubatch);
  const target = cells * (2 + 1.5 * slots);
  const draft = cells * Math.max(3.5, 2.25 + slots);

  // GGUF includes the prediction block in its full-attention count. Charge
  // that cache once, only when MTP runs, and use its own cache precision.
  const heads = geometry.nextnPredictLayers || 0;
  const mainLayers = Math.max(0, fullAttentionLayers(geometry) - heads);
  const cache = (/** @type {KvCacheType | undefined} */ type) => {
    const { k, v } = kvElementBytesPair(type);
    return (k + v) * geometry.nKvHeads * geometry.headDim +
      geometry.indexerKeyLength * INDEXER_ELEMENT_BYTES;
  };
  const mtp = input.mtp === true && heads > 0;
  return {
    kvPerToken: mainLayers * cache(input.cacheType) + (mtp ? heads * cache(input.draftCacheType) : 0),
    // The recurrent layers reserve ~68 MiB per slot independent of context.
    compute: computeBufferBytes(geometry, { ubatch }) + target + slots * 68 * 1024 ** 2 +
      (mtp ? draft + computeBufferBytes(geometry) * MTP_DRAFT_COMPUTE_SHARE : 0),
  };
}

/**
 * The second llama.cpp context `--spec-type draft-mtp` creates: a KV cache (plus indexer keys)
 * for each MTP block at the full `-c`, and its own compute graph. The cache is f16 unless
 * `--spec-draft-type-k/v` set it; Auto sets it to the main KV type. Measured on Qwen4-35B-A3B
 * at 37888 tokens: 74 + 18.5 MiB of f16 KV and a 118 MiB compute buffer next to the target's 211.
 * @param {ModelGeometry} geometry
 * @param {number} ctx
 * @param {string | { k: string, v: string }} [cacheType] Draft KV type; default f16.
 */
export function mtpDraftContextBytes(geometry, ctx, cacheType = 'f16') {
  const heads = Math.max(0, Math.trunc(Number(geometry.nextnPredictLayers) || 0));
  if (!heads) return 0;
  const { k, v } = kvElementBytesPair(cacheType);
  const kvPerToken = (k + v) * geometry.nKvHeads * geometry.headDim +
    (Number(geometry.indexerKeyLength) || 0) * INDEXER_ELEMENT_BYTES;
  return heads * kvPerToken * Math.max(0, ctx) + computeBufferBytes(geometry) * MTP_DRAFT_COMPUTE_SHARE;
}

/**
 * @param {string | null | undefined} backend
 * @param {number} [deviceCount]
 */
export function backendOverheadBytes(backend, deviceCount = 1) {
  const key = String(backend ?? 'cpu').toLowerCase();
  const perDevice = BACKEND_OVERHEAD_GIB[key] ?? BACKEND_OVERHEAD_GIB.cpu;
  return perDevice * Math.max(1, deviceCount) * GIB;
}

/**
 * On-disk weights size for a parameter count and quant tier.
 * @param {number} paramsB
 * @param {string} quant
 * @returns {number} bytes
 */
export function weightsBytesFor(paramsB, quant) {
  const perBillion = WEIGHT_GIB_PER_BILLION[quant] ?? DEFAULT_WEIGHT_GIB_PER_BILLION;
  return Math.max(0, paramsB) * perBillion * GIB;
}

/**
 * @typedef {object} MemoryEstimateInput
 * @property {ModelGeometry} geometry
 * @property {number} weightsBytes Exact file size when the weights are on disk.
 * @property {number} ctx
 * @property {KvCacheType} [cacheType] `--cache-type-k/v`; a single value or a `{k, v}` pair
 *   when they were set independently. Defaults to f16.
 * @property {number} [nGpuLayers] llama.cpp `-ngl`. Undefined or >= nLayers means all.
 * @property {string} [backend] cuda | rocm | vulkan | metal | cpu.
 * @property {number} [deviceCount]
 * @property {number} [ubatch]
 * @property {number} [parallel]
 * @property {boolean} [kvUnified]
 * @property {boolean} [swaFull] `--swa-full`: sliding-window layers hold the full context.
 * @property {number} [draftWeightsBytes] Speculative draft model file size, when one is set.
 * @property {number} [expertsOnHostBytes] MoE expert bytes moved to system RAM (`--n-cpu-moe`,
 *   or what `--fit` spills). Capped at the experts actually on the GPU.
 * @property {boolean} [mtp] `false`: MTP is off, so llama.cpp never loads the MTP block(s)
 *   (`geometry.mtpLayerBytes`). Unset counts them, the safe side. `true` also counts the draft
 *   context MTP runs in (`mtpDraftContextBytes`).
 * @property {KvCacheType} [draftCacheType] KV type of that draft context
 *   (`--spec-draft-type-k/v`); default f16.
 * @property {number} [projectorBytes] Vision projector (`--mmproj`) weights plus its compute
 *   buffer (projectorBytesFor). It runs on the GPU whenever the model does.
 * @property {boolean} [projectorOffload] `false`: `--no-mmproj-offload` keeps the projector in
 *   system RAM, where it does not compete for VRAM.
 * @property {boolean} [hostTableOnDisk] The n-gram / per-layer embedding table is read from the
 *   mapped file on demand (`--lazy-mode on`, or auto on a table over 4 GiB): it costs no RAM.
 */

/**
 * @typedef {object} MemoryEstimate
 * @property {number} vramGb
 * @property {number} ramGb
 * @property {number} totalGb
 * @property {number} vramBytes
 * @property {number} ramBytes
 * @property {number} totalBytes
 * @property {number} kvBytesPerToken
 * @property {number} gpuLayers
 * @property {number} nLayers
 * @property {import('./model-geometry.d.mts').GeometrySource} geometrySource
 * @property {number} fitBytes What must fit the run's budget: on a GPU run, everything except
 *   the weights that live in host memory by design (n-gram embedding tables, spilled experts),
 *   which are not competing for VRAM. Equal to `totalBytes` on a CPU run.
 * @property {{ weightsVram: number, weightsRam: number, weightsHostOnly: number, hostTable: number, hostTableOnDisk: boolean, kvVram: number, kvRam: number, compute: number, overhead: number, projectorVram: number, projectorRam: number }} breakdown Bytes.
 *   `weightsHostOnly` is the part of `weightsRam` that stays in RAM at every `-ngl`.
 */

/** @param {number} bytes */
function toGb(bytes) {
  return Math.round((bytes / GIB) * 10) / 10;
}

/**
 * Split weights between GPU and CPU for a partial offload.
 *
 * llama.cpp moves whole transformer blocks, and the embedding / output tensors only once
 * `-ngl` exceeds the block count. When the GGUF header gave us exact per-tensor sizes we use
 * the real repeating/fixed split; otherwise we fall back to a proportional one, which
 * overstates GPU use for models with a large vocabulary.
 *
 * Host-resident tensors (the n-gram embedding table) never reach the GPU, and spilled MoE
 * experts come off the offloaded blocks; both land in `hostOnly`.
 * @param {ModelGeometry} geometry
 * @param {number} weightsBytes
 * @param {number} gpuLayers
 * @param {boolean} offloadOutput
 * @param {number} expertsOnHostBytes
 * @param {number} [unusedLayerBytes] tensor bytes of blocks llama.cpp skips (the MTP layer)
 */
function splitWeights(geometry, weightsBytes, gpuLayers, offloadOutput, expertsOnHostBytes, unusedLayerBytes = 0) {
  const layerFraction = geometry.nLayers > 0 ? gpuLayers / geometry.nLayers : 0;
  const layerBytes = Math.max(0, geometry.layerBytes ?? 0);
  const hostBytes = Math.max(0, geometry.hostResidentBytes ?? 0);
  const exactTotal = layerBytes + Math.max(0, geometry.fixedBytes ?? 0) + hostBytes;
  // Tensor bytes → file bytes, so every role scales with the real file size.
  const scale = exactTotal > 0 ? weightsBytes / exactTotal : 1;

  let repeating = weightsBytes;
  let fixed = 0;
  let hostResident = 0;
  let inputEmbd = 0;
  if (exactTotal > 0) {
    hostResident = hostBytes * scale;
    repeating = layerBytes * scale;
    fixed = weightsBytes - repeating - hostResident;
    // Skipped blocks are neither loaded nor counted; the rest scales as before.
    const unused = Math.min(repeating, Math.max(0, unusedLayerBytes) * scale);
    repeating -= unused;
    weightsBytes -= unused;
    // The input embedding is a row lookup llama.cpp runs on the CPU from the mapped file.
    inputEmbd = Math.min(fixed, Math.max(0, geometry.inputEmbdBytes ?? 0) * scale);
  }

  const repeatingOnGpu = repeating * layerFraction;
  // Experts on the offloaded blocks, scaled from tensor bytes to file bytes like `repeating`.
  const expertsOnGpu = Math.max(0, geometry.expertBytes ?? 0) * scale * layerFraction;
  const spilled = Math.min(Math.max(0, expertsOnHostBytes || 0) * scale, expertsOnGpu);

  const onGpu = repeatingOnGpu - spilled + (offloadOutput ? fixed - inputEmbd : 0);
  const hostOnly = gpuLayers > 0 ? hostResident + spilled + (offloadOutput ? inputEmbd : 0) : 0;
  return { weightsVram: onGpu, weightsRam: weightsBytes - onGpu, hostOnly, hostTable: hostResident };
}

// ── Estimate ─────────────────────────────────────────────────────────────────

/**
 * Memory needed to run a model at given settings.
 * @param {MemoryEstimateInput} input
 * @returns {MemoryEstimate}
 */
export function estimateRunMemory(input) {
  const { geometry } = input;
  const weightsBytes = Math.max(0, input.weightsBytes || 0);
  const ctx = Math.max(0, input.ctx || 0);
  const ubatch = input.ubatch ?? DEFAULT_UBATCH;
  const requested = input.nGpuLayers ?? geometry.nLayers;
  const gpuLayers = Math.max(0, Math.min(geometry.nLayers, requested));
  // Unset `-ngl` is llama.cpp's "everything": the output and embedding tensors go too.
  const offloadOutput = input.nGpuLayers == null || requested > geometry.nLayers;
  const onGpu = gpuLayers > 0;

  const metal = onGpu && isQwen4Metal(geometry, input.backend)
    ? qwen4MetalBuffers(input, ctx, ubatch) : null;
  const kvTotal = metal ? ctx * metal.kvPerToken : kvCacheBytes(geometry, ctx, input.cacheType, {
    ubatch,
    swaFull: input.swaFull === true,
  });
  const kvVram = geometry.nLayers > 0 ? kvTotal * (gpuLayers / geometry.nLayers) : 0;
  const kvRam = kvTotal - kvVram;

  const split = splitWeights(
    geometry,
    weightsBytes,
    gpuLayers,
    offloadOutput,
    input.expertsOnHostBytes ?? 0,
    input.mtp === false ? geometry.mtpLayerBytes ?? 0 : 0,
  );
  const draftWeights = Math.max(0, input.draftWeightsBytes || 0);
  // A table llama.cpp reads lazily (`--lazy-mode`) stays in the mapped file: page cache, not RAM.
  const tableOnDisk = input.hostTableOnDisk === true ? split.hostTable : 0;
  const weightsVram = split.weightsVram + (onGpu ? draftWeights : 0);
  const weightsRam = split.weightsRam - tableOnDisk + (onGpu ? 0 : draftWeights);

  const compute = metal?.compute ?? computeBufferBytes(geometry, { ubatch });
  const backendOverhead = backendOverheadBytes(
    onGpu ? (input.backend ?? 'cuda') : 'cpu',
    input.deviceCount ?? 1,
  );
  const hostOverhead = HOST_OVERHEAD_GIB * GIB;

  const draftContext = !metal && input.mtp === true
    ? mtpDraftContextBytes(geometry, ctx, input.draftCacheType ?? 'f16')
    : 0;
  const projector = Math.max(0, input.projectorBytes || 0);
  const projectorVram = onGpu && input.projectorOffload !== false ? projector : 0;
  const projectorRam = projector - projectorVram;

  const vramBytes = onGpu
    ? weightsVram + kvVram + compute + draftContext + backendOverhead + projectorVram
    : 0;
  const ramBytes = onGpu
    ? weightsRam + kvRam + hostOverhead + projectorRam
    : weightsRam + kvRam + compute + draftContext + backendOverhead + hostOverhead + projectorRam;
  // A projector kept in RAM on a GPU run (`--no-mmproj-offload`) is not competing for VRAM.
  const hostOnly = split.hostOnly - (split.hostOnly > 0 ? tableOnDisk : 0) + (onGpu ? projectorRam : 0);

  return {
    vramGb: toGb(vramBytes),
    ramGb: toGb(ramBytes),
    totalGb: toGb(vramBytes + ramBytes),
    vramBytes,
    ramBytes,
    totalBytes: vramBytes + ramBytes,
    fitBytes: vramBytes + ramBytes - hostOnly,
    kvBytesPerToken: metal?.kvPerToken ?? kvBytesPerToken(geometry, input.cacheType),
    gpuLayers,
    nLayers: geometry.nLayers,
    geometrySource: geometry.source,
    breakdown: {
      weightsVram,
      weightsRam,
      weightsHostOnly: split.hostOnly - (split.hostOnly > 0 ? tableOnDisk : 0),
      hostTable: split.hostTable,
      hostTableOnDisk: tableOnDisk > 0,
      kvVram,
      kvRam,
      compute: compute + draftContext,
      overhead: backendOverhead + hostOverhead,
      projectorVram,
      projectorRam,
    },
  };
}

/**
 * Largest context that fits a byte budget.
 *
 * Solves for context directly instead of the old halve-and-retry loop, which could only ever
 * report ctx/2, ctx/4, ... and so under-reported what a machine can actually hold.
 *
 * Default `opts.snap` is `'power2'` so Discover ranking (`fit.ts`) keeps the values it has
 * always shown. Launch planning needs the raw token count (`snap: 'none'`) so it can snap
 * to CONTEXT_LADDER rungs that are not powers of two (6144, 12288, 24576, …). Changing the
 * default would silently drop those rungs out of every fit() display string.
 * @param {ModelGeometry} geometry
 * @param {number} budgetBytes bytes left after weights, compute, and overhead
 * @param {KvCacheType} [cacheType]
 * @param {{ ubatch?: number, minCtx?: number, maxCtx?: number, snap?: 'power2' | 'none' }} [opts]
 * @returns {number} 0 when even the minimum does not fit
 */
export function maxContextForBudget(geometry, budgetBytes, cacheType = 'f16', opts = {}) {
  const minCtx = opts.minCtx ?? 1024;
  const maxCtx = opts.maxCtx ?? 1_048_576;
  const snap = opts.snap ?? 'power2';
  if (budgetBytes <= 0) return 0;

  const perToken = kvBytesPerToken(geometry, cacheType);
  if (perToken <= 0) return maxCtx;

  const floor = kvCacheBytes(geometry, maxCtx, cacheType, opts) - perToken * maxCtx;
  const usable = budgetBytes - floor;
  if (usable <= 0) return 0;

  const raw = Math.floor(usable / perToken);
  if (raw < minCtx) return 0;

  if (snap === 'none') return Math.min(maxCtx, raw);

  const power = 2 ** Math.floor(Math.log2(raw));
  return Math.min(maxCtx, power);
}

/**
 * Human-readable split for a hint line.
 * @param {MemoryEstimate} estimate
 */
export function formatMemoryEstimate(estimate) {
  if (estimate.vramGb > 0 && estimate.ramGb > 0) {
    return `~${estimate.vramGb} GB VRAM + ~${estimate.ramGb} GB RAM`;
  }
  if (estimate.vramGb > 0) return `~${estimate.vramGb} GB VRAM`;
  return `~${estimate.ramGb} GB RAM`;
}
