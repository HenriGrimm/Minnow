/**
 * The vision projector (`--mmproj`) in the launch plan. Auto keeps it on the GPU when the plan
 * still reaches its context goal with it there, or when Fast images asks for it; otherwise it
 * runs from system RAM (`--no-mmproj-offload`). It never pushes MoE experts off the card.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { buildLlamaServerLaunch } from '../../server/models/llama-args.js';
import { hostTableOnDisk, planLlamaLaunch } from '../../src/models/launch-plan.mjs';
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
/** The same weights with every field geometryFromGgufMetadata reads off the real header. */
const QWEN4_REAL_GEOMETRY = { ...QWEN4_GEOMETRY, inputEmbdBytes: 349634560, mtpLayerBytes: 593886208 };
/** unsloth/Qwen4-35B-A3B-GGUF mmproj-F16.gguf on disk. */
const MMPROJ_FILE_BYTES = 899283200;
const PROJECTOR = projectorBytesFor(MMPROJ_FILE_BYTES);

/** Free-VRAM readings on a 24 GB card, from a spilling plan to a roomy one. */
const FREE_VRAM_STEPS = Array.from({ length: 21 }, (_, i) => 19 + i * 0.2);

function hardware(freeVramGb, gpuVramGb = 24) {
  return { gpuVramGb, freeVramGb, availableRamGb: 47, totalRamGb: 64, backend: 'cuda' };
}

function planQwen4(freeVramGb, projectorBytes = 0, variant = 'cuda-13', extra = {}) {
  return planLlamaLaunch({
    geometry: QWEN4_GEOMETRY,
    weightsBytes: QWEN4_WEIGHTS,
    trainCtx: 1_048_576,
    hardware: hardware(freeVramGb),
    variant,
    projectorBytes,
    ...extra,
  });
}

