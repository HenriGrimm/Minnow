import {
  DEFAULT_UBATCH,
  estimateRunMemory,
  GIB,
  HOST_OVERHEAD_GIB,
  isQwen4Metal,
  maxContextForBudget,
} from './memory-model.mjs';
import { GEOMETRY_UNCERTAINTY } from './model-geometry.mjs';

/**
 * Context below which a MoE plan moves experts to system RAM to buy context back, and the
 * context a CPU run stops at. Above it Auto never trades decode speed for more context.
 */
export const PREFERRED_CONTEXT_TOKENS = 32_768;

/**
 * Context Auto works toward on a GPU: it steps the KV cache to q8_0 and moves the vision
 * projector to system RAM (unless Fast images is on) until the plan reaches this, or runs out
 * of card. f16 alone may plan past it, up to the trained window; quantized KV never does.
 */
export const AUTO_CONTEXT_GOAL_TOKENS = 131_072;

/** The goal on a card of LARGE_CARD_VRAM_GB or more: 256k. */
export const AUTO_CONTEXT_GOAL_LARGE_TOKENS = 262_144;

/** Slot layout for an unconfigured Qwen4-35B Metal launch on a large Mac. */
export function defaultSharedSlots(geometry, backend, totalRamGb) {
  return isQwen4Metal(geometry, backend) && Number(totalRamGb) >= 128 ? 4 : 0;
}

/**
 * Cards at least this big aim for AUTO_CONTEXT_GOAL_LARGE_TOKENS. Below the 32 GB marketing
 * size on purpose: an RTX 5090 reports 32,607 MiB, 31.8 GiB.
 */
export const LARGE_CARD_VRAM_GB = 30;

/**
 * Context Auto works toward on this hardware: 256k on a 32 GB-class card or bigger, 128k below.
 * Sized by the card (the smallest selected one under `--device`), not by free VRAM.
 * @param {LaunchHardware | null | undefined} hardware
 */
export function autoContextGoal(hardware) {
  const selected = Number(hardware?.selectedGpuVramGb) || 0;
  const vram = selected > 0 ? selected : Number(hardware?.gpuVramGb) || 0;
  return vram >= LARGE_CARD_VRAM_GB ? AUTO_CONTEXT_GOAL_LARGE_TOKENS : AUTO_CONTEXT_GOAL_TOKENS;
}

/**
 * q8_0 KV replaces f16 only when it plans at least this much more context. q8_0 decodes slower
 * as the conversation deepens on upstream llama.cpp (Qwen4-35B-A3B on an RTX 4090, b13069:
 * 193 → 123 tok/s from 2k to 95k tokens deep, against a flat ~175 at f16), so a small gain
 * is not worth it.
 */
export const Q8_MIN_CONTEXT_GAIN = 1.25;

/**
 * Granularity of an Auto context: fine enough to hand the KV cache nearly all the free VRAM
 * (one step is ~75 MB on Qwen4-35B-A3B at q8_0) instead of falling back to the next ladder rung.
 */
export const CONTEXT_STEP_TOKENS = 4096;

/** Largest per-slot context the planner will emit (1M-token models such as Qwen4). */
export const MAX_CONTEXT_TOKENS = 1_048_576;

/**
 * Context a MoE plan aims for once its weights no longer fit the card and experts spill to
 * system RAM. Every GB of KV pushes another GB of experts onto the CPU, so this plan stops
 * well short of the trained window instead of trading all of the decode speed for context.
 */
export const MOE_SPILL_CONTEXT_TOKENS = 131_072;

export const CONTEXT_LADDER = [
  4096, 6144, 8192, 12288, 16384, 24576, 32768, 49152, 65536, 81920, 98304, 114688, 131072,
  196608, 262144, 393216, 524288, 786432, 1048576,
];

/** KV types we will consider, in quality order. Quantized KV is a last resort. */
const CACHE_DEGRADE = ['f16', 'q8_0', 'q4_0'];

/** Lowest rung we will plan. Below this the graph still needs a micro-batch of scratch. */
const MIN_LADDER = CONTEXT_LADDER[0];

/**
 * Micro-batch for a plan with MoE experts in system RAM. llama.cpp uploads the CPU-resident
 * experts to the GPU for every prompt micro-batch, so the default 512 makes prompt reading
 * PCIe-bound: Qwen4-35B-A3B with 20 layers of experts in RAM read prompts at ~400 tok/s at
 * 512, ~1,700 at 4096 (RTX-class card, 8.6k-token prompt), for ~1.2 GB more compute buffer.
 */
export const SPILL_UBATCH = 4096;

