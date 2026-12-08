/**
 * The vision projector (`--mmproj`) in the launch plan: llama.cpp puts it on the GPU and
 * `--fit` reserves room for it, so the plan budgets it there, and moves it to system RAM
 * (`--no-mmproj-offload`) only when on the GPU it would push MoE experts off the card.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildLlamaServerLaunch } from '../../server/models/llama-args.js';
import { planLlamaLaunch } from '../../src/models/launch-plan.mjs';
import {
  estimateRunMemory,
  MMPROJ_COMPUTE_BYTES,
  projectorBytesFor,
} from '../../src/models/memory-model.mjs';

/** Merged header of Qwen4-35B-A3B UD-IQ4_XS (both shards), as gguf-metadata.js reads it. */
const QWEN4_HEADER = {
  arch: 'qwen4exp',
  tokenizerPre: 'qwen4',
  nLayers: 41,
  nHead: 16,
  nKvHeads: 2,
  headDim: 256,
  nEmbd: 2048,
  nVocab: 248320,
  nExperts: 256,
  swaWindow: 0,
  swaPeriod: 4,
  nFullAttentionLayers: 11,
  fullAttentionInterval: 4,
  nextnPredictLayers: 1,
  indexerKeyLength: 128,
  trainCtx: 1048576,
  layerBytes: 19733974528,
  fixedBytes: 771301376,
  hostResidentBytes: 11520258048,
  expertBytes: 18001952768,
  tokenEmbdBytes: 349634560,
  outputBytes: 417177600,
  splitCount: 2,
};
const QWEN4_GEOMETRY = {
  nFullAttentionLayers: 11,
  nLayers: 41,
  nKvHeads: 2,
  headDim: 256,
  nEmbd: 2048,
  nVocab: 248320,
  nExperts: 256,
  swaWindow: 0,
  swaPeriod: 4,
  source: 'gguf',
  layerBytes: 19733974528,
  fixedBytes: 771301376,
  hostResidentBytes: 11520258048,
  expertBytes: 18001952768,
  indexerKeyLength: 128,
  nextnPredictLayers: 1,
};
const QWEN4_WEIGHTS = 32036540704;
/** unsloth/Qwen4-35B-A3B-GGUF mmproj-F16.gguf on disk. */
const MMPROJ_FILE_BYTES = 899283200;
const PROJECTOR = projectorBytesFor(MMPROJ_FILE_BYTES);

/** Free-VRAM readings on a 24 GB card, from a spilling plan to a roomy one. */
const FREE_VRAM_STEPS = Array.from({ length: 21 }, (_, i) => 19 + i * 0.2);

function hardware(freeVramGb) {
  return { gpuVramGb: 24, freeVramGb, availableRamGb: 47, totalRamGb: 64, backend: 'cuda' };
}

function planQwen4(freeVramGb, projectorBytes = 0, variant = 'cuda-13') {
  return planLlamaLaunch({
    geometry: QWEN4_GEOMETRY,
    weightsBytes: QWEN4_WEIGHTS,
    trainCtx: 1_048_576,
    hardware: hardware(freeVramGb),
    variant,
    projectorBytes,
  });
}

function launchQwen4(freeVramGb, extra = {}) {
  return buildLlamaServerLaunch({
    modelPath: '/models/UD-IQ4_XS/Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf',
    port: 8085,
    hardware: hardware(freeVramGb),
    variant: 'cuda-13',
    ggufMeta: QWEN4_HEADER,
    weightsBytes: QWEN4_WEIGHTS,
    mmprojPath: '/models/mmproj-F16.gguf',
    mmprojBytes: MMPROJ_FILE_BYTES,
    ...extra,
  });
}

/** First free-VRAM reading where the auto plan keeps the projector in RAM. */
function tightFreeVram() {
  const free = FREE_VRAM_STEPS.find((gb) => planQwen4(gb, PROJECTOR).mmprojOffload === false);
  assert.ok(free != null, 'some reading on a 24 GB card is tight enough to move the projector');
  return free;
}

describe('projector memory', () => {
  it('is the projector file plus a compute buffer, and nothing without one', () => {
    assert.equal(projectorBytesFor(MMPROJ_FILE_BYTES), MMPROJ_FILE_BYTES + MMPROJ_COMPUTE_BYTES);
    assert.equal(projectorBytesFor(0), 0);
    assert.equal(projectorBytesFor(Number.NaN), 0);
  });

  it('counts against VRAM on the GPU, and against RAM only with --no-mmproj-offload', () => {
    const base = { geometry: QWEN4_GEOMETRY, weightsBytes: QWEN4_WEIGHTS, ctx: 32768, backend: 'cuda', mtp: false };
    const none = estimateRunMemory(base);
    const onGpu = estimateRunMemory({ ...base, projectorBytes: PROJECTOR });
    const inRam = estimateRunMemory({ ...base, projectorBytes: PROJECTOR, projectorOffload: false });

    assert.equal(onGpu.vramBytes - none.vramBytes, PROJECTOR);
    assert.equal(onGpu.fitBytes - none.fitBytes, PROJECTOR);
    assert.equal(onGpu.breakdown.projectorVram, PROJECTOR);

    assert.equal(inRam.vramBytes, none.vramBytes);
    assert.equal(inRam.ramBytes - none.ramBytes, PROJECTOR);
    assert.equal(inRam.fitBytes, none.fitBytes, 'a projector in RAM does not compete for the card');
    assert.equal(inRam.breakdown.projectorRam, PROJECTOR);
  });

  it('lives in RAM on a CPU run', () => {
    const base = { geometry: QWEN4_GEOMETRY, weightsBytes: QWEN4_WEIGHTS, ctx: 8192, backend: 'cpu', nGpuLayers: 0 };
    const cpu = estimateRunMemory({ ...base, projectorBytes: PROJECTOR });
    assert.equal(cpu.vramBytes, 0);
    assert.equal(cpu.ramBytes - estimateRunMemory(base).ramBytes, PROJECTOR);
  });
});

