import type { HubFile } from './api-client';
import { defaultSharedSlots, launchBudgetBytes } from './launch-plan.mjs';
import { estimateRunMemory, GIB, projectorBytesFor } from './memory-model.mjs';
import { geometryFromGgufMetadata } from './model-geometry.mjs';
import { estimateServeMemory, type GgufGeometryFacts } from './serve-memory-estimate';
import type { HardwareSnapshot } from './types';

export type DiscoverFitTier = 'gpu' | 'gpu-ram' | 'ram' | 'none' | 'unknown';

export interface DiscoverFit {
  label: string;
  detail: string;
  /** Memory the binding tier needs: VRAM on a GPU tier, everything on the RAM tier. */
  memoryGb: number | null;
  /** System RAM a GPU tier also uses (n-gram tables, MoE experts); 0 when none. */
  ramGb: number;
  fits: boolean;
  tier: DiscoverFitTier;
  tone: 'good' | 'warning' | 'unknown';
}

/** Estimates carry this much headroom over the model, matching the Load tab's planner margin. */
const HEADROOM = 1.1;
const GPU_FRACTION = 0.9;
const RAM_FRACTION = 0.85;

/**
 * Use the serving estimator with real artifact bytes; never silently lower context to claim a fit.
 *
 * With GGUF header facts (`gguf`, from the hub header or the curated list) the check follows
 * what llama.cpp does: tables it keeps in system RAM are not charged to the GPU, and a
 * mixture-of-experts model that overflows the card can keep its experts in RAM while
 * attention and the KV cache stay on the GPU. Facts from another quant of the same model are
 * fine: the byte roles are scaled to `sizeBytes`.
 */
export function discoverFit(input: {
  name: string;
  sizeBytes: number | null;
  projectorSizeBytes?: number | null;
  params: number | null;
  arch?: string;
  context: number;
  maxContext?: number;
  hardware: HardwareSnapshot | null;
  gguf?: GgufGeometryFacts | null;
}): DiscoverFit {
  const hw = input.hardware;
  const unknown: DiscoverFit = {
    label: 'Fit unknown',
    detail:
      'Estimates need the download size, model metadata, and detected hardware.',
    memoryGb: null,
    ramGb: 0,
    fits: false,
    tier: 'unknown',
    tone: 'unknown',
  };
  const geometry = input.gguf ? geometryFromGgufMetadata(input.gguf) : null;
  if (!hw || !input.sizeBytes || (!input.params && !geometry)) return unknown;
  const maxContext = input.maxContext ?? (Number(input.gguf?.trainCtx) > 0 ? Number(input.gguf?.trainCtx) : undefined);
  if (maxContext && input.context > maxContext) {
    return {
      ...unknown,
      label: 'Context too long',
      detail: `This model supports ${maxContext.toLocaleString()} tokens. Lower the target context.`,
      tone: 'warning',
    };
  }
  const gpu = hw.hasGpu && (hw.gpuVramGb ?? 0) > 0;
  const singleGpu = hw.gpus?.length
    ? Math.max(...hw.gpus.map((device) => device.vramGb))
    : (hw.gpuVramGb ?? 0) / Math.max(1, hw.gpuCount || 1);
  const usableGpuGb = hw.unifiedMemory ? Math.min(hw.gpuVramGb ?? 0, hw.availableRamGb) : singleGpu;
  const gpuBudgetGb = usableGpuGb * GPU_FRACTION;
  const ramBudgetGb = hw.availableRamGb * RAM_FRACTION;
  const ctxText = input.context.toLocaleString();
  const caveat = 'Other apps and runtime settings affect actual fit.';

  const weightsBytes = input.sizeBytes - (input.projectorSizeBytes ?? 0);
  const projectorBytes = projectorBytesFor(input.projectorSizeBytes ?? 0);
  if (geometry) {
    const roles = (geometry.layerBytes ?? 0) + (geometry.fixedBytes ?? 0) + (geometry.hostResidentBytes ?? 0);
    const scale = roles > 0 ? weightsBytes / roles : 1;
    const tableBytes = (geometry.hostResidentBytes ?? 0) * scale;
    const expertBytes = (geometry.expertBytes ?? 0) * scale;
    // Matches the Load planner: MTP (its block and draft context) for any weights with heads.
    const mtp = Number(geometry.nextnPredictLayers) > 0;
    const sharedSlots = defaultSharedSlots(geometry, hw.backend, hw.totalRamGb);
    const run = (nGpuLayers: number | undefined, expertsOnHostBytes = 0) =>
      estimateRunMemory({
        geometry, weightsBytes, projectorBytes, ctx: input.context, backend: hw.backend, nGpuLayers, expertsOnHostBytes, mtp,
        parallel: sharedSlots || 1, kvUnified: sharedSlots > 0,
      });
    const gb = (bytes: number) => (bytes * HEADROOM) / GIB;
    // Exact geometry: judge the GPU tiers against the Load planner's own budget, so Discover
    // never calls a model too big that Auto then loads fully on the card.
    const planBudget = launchBudgetBytes({ selectedGpuVramGb: usableGpuGb }, hw.backend || 'cuda');
    // llama.cpp maps the n-gram table and reads only the rows a prompt touches, so it never has
    // to be resident; spilled experts are read on every token and do.
    const residentRamGb = (bytes: number) => Math.max(0, bytes - tableBytes) / GIB;
    const tableNote = tableBytes > 0.5 * GIB
      ? ` The ${(tableBytes / GIB).toFixed(1)} GiB n-gram table stays in system RAM and is read from disk as needed.`
      : '';

    if (gpu) {
      const full = run(undefined);
      if (full.fitBytes <= planBudget) {
        return {
          label: hw.unifiedMemory ? 'Fits unified memory' : 'Fits GPU memory',
          memoryGb: full.vramBytes / GIB,
          ramGb: full.ramBytes / GIB,
          fits: true,
          tier: 'gpu',
          tone: 'good',
          detail: `Estimated ${(full.vramBytes / GIB).toFixed(1)} GiB of GPU memory at ${ctxText} tokens, including runtime overhead.${tableNote} Based on the model file's own header. ${caveat}`,
        };
      }
      if (expertBytes > 0 && !hw.unifiedMemory) {
        // Only the experts that do not fit leave the card, as llama.cpp's --fit does.
        const overflow = Math.min(expertBytes, full.fitBytes - planBudget);
        const spilled = run(undefined, overflow);
        if (spilled.fitBytes <= planBudget && residentRamGb(spilled.ramBytes) <= ramBudgetGb) {
          return {
            label: 'Fits GPU + RAM',
            memoryGb: spilled.vramBytes / GIB,
            ramGb: spilled.ramBytes / GIB,
            fits: true,
            tier: 'gpu-ram',
            tone: 'good',
            detail: `Attention and the ${ctxText}-token context fit the GPU; about ${(overflow / GIB).toFixed(1)} GiB of mixture-of-experts weights run from system RAM. Generation stays fast; long prompts are read more slowly.${tableNote} ${caveat}`,
          };
        }
      }
    }
    const cpu = run(0);
    const totalGb = gb(cpu.totalBytes - tableBytes);
    const fitsRam = residentRamGb(cpu.totalBytes) * HEADROOM <= ramBudgetGb;
    return {
      label: fitsRam ? 'Fits in RAM' : 'Exceeds memory budget',
      memoryGb: totalGb,
      ramGb: totalGb,
      fits: fitsRam,
      tier: fitsRam ? 'ram' : 'none',
      tone: fitsRam && !gpu ? 'good' : 'warning',
      detail: `Estimated ${totalGb.toFixed(1)} GiB at ${ctxText} tokens, including runtime overhead and headroom.${fitsRam && gpu ? ' CPU execution will be slower.' : ''}${tableNote} ${caveat}`,
    };
  }

  const memory = estimateServeMemory({
    weightsGb: weightsBytes / GIB,
    paramsB: input.params,
    name: input.name,
    arch: input.arch,
    ctx: input.context,
    backend: hw.backend,
    nGpuLayers: gpu ? 999 : 0,
  });
  const memoryGb = (memory.totalGb + projectorBytes / GIB) * HEADROOM;
  const fitsGpu = gpu && memoryGb <= gpuBudgetGb;
  const fitsRam = memoryGb <= ramBudgetGb;
  const label = fitsGpu
    ? hw.unifiedMemory
      ? 'Fits unified memory'
      : 'Fits GPU memory'
    : fitsRam
      ? 'Fits in RAM'
      : 'Exceeds memory budget';
  return {
    label,
    memoryGb,
    ramGb: 0,
    fits: fitsGpu || fitsRam,
    tier: fitsGpu ? 'gpu' : fitsRam ? 'ram' : 'none',
    tone: fitsGpu || (!gpu && fitsRam) ? 'good' : 'warning',
    detail: `Estimated ${memoryGb.toFixed(1)} GiB at ${ctxText} tokens, including runtime overhead and headroom.${fitsRam && !fitsGpu ? ' CPU execution will be slower.' : ''} ${memory.geometrySource === 'heuristic' ? 'Approximate model geometry.' : 'Based on model-family geometry.'} ${caveat}`,
  };
}