/** Fast images on: the projector stays on the GPU unless it would spill experts. */
function planFast(freeVramGb, projectorBytes = PROJECTOR) {
  return planQwen4(freeVramGb, projectorBytes, 'cuda-13', { fastImages: true });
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

/** First free-VRAM reading where even Fast images has to keep the projector in RAM. */
function tightFreeVram() {
  const free = FREE_VRAM_STEPS.find((gb) => planFast(gb).mmprojOffload === false);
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
  it('moves the projector to RAM by default when that buys context toward the goal', () => {
    // RTX 4090 with the desktop running: 23,036 MiB free. Measured: 94,208 tokens of q8_0 with
    // the projector in RAM leave 1,555 MiB by llama.cpp's projection and decode at ~180 tok/s.
    const real = { geometry: QWEN4_REAL_GEOMETRY };
    const plan = planQwen4(22.496, PROJECTOR, 'cuda-13', real);
    const without = planQwen4(22.496, 0, 'cuda-13', real);
    assert.equal(plan.mmprojOffload, false);
    assert.equal(plan.projectorBytes, PROJECTOR);
    assert.equal(plan.expertsOnHostGb, 0);
    assert.equal(plan.cache_type, 'q8_0');
    assert.equal(plan.ctxPerSlot, 94208);
    assert.equal(plan.ctx, without.ctx, 'in RAM the projector costs no context');
    assert.match(plan.reason, /Vision projector .* kept in system RAM.*Fast images/);
  });

  it('keeps the projector on the GPU with Fast images, at the cost of context', () => {
    const real = { geometry: QWEN4_REAL_GEOMETRY };
    const fast = planQwen4(22.496, PROJECTOR, 'cuda-13', { ...real, fastImages: true });
    const roomy = planQwen4(22.496, PROJECTOR, 'cuda-13', real);
    assert.equal(fast.mmprojOffload, true);
    assert.equal(fast.expertsOnHostGb, 0);
    assert.ok(fast.ctx < roomy.ctx, `${fast.ctx} vs ${roomy.ctx}`);
    assert.ok(fast.ctx >= 32768, `planned ${fast.ctx}`);
  });

  it('keeps the projector on the GPU when the card reaches the goal with it there', () => {
    const big = planLlamaLaunch({
      geometry: QWEN4_GEOMETRY,
      weightsBytes: QWEN4_WEIGHTS,
      trainCtx: 1_048_576,
      hardware: hardware(46, 48),
      variant: 'cuda-13',
      projectorBytes: PROJECTOR,
    });
    assert.equal(big.mmprojOffload, true);
    assert.ok(big.ctxPerSlot >= 131072, `planned ${big.ctxPerSlot}`);
  });

  it('never lets the projector be what spills MoE experts, Fast images or not', () => {
    for (const gb of FREE_VRAM_STEPS) {
      const without = planQwen4(gb);
      if (without.expertsOnHostGb !== 0) continue;
      for (const plan of [planQwen4(gb, PROJECTOR), planFast(gb)]) {
        assert.equal(plan.expertsOnHostGb, 0, `${gb} GB free`);
        assert.ok(plan.ctx >= 32768, `${gb} GB free planned ${plan.ctx}`);
      }
    }
  });

  it('moves the projector to RAM even with Fast images when on the GPU it would spill experts', () => {
    const free = tightFreeVram();
    const without = planQwen4(free);
    const plan = planFast(free);
    assert.equal(without.expertsOnHostGb, 0);
    assert.equal(plan.expertsOnHostGb, 0);
    assert.equal(plan.ctx, without.ctx);
    assert.equal(plan.cache_type, without.cache_type);
    assert.match(plan.reason, /Vision projector .* kept in system RAM/);
  });

  it('keeps the projector on the GPU with Fast images when experts spill either way', () => {
    // Already spilling: RAM would cost every image ~30x the encode time for ~1 GB of experts.
    const plan = planFast(19);
    assert.ok(planQwen4(19).expertsOnHostGb > 0);
    assert.ok(plan.expertsOnHostGb > 0);
    assert.equal(plan.mmprojOffload, true);
  });

  it('charges RAM only for the experts that leave the card, not all of them', () => {
    // 21 GB free, 8 GB of RAM: ~6 GB of experts spill. Counting all ~18 GB refused the spill
    // and left Auto at a few thousand tokens.
    const plan = planLlamaLaunch({
      geometry: QWEN4_GEOMETRY,
      weightsBytes: QWEN4_WEIGHTS,
      trainCtx: 1_048_576,
      hardware: { ...hardware(20.9), availableRamGb: 8 },
      variant: 'cuda-13',
      projectorBytes: PROJECTOR,
    });
    assert.ok(plan.expertsOnHostGb > 0);
    assert.ok(plan.ctxPerSlot >= 65_536, `planned ${plan.ctxPerSlot}`);
    assert.ok(plan.vramGb <= plan.budgetGb + 0.05, `${plan.vramGb} GB over the ${plan.budgetGb} GB budget`);
  });

  it('gives a CPU run no projector placement', () => {
    const plan = planQwen4(0, PROJECTOR, 'cpu');
    assert.equal(plan.projectorBytes, PROJECTOR);
    assert.equal(plan.mmprojOffload, undefined);
  });
});

