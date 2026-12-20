import type { GeometrySource, ModelGeometry } from './model-geometry.d.mts';

export declare const GIB: number;
export declare const KV_TYPE_BYTES: Record<string, number>;
export declare const WEIGHT_GIB_PER_BILLION: Record<string, number>;
export declare const DEFAULT_WEIGHT_GIB_PER_BILLION: number;
export declare const DEFAULT_UBATCH: number;
/** Compute buffer a vision projector reserves on its device, on top of its weights. */
export declare const MMPROJ_COMPUTE_BYTES: number;
/** A projector's file size plus its compute buffer; 0 when there is none. */
export declare function projectorBytesFor(fileBytes: number): number;

/**
 * A KV cache quantization: one value for both caches, or a `--cache-type-k` /
 * `--cache-type-v` pair when the user set them independently.
 */
export type KvCacheType = string | { k?: string; v?: string };

export interface MemoryEstimateInput {
  geometry: ModelGeometry;
  /** Exact file size when the weights are on disk. */
  weightsBytes: number;
  ctx: number;
  /** `--cache-type-k/v`; a single value or a `{k, v}` pair. Defaults to f16. */
  cacheType?: KvCacheType;
  /** llama.cpp `-ngl`. Undefined or >= nLayers means all layers on GPU. */
  nGpuLayers?: number;
  /** cuda | rocm | vulkan | metal | cpu. */
  backend?: string;
  deviceCount?: number;
  ubatch?: number;
  parallel?: number;
  kvUnified?: boolean;
  /** `--swa-full`: sliding-window layers hold the full context. */
  swaFull?: boolean;
  /** Speculative draft model file size, when one is set. */
  draftWeightsBytes?: number;
  /** MoE expert bytes moved to system RAM (`--n-cpu-moe`, or what `--fit` spills). */
  expertsOnHostBytes?: number;
  /**
   * `false`: MTP is off, so the MTP block(s) (`geometry.mtpLayerBytes`) are never loaded.
   * `true` also counts the draft context MTP runs in.
   */
  mtp?: boolean;
  /** KV type of the MTP draft context (`--spec-draft-type-k/v`); default f16. */
  draftCacheType?: KvCacheType;
  /** Vision projector (`--mmproj`) weights plus compute buffer; on the GPU whenever the model is. */
  projectorBytes?: number;
  /** `false`: `--no-mmproj-offload` keeps the projector in system RAM. */
  projectorOffload?: boolean;
  /** The n-gram / per-layer embedding table is read from disk on demand, so it costs no RAM. */
  hostTableOnDisk?: boolean;
}

export interface MemoryEstimateBreakdown {
  weightsVram: number;
  weightsRam: number;
  /** Part of `weightsRam` that stays in RAM at every `-ngl` (n-gram tables, spilled experts). */
  weightsHostOnly: number;
  /** The n-gram / per-layer embedding table (file bytes); 0 when the model has none. */
  hostTable: number;
  /** `true`: that table is read from disk on demand and is not in `weightsRam`. */
  hostTableOnDisk: boolean;
  kvVram: number;
  kvRam: number;
  compute: number;
  overhead: number;
  /** Vision projector bytes on the GPU. */
  projectorVram: number;
  /** Vision projector bytes in system RAM (`--no-mmproj-offload`, or a CPU run). */
  projectorRam: number;
}

export interface MemoryEstimate {
  vramGb: number;
  ramGb: number;
  totalGb: number;
  vramBytes: number;
  ramBytes: number;
  totalBytes: number;
  /** What must fit the budget: `totalBytes` minus host-only weights on a GPU run. */
  fitBytes: number;
  kvBytesPerToken: number;
  gpuLayers: number;
  nLayers: number;
  geometrySource: GeometrySource;
  /** Bytes. */
  breakdown: MemoryEstimateBreakdown;
}

export declare function kvElementBytes(cacheType?: string | null): number;
export declare function isQwen4Metal(geometry: ModelGeometry, backend?: string): boolean;
export declare function kvElementBytesPair(
  cacheType?: KvCacheType | null,
): { k: number; v: number };
export declare function fullAttentionLayers(geometry: ModelGeometry): number;
export declare function kvCacheBytes(
  geometry: ModelGeometry,
  ctx: number,
  cacheType?: KvCacheType,
  opts?: { ubatch?: number; parallel?: number; swaFull?: boolean },
): number;
export declare function kvBytesPerToken(
  geometry: ModelGeometry,
  cacheType?: KvCacheType,
): number;
export declare function computeBufferBytes(
  geometry: ModelGeometry,
  opts?: { ubatch?: number },
): number;
/** KV cache and compute graph of the draft context `--spec-type draft-mtp` creates. */
/** Host-side allocations every run makes, GPU or not (GiB). */
export declare const HOST_OVERHEAD_GIB: number;
export declare function mtpDraftContextBytes(
  geometry: ModelGeometry,
  ctx: number,
  cacheType?: KvCacheType,
): number;
export declare function backendOverheadBytes(
  backend?: string | null,
  deviceCount?: number,
): number;
export declare function weightsBytesFor(paramsB: number, quant: string): number;
export declare function estimateRunMemory(input: MemoryEstimateInput): MemoryEstimate;
export declare function maxContextForBudget(
  geometry: ModelGeometry,
  budgetBytes: number,
  cacheType?: KvCacheType,
  opts?: {
    ubatch?: number;
    minCtx?: number;
    maxCtx?: number;
    /**
     * `'power2'` (default) preserves Discover/fit.ts display values.
     * `'none'` returns the raw token count so launch-plan can snap to CONTEXT_LADDER.
     */
    snap?: 'power2' | 'none';
  },
): number;
export declare function formatMemoryEstimate(estimate: MemoryEstimate): string;