describe('planLlamaLaunch with a vision projector', () => {
  it('budgets the projector on the GPU when the card has room, at the cost of context', () => {
    const roomy = planQwen4(23);
    const withProjector = planQwen4(23, PROJECTOR);
    assert.equal(withProjector.mmprojOffload, true);
    assert.equal(withProjector.projectorBytes, PROJECTOR);
    assert.equal(withProjector.expertsOnHostGb, 0);
    assert.ok(withProjector.ctx < roomy.ctx, `${withProjector.ctx} vs ${roomy.ctx}`);
    assert.equal(roomy.mmprojOffload, undefined);
    assert.equal(roomy.projectorBytes, undefined);
  });

  it('never lets the projector be what spills MoE experts', () => {
    for (const gb of FREE_VRAM_STEPS) {
      const without = planQwen4(gb);
      const withProjector = planQwen4(gb, PROJECTOR);
      if (without.expertsOnHostGb === 0) {
        assert.equal(withProjector.expertsOnHostGb, 0, `${gb} GB free`);
        assert.ok(withProjector.ctx >= 32768, `${gb} GB free planned ${withProjector.ctx}`);
      }
    }
  });

  it('moves the projector to RAM when on the GPU it would spill experts', () => {
    const free = tightFreeVram();
    const without = planQwen4(free);
    const plan = planQwen4(free, PROJECTOR);
    assert.equal(without.expertsOnHostGb, 0);
    assert.equal(plan.expertsOnHostGb, 0);
    assert.equal(plan.ctx, without.ctx);
    assert.equal(plan.cache_type, without.cache_type);
    assert.match(plan.reason, /Vision projector .* kept in system RAM/);
  });

  it('keeps the projector on the GPU when experts spill either way', () => {
    // Already spilling: RAM would cost every image ~30x the encode time for ~1 GB of experts.
    const plan = planQwen4(19, PROJECTOR);
    assert.ok(planQwen4(19).expertsOnHostGb > 0);
    assert.ok(plan.expertsOnHostGb > 0);
    assert.equal(plan.mmprojOffload, true);
  });

  it('gives a CPU run no projector placement', () => {
    const plan = planQwen4(0, PROJECTOR, 'cpu');
    assert.equal(plan.projectorBytes, PROJECTOR);
    assert.equal(plan.mmprojOffload, undefined);
  });
});

describe('buildLlamaServerLaunch projector placement', () => {
  it('attaches the projector on the GPU when there is room', () => {
    const launch = launchQwen4(23);
    assert.equal(launch.args[launch.args.indexOf('--mmproj') + 1], '/models/mmproj-F16.gguf');
    assert.equal(launch.args.includes('--no-mmproj-offload'), false);
    assert.equal(launch.plan.mmprojOffload, true);
    assert.equal(launch.plan.projectorBytes, PROJECTOR);
  });

  it('passes --no-mmproj-offload when the plan keeps the projector in RAM', () => {
    const launch = launchQwen4(tightFreeVram());
    assert.ok(launch.args.includes('--mmproj'));
    assert.ok(launch.args.includes('--no-mmproj-offload'));
    assert.equal(launch.plan.mmprojOffload, false);
  });

  it('leaves the placement to extra_args when the user set one', () => {
    const forced = launchQwen4(tightFreeVram(), { settings: { extra_args: ['--mmproj-offload'] } });
    assert.equal(forced.args.includes('--no-mmproj-offload'), false);
    assert.equal(forced.plan.mmprojOffload, true);

    const kept = launchQwen4(23, { settings: { extra_args: ['--no-mmproj-offload'] } });
    assert.equal(kept.args.filter((a) => a === '--no-mmproj-offload').length, 1);
    assert.equal(kept.plan.mmprojOffload, false);
  });

  it('budgets nothing when vision is off', () => {
    const off = launchQwen4(tightFreeVram(), { settings: { no_mmproj: true } });
    assert.equal(off.args.includes('--mmproj'), false);
    assert.equal(off.args.includes('--no-mmproj-offload'), false);
    assert.equal(off.plan.projectorBytes, undefined);
  });

  it('keeps the projector on the GPU in a manual launch unless the user moved it', () => {
    const manual = launchQwen4(tightFreeVram(), { settings: { fit_mode: 'manual' } });
    assert.ok(manual.args.includes('--mmproj'));
    assert.equal(manual.args.includes('--no-mmproj-offload'), false);
    assert.equal(manual.plan.mmprojOffload, true);
  });
});
