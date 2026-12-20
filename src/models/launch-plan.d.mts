import type { ModelGeometry } from './model-geometry.d.mts';

/**
 * Context below which a MoE plan moves experts to system RAM for more context, and the
 * ceiling of a CPU run.
 */
export declare const PREFERRED_CONTEXT_TOKENS: 32768;

/** Context Auto works toward on a GPU (q8_0 KV, projector in RAM) before settling for less. */
export declare const AUTO_CONTEXT_GOAL_TOKENS: 131072;
export declare const AUTO_CONTEXT_GOAL_LARGE_TOKENS: 262144;
export declare function defaultSharedSlots(geometry: ModelGeometry, backend: string, totalRamGb?: number | null): number;
export declare const LARGE_CARD_VRAM_GB: 30;
/** Context Auto aims for: 256k on a 32 GB-class card or bigger, 128k below. */
export declare function autoContextGoal(hardware: LaunchHardware | null | undefined): number;

/** q8_0 KV replaces f16 only when it plans at least this much more context. */
export declare const Q8_MIN_CONTEXT_GAIN: 1.25;

/** Auto context granularity above 32k. */
export declare const CONTEXT_STEP_TOKENS: 4096;

/** Largest per-slot context the planner emits. */
export declare const MAX_CONTEXT_TOKENS: 1048576;

/** Context a MoE plan aims for once its experts spill to system RAM. */
export declare const MOE_SPILL_CONTEXT_TOKENS: 131072;
export declare const SPILL_UBATCH: 4096;
export declare const MOE_GPU_UBATCH: 2048;
/** Free VRAM a plan leaves against a measured free-VRAM reading. */
export declare const FREE_VRAM_MARGIN_MIB: 1408;
/** `--fit-target` for such a plan; below the margin so `--fit` only acts on a real squeeze. */
export declare const FIT_TARGET_MIB: 1024;

/**
 * Per-slot context sizes the planner will emit. Includes non-power-of-two rungs so a
 * card that fits 12k is not snapped to 8k.
 */
export declare const CONTEXT_LADDER: readonly number[];

/** Shape of `detectHardware()` fields the planner reads. */
export interface LaunchHardware {
  gpuVramGb?: number | null;
  /** Smallest selected card when `--device` pins a subset; wins over gpuVramGb for budgeting. */
  selectedGpuVramGb?: number | null;
  availableRamGb?: number | null;
  totalRamGb?: number | null;
  backend?: string | null;
  /** Free VRAM measured just before launch; caps the budget at free minus the margin. */
  freeVramGb?: number | null;
}

/**
 * Optional caps for tests and (later) manual overrides.
 * `ctx` is an upper cap on per-slot context — it never raises the auto plan.
 * `cache_type` is a starting KV type; the planner may still degrade under pressure.
 */
export interface LaunchRequested {
  ctx?: number;
  cache_type?: 'f16' | 'q8_0' | 'q4_0';
}

export interface LaunchPlanInput {
  geometry: ModelGeometry;
  weightsBytes: number;
  /** GGUF `trainCtx`: the auto plan's target and hard cap (≤ 1M). Missing → 8192. */
  trainCtx?: number | null;
  hardware: LaunchHardware;
  /** llama.cpp variant id (`cuda-12.4`, `vulkan`, `metal`, `rocm`, `cpu`, …). */
  variant?: string;
  /** Slot count. Separate KV partitions multiply context by this count. Default 1. */
  parallel?: number;
  /** Slots share one context pool instead of fixed partitions. */
  kvUnified?: boolean;
  ubatch?: number;
  mtp?: boolean;
  draftCacheType?: import('./memory-model.d.mts').KvCacheType;
  requested?: LaunchRequested;
  /** Attached vision projector, weights plus compute buffer; 0 or unset when vision is off. */
  projectorBytes?: number;
  /**
   * Keep the projector on the GPU even when it costs context. Default off: it moves to system
   * RAM whenever on the GPU it would keep the plan short of the context goal.
   */
  fastImages?: boolean;
  /** Settings the user pinned on top of Auto; everything else is still planned. */
  pins?: LaunchPins;
  /** `--lazy-mode`: where the n-gram table lives. Unset is llama.cpp's auto. */
  lazyMode?: 'on' | 'off' | 'auto';
  /** `false` under `--no-mmap`, which keeps the n-gram table in RAM whatever lazyMode says. */
  mmap?: boolean;
}