describe('buildLlamaServerLaunch projector placement', () => {
  it('attaches the projector in RAM by default on a 24 GB card, and on the GPU with Fast images', () => {
    const launch = launchQwen4(23);
    assert.equal(launch.args[launch.args.indexOf('--mmproj') + 1], '/models/mmproj-F16.gguf');
    assert.equal(launch.args.includes('--no-mmproj-offload'), true);
    assert.equal(launch.plan.mmprojOffload, false);
    assert.equal(launch.plan.projectorBytes, PROJECTOR);

    const fast = launchQwen4(23, { settings: { fast_images: true } });
    assert.equal(fast.args.includes('--no-mmproj-offload'), false);
    assert.equal(fast.plan.mmprojOffload, true);
    assert.ok(fast.plan.ctx < launch.plan.ctx);
    assert.equal(fast.settings.fast_images, true, 'the switch is saved with the load settings');
    assert.equal(launch.settings.fast_images, undefined);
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

    const kept = launchQwen4(23, { settings: { fast_images: true, extra_args: ['--no-mmproj-offload'] } });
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

/** Values of a flag in llama-server argv. */
function argAfter(args, flag) {
  const i = args.lastIndexOf(flag);
  return i >= 0 ? args[i + 1] : undefined;
}

describe('pins on top of Auto', () => {
  const GIB = 1024 ** 3;

  it('reports the uncapped fit, budget and breakdown the Load tab draws', () => {
    const plan = planQwen4(22.5, PROJECTOR);
    assert.equal(plan.pinned, undefined);
    assert.equal(plan.maxCtxPerSlot, plan.ctxPerSlot);
    assert.ok(plan.budgetGb > 20 && plan.budgetGb < 22.5);
    assert.equal(plan.overflowGb, 0);
    assert.ok(plan.breakdown.weightsVram > 15 * GIB);
    assert.ok(plan.kvBytesPerToken > 0);
  });

  it('a pinned context past the fit is used as set, and what does not fit leaves the card', () => {
    const auto = planQwen4(22.5, PROJECTOR);
    const pinned = planQwen4(22.5, PROJECTOR, 'cuda-13', { pins: { ctxPerSlot: 160_000 } });
    assert.equal(pinned.ctx, 160_000);
    assert.deepEqual(pinned.pinned, { ctx: true, cache_type: false });
    assert.ok(pinned.overflowGb > 0);
    assert.ok(pinned.expertsOnHostGb > 0);
    // The spill batch's compute buffer is counted: VRAM stays inside the budget.
    assert.ok(pinned.vramGb <= auto.budgetGb + 0.05, `${pinned.vramGb} GB within ${auto.budgetGb} GB`);
    // The marker still shows where everything fits.
    assert.equal(pinned.maxCtxPerSlot, auto.maxCtxPerSlot);
  });

  it('a pinned context that fits keeps the best KV type for it, never q4_0', () => {
    const f16Fit = planQwen4(22.5, PROJECTOR, 'cuda-13', { pins: { cache_type: 'f16' } }).maxCtxPerSlot;
    const ctx = Math.min(16384, f16Fit);
    assert.ok(ctx >= 4096);
    const pinned = planQwen4(22.5, PROJECTOR, 'cuda-13', { pins: { ctxPerSlot: ctx } });
    assert.equal(pinned.ctx, ctx);
    assert.equal(pinned.cache_type, 'f16');
    assert.equal(pinned.overflowGb, 0);
  });

  it('a pinned KV type is planned exactly and never degraded', () => {
    const f16 = planQwen4(22.5, PROJECTOR, 'cuda-13', { pins: { cache_type: 'f16' } });
    assert.equal(f16.cache_type, 'f16');
    assert.ok(f16.ctxPerSlot < planQwen4(22.5, PROJECTOR).ctxPerSlot);
    const q4 = planQwen4(22.5, PROJECTOR, 'cuda-13', { pins: { cache_type: 'q4_0' } });
    assert.equal(q4.cache_type, 'q4_0');
  });

  it('buildLlamaServerLaunch turns ctx_pin, cache_type_pin and n_gpu_layers_pin into flags', () => {
    const launch = launchQwen4(22.5, {
      settings: { ctx_pin: 65536, cache_type_pin: 'f16', n_gpu_layers_pin: 30 },
    });
    assert.equal(argAfter(launch.args, '-c'), '65536');
    assert.equal(argAfter(launch.args, '--cache-type-k'), 'f16');
    assert.equal(argAfter(launch.args, '-ngl'), '30');
    assert.equal(argAfter(launch.args, '--fit'), 'off');
    assert.equal(launch.settings.fit_mode, 'auto');
    assert.equal(launch.settings.ctx_pin, 65536);
    assert.equal(launch.settings.cache_type_pin, 'f16');
    assert.equal(launch.settings.n_gpu_layers_pin, 30);
  });

  it('a Manual launch ignores pins', () => {
    const launch = launchQwen4(22.5, {
      settings: { fit_mode: 'manual', ctx: 8192, cache_type: 'q8_0', ctx_pin: 65536 },
    });
    assert.equal(argAfter(launch.args, '-c'), '8192');
  });
});

describe('n-gram table placement (--lazy-mode)', () => {
  const GIB = 1024 ** 3;

  it('Auto reads a table over 4 GiB from disk, so it holds no RAM and costs no context', () => {
    const auto = planQwen4(22.5, PROJECTOR);
    const ram = planQwen4(22.5, PROJECTOR, 'cuda-13', { lazyMode: 'off' });
    assert.equal(auto.breakdown.hostTableOnDisk, true);
    assert.equal(ram.breakdown.hostTableOnDisk, false);
    assert.ok(auto.breakdown.hostTable > 10 * GIB);
    // The table never competes for VRAM: placement changes RAM, not context.
    assert.equal(ram.ctx, auto.ctx);
    assert.equal(ram.vramGb, auto.vramGb);
    assert.ok(ram.breakdown.weightsRam - auto.breakdown.weightsRam > 10 * GIB);
  });

  it('a small table stays resident on auto, and --no-mmap always keeps it in RAM', () => {
    assert.equal(hostTableOnDisk({ hostResidentBytes: 2 * GIB }, 'auto'), false);
    assert.equal(hostTableOnDisk({ hostResidentBytes: 2 * GIB }, 'on'), true);
    assert.equal(hostTableOnDisk({ hostResidentBytes: 11 * GIB }, 'on', false), false);
    assert.equal(hostTableOnDisk({ hostResidentBytes: 0 }, 'on'), false);
  });

  it('lazy_mode becomes --lazy-mode, is saved, and extra_args win', () => {
    const disk = launchQwen4(22.5, { settings: { lazy_mode: 'on' } });
    assert.equal(argAfter(disk.args, '--lazy-mode'), 'on');
    assert.equal(disk.settings.lazy_mode, 'on');
    const ram = launchQwen4(22.5, { settings: { lazy_mode: 'off' } });
    assert.equal(argAfter(ram.args, '--lazy-mode'), 'off');
    assert.equal(ram.plan.breakdown.hostTableOnDisk, false);
    const auto = launchQwen4(22.5);
    assert.equal(auto.args.includes('--lazy-mode'), false);
    const extra = launchQwen4(22.5, { settings: { lazy_mode: 'on', extra_args: ['--lazy-mode', 'off'] } });
    assert.deepEqual(extra.args.filter((a) => a === '--lazy-mode').length, 1);
    assert.equal(argAfter(extra.args, '--lazy-mode'), 'off');
    assert.equal(extra.plan.breakdown.hostTableOnDisk, false);
  });
});

describe('Auto goal by card size', () => {
  it('a 32 GB card plans 256k for Qwen4 where a 24 GB card plans 94k', () => {
    const small = planQwen4(22.5, PROJECTOR);
    assert.equal(small.goalCtxPerSlot, 131072);
    const big = planLlamaLaunch({
      geometry: QWEN4_GEOMETRY,
      weightsBytes: QWEN4_WEIGHTS,
      trainCtx: 1_048_576,
      hardware: { gpuVramGb: 31.84, freeVramGb: 30.3, availableRamGb: 47, totalRamGb: 64, backend: 'cuda' },
      variant: 'cuda-13',
      projectorBytes: PROJECTOR,
    });
    assert.equal(big.goalCtxPerSlot, 262144);
    assert.ok(big.ctxPerSlot >= 262144, `${big.ctxPerSlot}`);
  });
});