/**
 * Micro-batch for a mixture-of-experts model that runs fully on the GPU. A bigger batch wakes
 * each expert for more tokens per weight read: Qwen4-35B-A3B read an 8.6k-token prompt at
 * ~8,600 tok/s at 2048 against ~7,000 at the default 512, for ~0.8 GB of compute buffer.
 */
export const MOE_GPU_UBATCH = 2048;

/** Share of available RAM a spilled-expert plan may claim. */
const SPILL_RAM_FRACTION = 0.85;

/** llama.cpp `--lazy-mode auto` reads a table from disk on demand once it is over 4 GiB. */
export const LAZY_AUTO_MIN_BYTES = 4 * GIB;

/**
 * Whether the n-gram / per-layer embedding table is read from disk on demand rather than held
 * in RAM. Lazy reads need the file mapped, so `--no-mmap` always keeps the table resident.
 * @param {{ hostResidentBytes?: number }} geometry
 * @param {'on' | 'off' | 'auto' | string | undefined} lazyMode
 * @param {boolean} [mmap]
 */
export function hostTableOnDisk(geometry, lazyMode, mmap = true) {
  const tableBytes = Math.max(0, Number(geometry?.hostResidentBytes) || 0);
  if (tableBytes <= 0 || mmap === false) return false;
  if (lazyMode === 'on') return true;
  if (lazyMode === 'off') return false;
  return tableBytes > LAZY_AUTO_MIN_BYTES;
}

/** Ceiling used when the GGUF header did not report trainCtx. */
const MISSING_TRAIN_CTX = 8192;

/**
 * @typedef {object} LaunchHardware
 * @property {number} [gpuVramGb]
 * @property {number} [selectedGpuVramGb]
 * @property {number} [freeVramGb] Free VRAM measured just before launch (single-GPU NVIDIA).
 * @property {number} [availableRamGb]
 * @property {number} [totalRamGb]
 * @property {string} [backend]
 */

/**
 * @typedef {object} LaunchRequested
 * @property {number} [ctx] Upper cap on per-slot context (does not raise the plan).
 * @property {'f16' | 'q8_0' | 'q4_0'} [cache_type] Starting KV type; planner may degrade.
 */

/**
 * @typedef {object} LaunchPlanInput
 * @property {import('./model-geometry.d.mts').ModelGeometry} geometry
 * @property {number} weightsBytes
 * @property {number} [trainCtx]
 * @property {LaunchHardware} hardware
 * @property {string} [variant] llama.cpp variant id (`cuda-12.4`, `vulkan`, `cpu`, …).
 * @property {number} [parallel]
 * @property {boolean} [kvUnified] Slots share one context pool instead of fixed partitions.
 * @property {number} [ubatch] Effective micro-batch if explicitly configured.
 * @property {boolean} [mtp] False when disabled by the engine or launch settings.
 * @property {import('./memory-model.d.mts').KvCacheType} [draftCacheType]
 * @property {LaunchRequested} [requested]
 * @property {number} [projectorBytes] Attached vision projector, weights plus compute buffer
 *   (`projectorBytesFor`); 0 or unset when vision is off.
 * @property {boolean} [fastImages] Keep the projector on the GPU even when it costs context
 *   (images encode in well under a second instead of ~15 s). Default off: the projector moves
 *   to system RAM whenever on the GPU it would keep the plan short of the context goal.
 */

/**
 * @typedef {object} LaunchPlanClampedFrom
 * @property {number} [ctx]
 * @property {string} [cache_type]
 */

/**
 * @typedef {object} LlamaLaunchPlan
 * @property {number} [parallel]
 * @property {boolean} [kvUnified]
 * @property {number} ctx Total tokens for `-c` (one pool when KV is unified).
 * @property {number} ctxPerSlot
 * @property {number | null} n_gpu_layers `null` on GPU auto (leave `-ngl` unset); `0` on CPU.
 * @property {'f16' | 'q8_0' | 'q4_0'} cache_type
 * @property {string} [cache_type_k] Resolved `--cache-type-k`, stamped on by
 *   buildLlamaServerLaunch once manual overrides are folded in.
 * @property {string} [cache_type_v] Resolved `--cache-type-v`.
 * @property {boolean} [swa_full] `--swa-full` was requested; sizing drops the SWA saving.
 * @property {string} [spec_type] `--spec-type` the launch asked for, when not `none`.
 * @property {string} [spec_draft_model] `--spec-draft-model` path, when one was set.
 * @property {number} [draftWeightsBytes] Draft model size on disk.
 * @property {number} [specContextBytes] llama-server's own post-load speculative-context figure.
 * @property {'on' | 'auto'} flash_attn
 * @property {boolean} fits
 * @property {number} estimateGb
 * @property {number} [vramGb] GPU share of the estimate.
 * @property {number} [expertsOnHostGb] MoE expert weights planned in system RAM; 0 when none.
 * @property {boolean} [mtp] Weights carry MTP heads and the plan has the room to run them.
 * @property {number} [projectorBytes] Vision projector bytes the plan counted (0 when none).
 * @property {boolean} [mmprojOffload] Where the plan put the projector: `true` on the GPU,
 *   `false` in system RAM (`--no-mmproj-offload`). Unset with no projector, or on a CPU run.
 * @property {string} reason
 * @property {LaunchPlanClampedFrom | null} clampedFrom
 */