/**
 * User pins. Unlike `requested`, a pinned context is used even when it does not fit (what does
 * not fit runs from system RAM), and a pinned KV type is never degraded.
 */
export interface LaunchPins {
  /** Per-slot context. */
  ctxPerSlot?: number;
  cache_type?: string;
}

export interface LaunchPlanClampedFrom {
  /** Per-slot tokens we would have wanted before trainCtx/budget reduced the plan. */
  ctx?: number;
  /** KV type we started from when degradation kicked in. */
  cache_type?: string;
}

export interface LlamaLaunchPlan {
  parallel?: number;
  kvUnified?: boolean;
  /** Total tokens for llama.cpp `-c` (one pool when KV is unified). */
  ctx: number;
  ctxPerSlot: number;
  /** `null` on GPU auto (leave `-ngl` unset). `0` on CPU. Never `999`. */
  n_gpu_layers: number | null;
  cache_type: 'f16' | 'q8_0' | 'q4_0';
  /** Resolved `--cache-type-k`, stamped on by buildLlamaServerLaunch. */
  cache_type_k?: string;
  /** Resolved `--cache-type-v`. */
  cache_type_v?: string;
  /** `--swa-full` was requested; sizing drops the sliding-window saving. */
  swa_full?: boolean;
  /** `--spec-type` the launch asked for, when not `none`. */
  spec_type?: string;
  /** `--spec-draft-model` path, when one was set. */
  spec_draft_model?: string;
  /** Draft model size on disk; a second set of weights on the same device budget. */
  draftWeightsBytes?: number;
  /** llama-server's own post-load figure for the speculative context, when it printed one. */
  specContextBytes?: number;
  flash_attn: 'on' | 'auto';
  fits: boolean;
  /** `estimateRunMemory(...).totalGb` at the planned ctx / cache / offload. */
  estimateGb: number;
  /** GPU share of the estimate. */
  vramGb?: number;
  /** MoE expert weights planned in system RAM (`--fit` moves them); 0 when none. */
  expertsOnHostGb?: number;
  /** Physical micro-batch used for this plan, or null for the runtime default. */
  ubatch?: number | null;
  /** Weights with MTP heads that fit: Auto runs `--spec-type draft-mtp`. */
  mtp?: boolean;
  /** Vision projector bytes the plan counted. */
  projectorBytes?: number;
  /** `true`: projector on the GPU. `false`: in system RAM (`--no-mmproj-offload`). Unset: none. */
  mmprojOffload?: boolean;
  /** Most per-slot context this KV type and placement hold with every weight on the card. */
  maxCtxPerSlot?: number;
  /** Per-slot context Auto aims for on this hardware (`autoContextGoal`, capped by trainCtx). */
  goalCtxPerSlot?: number;
  /** VRAM (or RAM on CPU) budget the plan sized against, after the free-VRAM margin. */
  budgetGb?: number;
  /** How far a pinned context overshoots the budget; that much runs from system RAM. */
  overflowGb?: number;
  kvBytesPerToken?: number;
  /** Where the estimate puts each part, in bytes. */
  breakdown?: import('./memory-model.d.mts').MemoryEstimateBreakdown;
  /** Which values came from the user's pins. */
  pinned?: { ctx: boolean; cache_type: boolean };
  reason: string;
  clampedFrom: LaunchPlanClampedFrom | null;
}

export declare function isCpuLlamaVariant(variant?: string | null): boolean;
export declare function flashAttnForVariant(variant?: string | null): 'on' | 'auto';
export declare function launchBudgetBytes(
  hardware?: LaunchHardware | null,
  variant?: string | null,
): number;
export declare function snapContextToLadder(n: number): number;
/** Largest Auto context ≤ n: ladder rungs below 32k, 4096-token steps above. */
export declare function snapAutoContext(n: number): number;
export declare function planLlamaLaunch(input: LaunchPlanInput): LlamaLaunchPlan;

/** llama.cpp `--lazy-mode auto` reads a table from disk on demand once it is over 4 GiB. */
export declare const LAZY_AUTO_MIN_BYTES: number;
/** Whether the n-gram table is read from disk on demand instead of held in RAM. */
export declare function hostTableOnDisk(
  geometry: { hostResidentBytes?: number },
  lazyMode: string | undefined,
  mmap?: boolean,
): boolean;