/** "~19.4 GiB" or "~19.4 GiB VRAM + 11.2 GiB RAM" for a fit readout. */
export function formatDiscoverMemory(fit: DiscoverFit): string {
  if (!fit.memoryGb) return 'Unknown memory';
  if ((fit.tier === 'gpu' || fit.tier === 'gpu-ram') && fit.ramGb >= 0.5) {
    return `~${fit.memoryGb.toFixed(1)} GiB VRAM + ${fit.ramGb.toFixed(1)} GiB RAM`;
  }
  return `~${fit.memoryGb.toFixed(1)} GiB`;
}

export interface DiscoverVariant {
  file: HubFile;
  fit: DiscoverFit;
}

/** Choose a balanced download from the fastest fitting memory tier. */
export function recommendDiscoverVariant(
  variants: DiscoverVariant[],
  preferredFilename?: string,
): DiscoverVariant | undefined {
  const available = variants.filter(({ file }) => !file.error);
  const fitting = available.filter(({ fit }) => fit.fits);
  const fastest = (['gpu', 'gpu-ram', 'ram'] as const)
    .map((tier) => fitting.filter(({ fit }) => fit.tier === tier))
    .find((tier) => tier.length);
  const candidates = fastest ?? available;
  const preferred = candidates.find(({ file }) => file.filename === preferredFilename)
    ?? candidates.find(({ file }) => file.quant === 'Q4_K_M');

  if (fitting.length) {
    return preferred ?? candidates.reduce<DiscoverVariant | undefined>((largest, candidate) =>
      (candidate.file.sizeBytes ?? 0) > (largest?.file.sizeBytes ?? 0) ? candidate : largest, undefined);
  }
  const smallest = candidates.reduce<DiscoverVariant | undefined>((best, candidate) =>
    (candidate.fit.memoryGb ?? Infinity) < (best?.fit.memoryGb ?? Infinity) ? candidate : best, undefined);
  return smallest ?? preferred ?? candidates[0];
}