/** @param {string | null | undefined} variant */
export function isCpuLlamaVariant(variant) {
  const v = String(variant ?? 'cpu').toLowerCase();
  return v === 'cpu' || v.startsWith('cpu-');
}

/**
 * Flash attention: CUDA/Metal/ROCm want it on (llama.cpp `--flash-attn auto` on CUDA has
 * historically picked a path that OOMs or is slower). Vulkan and CPU keep `auto`.
 * @param {string | null | undefined} variant
 * @returns {'on' | 'auto'}
 */
export function flashAttnForVariant(variant) {
  const v = String(variant ?? '').toLowerCase();
  if (v.includes('cuda') || v.includes('metal') || v.includes('rocm')) return 'on';
  return 'auto';
}

/**
 * Backend id for estimateRunMemory overhead tables, derived from the variant string so a
 * test fixture does not have to invent a matching `hardware.backend`.
 * @param {string | null | undefined} variant
 */
function backendForVariant(variant) {
  const v = String(variant ?? '').toLowerCase();
  if (v.includes('cuda')) return 'cuda';
  if (v.includes('metal')) return 'metal';
  if (v.includes('rocm') || v.includes('hip')) return 'rocm';
  if (v.includes('vulkan')) return 'vulkan';
  if (v.includes('sycl')) return 'sycl';
  return 'cpu';
}

/**
 * Free VRAM the plan leaves when Minnow knows how much is free (`freeVramGb`, llama.cpp's own
 * reading). Sized for a Windows desktop: on an RTX 4090 with 23,036 MiB free, Qwen4-35B-A3B
 * at 114,688 tokens left 1,098 MiB by llama.cpp's projection and decoded at 80-160 tok/s,
 * erratically, while 98,304 tokens (1,458 MiB left) held 180-188 (2026-12-08, alternating runs).
 * Other apps' VRAM moves around under the model, and WDDM shuffles memory once the card is that
 * full. This margin plans 94,208 tokens there, leaving 1,555 MiB: 185 / 178 tok/s fresh.
 */
export const FREE_VRAM_MARGIN_MIB = 1408;

/**
 * `--fit-target` for a plan sized against measured free VRAM: below the plan's own margin, so
 * `--fit` moves MoE experts to RAM only when the desktop grew by ~0.5 GB between the reading
 * and the launch. `--fit` measures against free memory, not the card size: on a 24 GB card
 * whose desktop held 1.5 GB, a plan sized against the card left 286 MiB too little and `--fit`
 * quietly moved MoE experts to RAM (Qwen4 decode 134 → 114 tok/s).
 */
export const FIT_TARGET_MIB = 1024;

/**
 * Bytes the run is allowed to consume. GPU cards keep a WDDM/UI reserve; CPU runs must
 * leave RAM for the OS and the Minnow renderer. With a live `freeVramGb` reading, the budget
 * is also capped at free VRAM minus FREE_VRAM_MARGIN_MIB, the margin `--fit` then keeps.
 * @param {LaunchHardware | null | undefined} hardware
 * @param {string | null | undefined} variant
 */
export function launchBudgetBytes(hardware, variant) {
  const selected = Number(hardware?.selectedGpuVramGb) || 0;
  const gpuVramGb = selected > 0 ? selected : Number(hardware?.gpuVramGb) || 0;
  if (!isCpuLlamaVariant(variant) && gpuVramGb > 0) {
    const vram = gpuVramGb * GIB;
    const reserve = Math.max(0.9 * GIB, vram * 0.08);
    const free = Number(hardware?.freeVramGb) || 0;
    const byFree = free > 0 ? free * GIB - FREE_VRAM_MARGIN_MIB * 1024 * 1024 : Infinity;
    return Math.max(0, Math.min(vram - reserve, byFree));
  }
  const available = Number(hardware?.availableRamGb) || 0;
  const total = Number(hardware?.totalRamGb) || 0;
  return Math.min(available * 0.7, total * 0.55) * GIB;
}

/**
 * Largest ladder rung ≤ n, or 0 when n is below the first rung.
 * @param {number} n
 */
export function snapContextToLadder(n) {
  const tokens = Math.trunc(Number(n) || 0);
  let best = 0;
  for (const rung of CONTEXT_LADDER) {
    if (rung <= tokens) best = rung;
  }
  return best;
}

