import {
  estimateRunMemory,
  GIB,
  maxContextForBudget,
} from './memory-model.mjs';
import { GEOMETRY_UNCERTAINTY } from './model-geometry.mjs';

/**
 * Context the auto plan reaches before it quantizes the KV cache. Above this the planner
 * keeps f16 and simply plans less context; below it, q8_0 / q4_0 buy back room.
 */
export const PREFERRED_CONTEXT_TOKENS = 32_768;

/** Largest per-slot context the planner will emit (1M-token models such as Qwen4). */
export const MAX_CONTEXT_TOKENS = 1_048_576;

/**
 * Context a MoE plan aims for once its weights no longer fit the card and experts spill to
 * system RAM. Every GB of KV pushes another GB of experts onto the CPU, so this plan stops
 * well short of the trained window instead of trading all of the decode speed for context.
 */
export const MOE_SPILL_CONTEXT_TOKENS = 131_072;

export const CONTEXT_LADDER = [
  4096, 6144, 8192, 12288, 16384, 24576, 32768, 49152, 65536, 98304, 131072, 196608, 262144,
  393216, 524288, 786432, 1048576,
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
 * @property {LaunchRequested} [requested]
 * @property {number} [projectorBytes] Attached vision projector, weights plus compute buffer
 *   (`projectorBytesFor`); 0 or unset when vision is off.
 */

/**
 * @typedef {object} LaunchPlanClampedFrom
 * @property {number} [ctx]
 * @property {string} [cache_type]
 */

/**
 * @typedef {object} LlamaLaunchPlan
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
 * Free VRAM llama.cpp `--fit` must leave when Minnow knows how much is free (`freeVramGb`).
 * `--fit` measures against free memory, not the card size: on a 24 GB card whose desktop held
 * 1.5 GB, a plan sized against the card left 286 MiB too little and `--fit` quietly moved MoE
 * experts to RAM (Qwen4 decode 134 → 114 tok/s).
 */
export const FREE_VRAM_MARGIN_MIB = 1024;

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

/** @param {number} bytes */
function budgetGbLabel(bytes) {
  return Math.round((bytes / GIB) * 10) / 10;
}

/**
 * Auto-mode launch plan — "as much context as fits", the way llama.cpp's own auto context
 * works:
 *
 * 1. Aim for the model's trained window (`trainCtx`, capped at 1M), at f16 KV, with every
 *    weight on the GPU. Plan the largest ladder rung that fits.
 * 2. Only when f16 cannot reach PREFERRED_CONTEXT_TOKENS, quantize the KV cache to q8_0 to buy
 *    room back (never past that floor). q4_0 is the last resort for a model that would not
 *    start otherwise. CPU runs stop at PREFERRED_CONTEXT_TOKENS.
 * 3. When even that fails and the model is a MoE, plan with its experts in system RAM
 *    (`--fit` moves them) and aim for MOE_SPILL_CONTEXT_TOKENS.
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
 * An attached vision projector is planned on the GPU (`projectorBytes`), since llama.cpp puts
 * it there and `--fit` reserves room for it. It moves to system RAM (`mmprojOffload: false`,
 * `--no-mmproj-offload`) only when it is what would push MoE experts off the card, or keep the
 * model from fitting at all. On the GPU the projector costs context; in RAM it costs every
 * image: Qwen4-35B-A3B's mmproj-F16 (~1.1 GB with its compute buffer) encodes a 1920x1080
 * image in 0.5 s on an RTX 4090 and in 16 s on the CPU, while spilled experts cost ~15% of
 * every token's decode.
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
  const flash_attn = flashAttnForVariant(variant);

  const budgetBytes = launchBudgetBytes(hardware, variant);
  const uncertainty = GEOMETRY_UNCERTAINTY[geometry.source] ?? GEOMETRY_UNCERTAINTY.heuristic;
  const effectiveBudget = budgetBytes / uncertainty;
  const availableRam = (Number(hardware.availableRamGb) || 0) * GIB;
  const ramBudget = availableRam > 0 ? availableRam * SPILL_RAM_FRACTION : Infinity;

  const trainCeiling =
    Number(input.trainCtx) > 0
      ? Math.min(MAX_CONTEXT_TOKENS, Math.trunc(Number(input.trainCtx)))
      : MISSING_TRAIN_CTX;
  // CPU runs keep the comfortable default: a full-window KV cache would commit gigabytes of
  // RAM for context the CPU could not get through at a usable speed anyway.
  let target = cpu ? Math.min(trainCeiling, PREFERRED_CONTEXT_TOKENS) : trainCeiling;
  if (Number(requested.ctx) > 0) {
    target = Math.min(target, Math.trunc(Number(requested.ctx)));
  }
  const floor = snapContextToLadder(Math.min(PREFERRED_CONTEXT_TOKENS, target)) || MIN_LADDER;

  const moe = Number(geometry.expertBytes) > 0 || Number(geometry.nExperts) > 0;
  // Auto runs MTP on any weights with heads; without them llama.cpp never loads the block.
  const wantsMtp = Number(geometry.nextnPredictLayers) > 0;
  const projectorBytes = Math.max(0, Number(input.projectorBytes) || 0);
  /** @type {number | undefined} micro-batch of the on-GPU plan; undefined = llama.cpp's 512 */
  let gpuUbatch;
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
      ubatch: expertsOnHostBytes > 0 ? SPILL_UBATCH : gpuUbatch,
      mtp: wantsMtp,
      projectorBytes,
      projectorOffload,
    });

  // A fork-only type (turbo3 …) is already the small end: plan it as-is, never swap it for q4_0.
  const forkType =
    typeof requested.cache_type === 'string' && /^turbo/i.test(requested.cache_type)
      ? requested.cache_type
      : null;
  const startType = forkType ?? (CACHE_DEGRADE.includes(requested.cache_type) ? requested.cache_type : 'f16');
  const typesToTry = forkType ? [forkType] : CACHE_DEGRADE.slice(CACHE_DEGRADE.indexOf(startType));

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
      return est.fitBytes <= effectiveBudget && (spill <= 0 || est.ramBytes <= ramBudget);
    };
    const kvBudget = effectiveBudget - estimateAt(0, cacheType, spill).fitBytes;
    const fittedTotal = maxContextForBudget(geometry, kvBudget, cacheType, {
      snap: 'none',
      minCtx: MIN_LADDER,
      maxCtx: cap * contextSlots,
    });
    if (fittedTotal <= 0) return 0;

    let ctxPerSlot = snapContextToLadder(Math.min(Math.floor(fittedTotal / contextSlots), cap));
    while (ctxPerSlot >= MIN_LADDER && !fitsAt(ctxPerSlot * contextSlots)) {
      ctxPerSlot = lowerLadderRung(ctxPerSlot);
    }
    return ctxPerSlot >= MIN_LADDER ? ctxPerSlot : 0;
  }

  /**
   * First KV type that reaches `goal`; otherwise the type that fits the most context.
   * A quantized type only buys context back up to `goal`: planning past it would hand a
   * smaller card more (lower-quality) context than a bigger card gets at f16.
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
      if (fitted >= goal) return { cache_type: type, ctxPerSlot: fitted };
      if (fitted > best.ctxPerSlot) best = { cache_type: type, ctxPerSlot: fitted };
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
    let { cache_type, ctxPerSlot } = pickCacheType(target, 0, floor);

    // A MoE on the GPU reads prompts faster with a bigger micro-batch. Context comes first: take
    // the bigger batch only when it costs no context, or the plan still reaches the spill goal.
    if (!cpu && moe && ctxPerSlot >= floor) {
      gpuUbatch = MOE_GPU_UBATCH;
      const batched = pickCacheType(target, 0, floor);
      const keeps = batched.cache_type === cache_type &&
        (batched.ctxPerSlot >= ctxPerSlot || batched.ctxPerSlot >= Math.min(target, MOE_SPILL_CONTEXT_TOKENS));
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
        const overflow = estimateAt(ctxPerSlot * contextSlots, cache_type, 0).fitBytes - effectiveBudget;
        expertsOnHost = Math.min(expertBytes, Math.max(0, overflow));
      }
    }
    return { offload, gpuUbatch, cache_type, ctxPerSlot, expertsOnHost, fits: ctxPerSlot >= MIN_LADDER };
  }

  let attempt = planAttempt(true);
  if (!cpu && projectorBytes > 0 && (attempt.expertsOnHost > 0 || !attempt.fits)) {
    const projectorInRam = planAttempt(false);
    if (projectorInRam.fits && (!attempt.fits || projectorInRam.expertsOnHost <= 0)) {
      attempt = projectorInRam;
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

  /** @type {LaunchPlanClampedFrom} */
  const clampedFrom = {};
  if (ctxPerSlot < target) clampedFrom.ctx = target;
  if (cache_type !== 'f16' && startType === 'f16') clampedFrom.cache_type = 'f16';

  const contextLabel = input.kvUnified === true ? 'tokens shared across slots' : 'tokens/slot';
  const spillGb = budgetGbLabel(expertsOnHost);
  const fitLabel = `Fits ${ctxPerSlot} ${contextLabel} at ${cache_type} KV within ${gb} GB`;
  const baseReason = !fits
    ? `Weights plus ${MIN_LADDER}-token KV exceed the ${gb} GB budget even with ${cache_type} cache.`
    : expertsOnHost > 0
      ? `${fitLabel} with ~${spillGb} GB of MoE experts in system RAM.`
      : ctxPerSlot < target
        ? `${fitLabel}; clamped from ${target}.`
        : `${fitLabel}.`;
  const reason = projectorBytes > 0 && !cpu && !projectorOffload
    ? `${baseReason} Vision projector (~${budgetGbLabel(projectorBytes)} GB) kept in system RAM so the model stays on the GPU.`
    : baseReason;

  const mtp = fits && wantsMtp;

  return {
    ctx,
    ctxPerSlot,
    n_gpu_layers,
    cache_type,
    flash_attn,
    fits,
    estimateGb: estimate.totalGb,
    vramGb: estimate.vramGb,
    expertsOnHostGb: spillGb,
    ubatch: !fits ? null : expertsOnHost > 0 ? SPILL_UBATCH : gpuUbatch ?? null,
    mtp,
    // A CPU run has nowhere to offload the projector to, so it carries no placement.
    ...(projectorBytes > 0 ? { projectorBytes, ...(cpu ? {} : { mmprojOffload: projectorOffload }) } : {}),
    reason,
    clampedFrom: Object.keys(clampedFrom).length ? clampedFrom : null,
  };
}