/** Next lower ladder rung, or 0. */
function lowerLadderRung(ctxPerSlot) {
  const idx = CONTEXT_LADDER.lastIndexOf(ctxPerSlot);
  if (idx <= 0) return 0;
  return CONTEXT_LADDER[idx - 1];
}

/**
 * Largest Auto context ≤ n: the ladder below 32k, CONTEXT_STEP_TOKENS steps above it so a plan
 * can use the whole card. 0 when n is below the first rung.
 * @param {number} n
 */
export function snapAutoContext(n) {
  const tokens = Math.trunc(Number(n) || 0);
  if (tokens < PREFERRED_CONTEXT_TOKENS) return snapContextToLadder(tokens);
  return Math.floor(tokens / CONTEXT_STEP_TOKENS) * CONTEXT_STEP_TOKENS;
}

/** Next lower Auto context, or 0. */
function lowerAutoContext(ctxPerSlot) {
  if (ctxPerSlot > PREFERRED_CONTEXT_TOKENS) {
    return Math.max(PREFERRED_CONTEXT_TOKENS, ctxPerSlot - CONTEXT_STEP_TOKENS);
  }
  return lowerLadderRung(ctxPerSlot);
}

/** @param {number} bytes */
function budgetGbLabel(bytes) {
  return Math.round((bytes / GIB) * 10) / 10;
}

/**
 * Auto-mode launch plan: as much context as the card holds, toward `autoContextGoal` (128k, or
 * 256k on a 32 GB-class card), with every weight on the GPU.
 *
 * 1. Budget: free VRAM as llama.cpp measures it, less FREE_VRAM_MARGIN_MIB so the desktop and
 *    other apps keep room (`launchBudgetBytes`). Context is sized in CONTEXT_STEP_TOKENS steps,
 *    so the KV cache gets nearly all of what is left after the weights.
 * 2. KV type: f16 first, which may plan past the goal up to the trained window. When f16 falls
 *    short of the goal, q8_0 takes over if it plans Q8_MIN_CONTEXT_GAIN more context (never
 *    past the goal). q4_0 is only for a model that would not start otherwise. CPU runs stop at
 *    PREFERRED_CONTEXT_TOKENS.
 * 3. Vision projector (`projectorBytes`): on the GPU when the plan still reaches the goal (or
 *    the trained window) with it there, or when `fastImages` asks for it; otherwise in system
 *    RAM (`mmprojOffload: false`, `--no-mmproj-offload`). It also leaves the card whenever on the
 *    GPU it would push MoE experts off it. Qwen4-35B-A3B's mmproj-F16 (~1.1 GB with its compute
 *    buffer) encodes a 1920x1080 image in 0.5 s on an RTX 4090 and in 16 s on the CPU; on a
 *    24 GB card it is worth ~60k tokens of q8_0 context (94,208 → 32,768).
 * 4. A MoE whose best GPU plan stays under PREFERRED_CONTEXT_TOKENS moves experts to system RAM
 *    (`--fit` moves them) and aims for MOE_SPILL_CONTEXT_TOKENS. Above that Auto keeps every
 *    expert on the card: spilled experts cost ~15% of every token's decode.
 *
 * Unsloth Studio's Auto steps f16 → q8_0 toward 128k too, but plans from a lower free-VRAM
 * reading and prices the projector at 8k context, so on the same RTX 4090 it planned 37,888
 * tokens and left ~2.9 GB of the card idle; this plan reaches 94,208 with the projector in RAM.
 *
 * Weights llama.cpp keeps on the host regardless (the n-gram embedding table) never count
 * against the card. `requested.ctx` is an upper cap only; `requested.cache_type` is a starting
 * KV type (still degrades under pressure). Multi-token prediction is recommended (`mtp`)
 * whenever the weights carry MTP heads, and its block and draft context are budgeted like any
 * other weight. Measured on an RTX 4090 (2026-12-08 unless noted): Qwen3.5-9B decodes
 * 123 → 154-198 tok/s (b12973, 2026-12-05); Qwen4-35B-A3B on the card decodes 132 → 167 on
 * b12973 and 136 → 189 on b13069 for ~9% slower prompt reading at 11.7k tokens, and with eight
 * layers of experts in system RAM still 95 → 111 with prompt reading unchanged.
 *
 * @param {LaunchPlanInput} input
 * @returns {LlamaLaunchPlan}
 */
export function planLlamaLaunch(input) {
  const geometry = input.geometry;
  const weightsBytes = Math.max(0, Number(input.weightsBytes) || 0);
  const variant = input.variant ?? 'cpu';
  const hardware = input.hardware ?? {};
  const requested = input.requested ?? {};
  const parallel = Math.max(1, Math.trunc(Number(input.parallel) || 1));
  const contextSlots = input.kvUnified === true ? 1 : parallel;
  const cpu = isCpuLlamaVariant(variant);
  const n_gpu_layers = cpu ? 0 : null;
  const backend = backendForVariant(variant);
  const qwenMetal = isQwen4Metal(geometry, backend);
  const flash_attn = flashAttnForVariant(variant);

  const budgetBytes = launchBudgetBytes(hardware, variant);
  const uncertainty = GEOMETRY_UNCERTAINTY[geometry.source] ?? GEOMETRY_UNCERTAINTY.heuristic;
  // The estimate's fit figure carries the host-side overhead every run makes. Against a measured
  // free-VRAM reading that only costs context: at 114,688 tokens of q8_0 Qwen4-35B-A3B the
  // estimate less it is 21,992 MiB where llama.cpp projects 21,937 (RTX 4090, b13069).
  const hostCredit = !cpu && Number(hardware.freeVramGb) > 0 ? HOST_OVERHEAD_GIB * GIB : 0;
  const effectiveBudget = (budgetBytes + hostCredit) / uncertainty;
  const availableRam = (Number(hardware.availableRamGb) || 0) * GIB;
  const ramBudget = availableRam > 0 ? availableRam * SPILL_RAM_FRACTION : Infinity;

  const trainCeiling =
    Number(input.trainCtx) > 0
      ? Math.min(MAX_CONTEXT_TOKENS, Math.trunc(Number(input.trainCtx)))
      : MISSING_TRAIN_CTX;
  // CPU runs keep the comfortable default: a full-window KV cache would commit gigabytes of
  // RAM for context the CPU could not get through at a usable speed anyway.
  let target = cpu ? Math.min(trainCeiling, PREFERRED_CONTEXT_TOKENS) : trainCeiling;
  // Unified slots share this limit. A pin and the GPU fit marker still use trainCeiling.
  if (qwenMetal) target = Math.min(target, AUTO_CONTEXT_GOAL_LARGE_TOKENS);
  if (Number(requested.ctx) > 0) {
    target = Math.min(target, Math.trunc(Number(requested.ctx)));
  }
  const floor = snapContextToLadder(Math.min(PREFERRED_CONTEXT_TOKENS, target)) || MIN_LADDER;
  // CPU runs keep their 32k ceiling; quantized KV never plans past what f16 is aiming for.
  const goal = cpu ? floor : snapAutoContext(Math.min(autoContextGoal(hardware), target)) || floor;
  const fastImages = input.fastImages === true;

  const moe = Number(geometry.expertBytes) > 0 || Number(geometry.nExperts) > 0;
  // Auto runs MTP on any weights with heads; without them llama.cpp never loads the block.
  const wantsMtp = input.mtp !== false && Number(geometry.nextnPredictLayers) > 0;
  const projectorBytes = Math.max(0, Number(input.projectorBytes) || 0);
  const tableOnDisk = hostTableOnDisk(geometry, input.lazyMode, input.mmap !== false);
  /** @type {number | undefined} micro-batch of the on-GPU plan; undefined = llama.cpp's 512 */
  let gpuUbatch;
  // The large CUDA MoE batches are expensive on Metal, especially with a shared pool.
  const fixedBatch = input.ubatch ?? (qwenMetal ? DEFAULT_UBATCH : undefined);
  const batchFor = (/** @type {number} */ spill) =>
    fixedBatch ?? (spill > 0 ? SPILL_UBATCH : gpuUbatch);
  /** Projector on the GPU (llama.cpp's default) for the attempt being planned. */
  let projectorOffload = true;

  /**
   * @param {number} ctx
   * @param {string} cacheType
   * @param {number} [expertsOnHostBytes]
   */
  const estimateAt = (ctx, cacheType, expertsOnHostBytes = 0) =>
    estimateRunMemory({
      geometry,
      weightsBytes,
      ctx,
      cacheType,
      backend,
      nGpuLayers: cpu ? 0 : undefined,
      expertsOnHostBytes,
      parallel,
      kvUnified: input.kvUnified,
      ubatch: batchFor(expertsOnHostBytes),
      mtp: wantsMtp,
      // Auto runs the draft cache at the main KV type (`--spec-draft-type-k/v`).
      draftCacheType: input.draftCacheType ?? cacheType,
      projectorBytes,
      projectorOffload,
      hostTableOnDisk: tableOnDisk,
    });

  /** Auto context ≤ n: the ladder on CPU runs, CONTEXT_STEP_TOKENS steps on a GPU. */
  const snap = (/** @type {number} */ n) => (cpu ? snapContextToLadder(n) : snapAutoContext(n));
  const lower = (/** @type {number} */ n) => (cpu ? lowerLadderRung(n) : lowerAutoContext(n));

  // A fork-only type (turbo3 …) is already the small end: plan it as-is, never swap it for q4_0.
  const forkType =
    typeof requested.cache_type === 'string' && /^turbo/i.test(requested.cache_type)
      ? requested.cache_type
      : null;
  // A pinned KV type is the user's choice on top of Auto: plan it exactly, never degrade it.
  const pins = input.pins ?? {};
  const pinnedType = typeof pins.cache_type === 'string' && pins.cache_type.trim() ? pins.cache_type.trim() : null;
  const startType = pinnedType ?? forkType ?? (CACHE_DEGRADE.includes(requested.cache_type) ? requested.cache_type : 'f16');
  const typesToTry = pinnedType || forkType ? [startType] : CACHE_DEGRADE.slice(CACHE_DEGRADE.indexOf(startType));
  const pinnedCtxPerSlot = Number(pins.ctxPerSlot) > 0
    ? Math.min(trainCeiling, Math.max(MIN_LADDER, Math.trunc(Number(pins.ctxPerSlot))))
    : 0;

  /**
   * Expert bytes `--fit` moves to system RAM at a total `-c`: only what does not fit, grown for
   * the bigger compute buffer SPILL_UBATCH brings once anything spills.
   * @param {number} total
   * @param {string} cacheType
   * @param {number} cap expert bytes that may leave the card
   */
  function spillAt(total, cacheType, cap) {
    let onHost = Math.min(cap, Math.max(0, estimateAt(total, cacheType, 0).fitBytes - effectiveBudget));
    for (let i = 0; i < 3 && onHost > 0 && onHost < cap; i += 1) {
      const still = estimateAt(total, cacheType, onHost).fitBytes - effectiveBudget;
      if (still <= 0) break;
      onHost = Math.min(cap, onHost + still);
    }
    return onHost;
  }

  /**
   * Largest per-slot rung whose total `-c` (one shared pool, or per-slot × parallel) keeps the
   * estimate inside the budget. llama.cpp sizes the KV cache to `-c`, not to per-slot context.
   * @param {string} cacheType
   * @param {number} cap per-slot ceiling
   * @param {number} spill expert bytes planned in system RAM
   */
  function fitPerSlot(cacheType, cap, spill) {
    const fitsAt = (/** @type {number} */ ctx) => {
      const est = estimateAt(ctx, cacheType, spill);
      if (est.fitBytes > effectiveBudget) return false;
      if (spill <= 0) return true;
      // VRAM is sized as if every expert could leave the card, but `--fit` moves only what does
      // not fit: charge RAM for that, not for all of them. Counting all 18 GB of Qwen4's experts
      // refused a ~5 GB spill on a machine with 10 GB free and left Auto at 4k tokens.
      return estimateAt(ctx, cacheType, spillAt(ctx, cacheType, spill)).ramBytes <= ramBudget;
    };
    const kvBudget = effectiveBudget - estimateAt(0, cacheType, spill).fitBytes;
    // Metal scratch grows with context too. Check the full estimate at each rung.
    const fittedTotal = qwenMetal ? cap * contextSlots : maxContextForBudget(geometry, kvBudget, cacheType, {
      snap: 'none',
      minCtx: MIN_LADDER,
      maxCtx: cap * contextSlots,
    });
    if (fittedTotal <= 0) return 0;

    let ctxPerSlot = snap(Math.min(Math.floor(fittedTotal / contextSlots), cap));
    while (ctxPerSlot >= MIN_LADDER && !fitsAt(ctxPerSlot * contextSlots)) {
      ctxPerSlot = lower(ctxPerSlot);
    }
    return ctxPerSlot >= MIN_LADDER ? ctxPerSlot : 0;
  }

  /**
   * The KV type and context for one placement. f16 wins when it reaches `goal`; otherwise a
   * quantized type takes over when it plans Q8_MIN_CONTEXT_GAIN more context (capped at
   * `goal`: past it a smaller card would get more, lower-quality context than a bigger card
   * gets at f16). q4_0 is tried only when nothing else starts.
   * @param {number} cap
   * @param {number} spill
   * @param {number} goal
   */
  function pickCacheType(cap, spill, goal) {
    let best = { cache_type: typesToTry[typesToTry.length - 1], ctxPerSlot: 0 };
    for (const [index, type] of typesToTry.entries()) {
      // q4_0 KV costs real quality; it is only for getting a model to start at all.
      if (type === 'q4_0' && index > 0 && best.ctxPerSlot >= MIN_LADDER) break;
      const fitted = fitPerSlot(type, index === 0 ? cap : Math.min(cap, goal), spill);
      if (index === 0 && fitted >= goal) return { cache_type: type, ctxPerSlot: fitted };
      const worthIt = best.ctxPerSlot < MIN_LADDER || fitted >= best.ctxPerSlot * Q8_MIN_CONTEXT_GAIN;
      if (fitted > best.ctxPerSlot && worthIt) best = { cache_type: type, ctxPerSlot: fitted };
      if (best.ctxPerSlot >= goal) return best;
    }
    return best;
  }

  /**
   * One placement of the projector: the KV type and context that fit, the micro-batch, and the
   * expert bytes that have to leave the card.
   * @param {boolean} offload projector on the GPU
   */
  function planAttempt(offload) {
    projectorOffload = offload;
    gpuUbatch = undefined;
    let { cache_type, ctxPerSlot } = pickCacheType(target, 0, goal);

    // A MoE on the GPU reads prompts faster with a bigger micro-batch. Context comes first: take
    // the bigger batch only when it costs no context, or the plan still reaches the goal.
    if (!fixedBatch && !cpu && moe && ctxPerSlot >= floor) {
      gpuUbatch = MOE_GPU_UBATCH;
      const batched = pickCacheType(target, 0, goal);
      const keeps = batched.cache_type === cache_type &&
        (batched.ctxPerSlot >= ctxPerSlot || batched.ctxPerSlot >= goal);
      if (keeps) ({ cache_type, ctxPerSlot } = batched);
      else gpuUbatch = undefined;
    }

    // MoE that does not fit the card: experts go to system RAM, attention and KV stay on the GPU.
    const expertBytes = Math.max(0, Number(geometry.expertBytes) || 0);
    let expertsOnHost = 0;
    if (!cpu && expertBytes > 0 && ctxPerSlot < floor) {
      const spillCap = Math.min(target, MOE_SPILL_CONTEXT_TOKENS);
      const spillGoal = snapContextToLadder(Math.min(floor, spillCap)) || MIN_LADDER;
      const spilled = pickCacheType(spillCap, expertBytes, spillGoal);
      if (spilled.ctxPerSlot > ctxPerSlot) {
        ({ cache_type, ctxPerSlot } = spilled);
        // Only the experts that do not fit leave the card; --fit keeps the rest on the GPU.
        expertsOnHost = spillAt(ctxPerSlot * contextSlots, cache_type, expertBytes);
      }
    }
    return { offload, gpuUbatch, cache_type, ctxPerSlot, expertsOnHost, fits: ctxPerSlot >= MIN_LADDER };
  }

  /**
   * A pinned context is the user's size, so it wins over the fit. The KV type is the pin, else
   * f16 when it fits, else q8_0 (never q4_0 unasked). What does not fit leaves the card: MoE
   * experts go to system RAM, and on a dense model `--fit` moves layers.
   * @param {boolean} offload projector on the GPU
   */
  function placePinned(offload) {
    projectorOffload = offload;
    gpuUbatch = !cpu && moe ? MOE_GPU_UBATCH : undefined;
    const total = pinnedCtxPerSlot * contextSlots;
    const candidates = pinnedType || forkType ? [startType] : ['f16', 'q8_0'];
    const fitsAt = (/** @type {string} */ type) => estimateAt(total, type, 0).fitBytes <= effectiveBudget;
    const type = cpu ? candidates[0] : candidates.find(fitsAt) ?? candidates[candidates.length - 1];
    let overflow = cpu ? 0 : Math.max(0, estimateAt(total, type, 0).fitBytes - effectiveBudget);
    const expertBytes = Math.max(0, Number(geometry.expertBytes) || 0);
    const onHost = overflow > 0 ? spillAt(total, type, expertBytes) : 0;
    if (onHost > 0) {
      gpuUbatch = undefined;
      overflow = Math.max(onHost, overflow);
    }
    return { offload, gpuUbatch, cache_type: type, ctxPerSlot: pinnedCtxPerSlot, expertsOnHost: onHost, overflow, fits: true };
  }

  /** @type {{ offload: boolean, gpuUbatch: number | undefined, cache_type: string, ctxPerSlot: number, expertsOnHost: number, overflow?: number, fits: boolean }} */
  let attempt;
  if (pinnedCtxPerSlot > 0) {
    attempt = placePinned(true);
    // The projector stays on the card while it fits there; otherwise it makes room, unless Fast
    // images keeps it.
    if (!cpu && projectorBytes > 0 && !fastImages && Number(attempt.overflow) > 0) {
      const inRam = placePinned(false);
      if (Number(inRam.overflow) < Number(attempt.overflow)) attempt = inRam;
    }
  } else attempt = planAttempt(true);
  if (!cpu && projectorBytes > 0 && pinnedCtxPerSlot <= 0) {
    // On the GPU the projector costs context; in RAM it costs every image. It moves when it
    // would spill experts or keep the model from starting, and, unless Fast images is on, when
    // it keeps the plan short of the goal and RAM placement buys that context back.
    const short = attempt.ctxPerSlot < goal;
    if (attempt.expertsOnHost > 0 || !attempt.fits || (short && !fastImages)) {
      const projectorInRam = planAttempt(false);
      const keepsCard = projectorInRam.expertsOnHost <= attempt.expertsOnHost;
      const moreContext = projectorInRam.ctxPerSlot > attempt.ctxPerSlot;
      if (
        projectorInRam.fits &&
        (!attempt.fits ||
          (attempt.expertsOnHost > 0 && projectorInRam.expertsOnHost <= 0) ||
          (!fastImages && keepsCard && moreContext))
      ) {
        attempt = projectorInRam;
      }
    }
  }
  projectorOffload = attempt.offload;
  gpuUbatch = attempt.gpuUbatch;
  let { cache_type, ctxPerSlot } = attempt;
  const expertsOnHost = attempt.expertsOnHost;

  const fits = ctxPerSlot >= MIN_LADDER;
  if (!fits) {
    ctxPerSlot = snapContextToLadder(Math.min(MIN_LADDER, target)) || Math.min(MIN_LADDER, trainCeiling);
    cache_type = typesToTry[typesToTry.length - 1];
  }

  const ctx = ctxPerSlot * contextSlots;
  const estimate = estimateAt(ctx, cache_type, expertsOnHost);
  const gb = budgetGbLabel(budgetBytes);
  // The most context this KV type and placement hold with every weight on the card: the Load
  // tab's "fits" marker. A plan that already spills experts has none.
  const maxCtxPerSlot = !fits ? 0 : cpu ? ctxPerSlot : fitPerSlot(cache_type, trainCeiling, 0);
  const overflowBytes = Math.max(0, Number(attempt.overflow) || 0);

  /** @type {LaunchPlanClampedFrom} */
  const clampedFrom = {};
  if (ctxPerSlot < target) clampedFrom.ctx = target;
  if (cache_type !== 'f16' && startType === 'f16') clampedFrom.cache_type = 'f16';

  const contextLabel = input.kvUnified === true ? 'tokens shared across slots' : 'tokens/slot';
  const spillGb = budgetGbLabel(expertsOnHost);
  const fitLabel = `Fits ${ctxPerSlot} ${contextLabel} at ${cache_type} KV within ${gb} GB`;
  const baseReason = !fits
    ? `Weights plus ${MIN_LADDER}-token KV exceed the ${gb} GB budget even with ${cache_type} cache.`
    : pinnedCtxPerSlot > 0
      ? overflowBytes > 0
        ? `Pinned ${ctxPerSlot} ${contextLabel} at ${cache_type} KV needs ~${budgetGbLabel(overflowBytes)} GB more than the ${gb} GB budget; that much of the model runs from system RAM.`
        : `Pinned ${ctxPerSlot} ${contextLabel} at ${cache_type} KV within ${gb} GB.`
    : expertsOnHost > 0
      ? `${fitLabel} with ~${spillGb} GB of MoE experts in system RAM.`
      : ctxPerSlot < target
        ? `${fitLabel}; clamped from ${target}.`
        : `${fitLabel}.`;
  const reason = projectorBytes > 0 && !cpu && !projectorOffload
    ? `${baseReason} Vision projector (~${budgetGbLabel(projectorBytes)} GB) kept in system RAM to leave the card to the model and its context; turn on Fast images to keep it on the GPU.`
    : baseReason;

  const mtp = fits && wantsMtp;

  return {
    ctx,
    ctxPerSlot,
    parallel,
    kvUnified: input.kvUnified === true,
    n_gpu_layers,
    cache_type,
    flash_attn,
    fits,
    estimateGb: estimate.totalGb,
    vramGb: estimate.vramGb,
    expertsOnHostGb: spillGb,
    ubatch: !fits ? null : batchFor(expertsOnHost) ?? null,
    mtp,
    // A CPU run has nowhere to offload the projector to, so it carries no placement.
    ...(projectorBytes > 0 ? { projectorBytes, ...(cpu ? {} : { mmprojOffload: projectorOffload }) } : {}),
    maxCtxPerSlot,
    goalCtxPerSlot: goal,
    budgetGb: budgetBytes / GIB,
    overflowGb: overflowBytes / GIB,
    kvBytesPerToken: estimate.kvBytesPerToken,
    breakdown: estimate.breakdown,
    ...(pinnedCtxPerSlot > 0 || pinnedType ? { pinned: { ctx: pinnedCtxPerSlot > 0, cache_type: Boolean(pinnedType) } } : {}),
    reason,
    clampedFrom: Object.keys(clampedFrom).length ? clampedFrom : null,
  };
}
