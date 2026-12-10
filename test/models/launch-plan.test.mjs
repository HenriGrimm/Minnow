/**
 * Pure unit tests for planLlamaLaunch. No mock.module — the planner has no I/O.
 *
 * Expected ctx values below are locked from the algorithm (snap-to-ladder after
 * maxContextForBudget snap:'none'). If they move, the launch defaults users will
 * see in Phase 1c moved with them.
 */
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { DEFAULT_CONTEXT_TOKENS } from '../../server/models/default-context-tokens.js';
import {
  AUTO_CONTEXT_GOAL_LARGE_TOKENS,
  AUTO_CONTEXT_GOAL_TOKENS,
  autoContextGoal,
  CONTEXT_LADDER,
  CONTEXT_STEP_TOKENS,
  launchBudgetBytes,
  MAX_CONTEXT_TOKENS,
  MOE_SPILL_CONTEXT_TOKENS,
  SPILL_UBATCH,
  MOE_GPU_UBATCH,
  FREE_VRAM_MARGIN_MIB,
  planLlamaLaunch,
  PREFERRED_CONTEXT_TOKENS,
  Q8_MIN_CONTEXT_GAIN,
  snapAutoContext,
  snapContextToLadder,
} from '../../src/models/launch-plan.mjs';
import { estimateRunMemory, GIB, weightsBytesFor } from '../../src/models/memory-model.mjs';
import { resolveGeometry } from '../../src/models/model-geometry.mjs';

/** Llama-like 8B GQA, header-quality geometry. */
const DENSE_8B = {
  nLayers: 32,
  nKvHeads: 8,
  headDim: 128,
  nEmbd: 4096,
  nVocab: 128256,
  nExperts: 0,
  swaWindow: 0,
  swaPeriod: 1,
  source: 'gguf',
};

/** Gemma-style SWA: 1 full-attn layer in 6, 1024-token window. Same KV heads as DENSE_8B. */
const GEMMA_SWA = {
  nLayers: 48,
  nKvHeads: 8,
  headDim: 256,
  nEmbd: 4096,
  nVocab: 128256,
  nExperts: 0,
  swaWindow: 1024,
  swaPeriod: 6,
  source: 'gguf',
};

const MOE_30B_A3B = resolveGeometry({ architecture: 'qwen3_moe', paramsB: 30, activeParamsB: 3 });

const WEIGHTS_8B_Q4_KM = weightsBytesFor(8, 'Q4_K_M');
const WEIGHTS_8B_Q6_K = weightsBytesFor(8, 'Q6_K');
const WEIGHTS_30B_Q4_KM = weightsBytesFor(30, 'Q4_K_M');

/** Typical Llama-3.1 header; large enough that parallel=4 still keeps total -c ≤ trainCtx. */
const TRAIN_CTX = 131072;

const VRAM_GBS = [6, 8, 12, 24, 96];

function cudaHw(gpuVramGb) {
  return { gpuVramGb, availableRamGb: 32, totalRamGb: 64, backend: 'cuda' };
}

function planCuda(geometry, weightsBytes, gpuVramGb, extra = {}) {
  return planLlamaLaunch({
    geometry,
    weightsBytes,
    trainCtx: TRAIN_CTX,
    hardware: cudaHw(gpuVramGb),
    variant: 'cuda-12.4',
    ...extra,
  });
}

function estimatePlan(geometry, weightsBytes, plan, variant) {
  const cpu = variant === 'cpu';
  let backend = 'cuda';
  if (cpu) backend = 'cpu';
  else if (variant.includes('metal')) backend = 'metal';
  else if (variant.includes('vulkan')) backend = 'vulkan';
  return estimateRunMemory({
    geometry,
    weightsBytes,
    ctx: plan.ctx,
    cacheType: plan.cache_type,
    backend,
    nGpuLayers: cpu ? 0 : undefined,
  });
}

// ── launch-plan constants ────────────────────────────────────────────────────

describe('launch-plan constants', () => {
  it('keeps the deprecated 125k export unchanged so Discover ranking does not move', () => {
    assert.equal(DEFAULT_CONTEXT_TOKENS, 125000);
    assert.equal(PREFERRED_CONTEXT_TOKENS, 32768);
  });

  it('exports the locked context ladder including non-power-of-two rungs', () => {
    assert.deepEqual(CONTEXT_LADDER, [
      4096, 6144, 8192, 12288, 16384, 24576, 32768, 49152, 65536, 81920, 98304, 114688, 131072,
      196608, 262144, 393216, 524288, 786432, 1048576,
    ]);
    assert.equal(MAX_CONTEXT_TOKENS, CONTEXT_LADDER[CONTEXT_LADDER.length - 1]);
  });

  it('aims Auto at 128k and sizes it in 4k steps above 32k', () => {
    assert.equal(AUTO_CONTEXT_GOAL_TOKENS, 131072);
    assert.equal(CONTEXT_STEP_TOKENS, 4096);
    assert.equal(snapAutoContext(114000), 110592);
    assert.equal(snapAutoContext(114688), 114688);
    assert.equal(snapAutoContext(30000), 24576, 'the ladder still rules below 32k');
    assert.equal(snapAutoContext(3000), 0);
  });

  it('aims for 256k on a 32 GB-class card and 128k below, by card size not free VRAM', () => {
    assert.equal(AUTO_CONTEXT_GOAL_LARGE_TOKENS, 262144);
    assert.equal(autoContextGoal({ gpuVramGb: 24, freeVramGb: 22 }), AUTO_CONTEXT_GOAL_TOKENS);
    // An RTX 5090 reports 31.8 GiB; it is a 32 GB card.
    assert.equal(autoContextGoal({ gpuVramGb: 31.84, freeVramGb: 12 }), AUTO_CONTEXT_GOAL_LARGE_TOKENS);
    assert.equal(autoContextGoal({ gpuVramGb: 96 }), AUTO_CONTEXT_GOAL_LARGE_TOKENS);
    // Under --device the smallest selected card decides.
    assert.equal(autoContextGoal({ gpuVramGb: 48, selectedGpuVramGb: 24 }), AUTO_CONTEXT_GOAL_TOKENS);
    assert.equal(autoContextGoal({}), AUTO_CONTEXT_GOAL_TOKENS);
  });
});

// ── launchBudgetBytes ────────────────────────────────────────────────────────

describe('launchBudgetBytes', () => {
  it('reserves 0.9 GiB on small NVIDIA cards because 8% of 6 GB is not enough WDDM headroom', () => {
    assert.equal(launchBudgetBytes(cudaHw(6), 'cuda-12.4'), 6 * GIB - 0.9 * GIB);
    assert.equal(launchBudgetBytes(cudaHw(8), 'cuda-12.4'), 8 * GIB - 0.9 * GIB);
  });

  it('switches to 8% reserve once that exceeds 0.9 GiB', () => {
    assert.equal(launchBudgetBytes(cudaHw(12), 'cuda-12.4'), 12 * GIB - 12 * GIB * 0.08);
    assert.equal(launchBudgetBytes(cudaHw(24), 'cuda-12.4'), 24 * GIB - 24 * GIB * 0.08);
    assert.equal(launchBudgetBytes(cudaHw(96), 'cuda-12.4'), 96 * GIB - 96 * GIB * 0.08);
  });

  it('uses a RAM fraction on CPU so the OS and the Minnow UI keep a working set', () => {
    const hw = { gpuVramGb: 0, availableRamGb: 32, totalRamGb: 64, backend: 'cpu_x86' };
    assert.equal(launchBudgetBytes(hw, 'cpu'), Math.min(32 * 0.7, 64 * 0.55) * GIB);
  });
});

// ── snapContextToLadder ──────────────────────────────────────────────────────

describe('snapContextToLadder', () => {
  it('picks the largest rung that still fits, including non-pot values', () => {
    assert.equal(snapContextToLadder(4096), 4096);
    assert.equal(snapContextToLadder(5000), 4096);
    assert.equal(snapContextToLadder(6144), 6144);
    assert.equal(snapContextToLadder(12000), 8192);
    assert.equal(snapContextToLadder(12288), 12288);
    assert.equal(snapContextToLadder(32768), 32768);
    assert.equal(snapContextToLadder(40000), 32768);
  });

  it('returns 0 below the first rung so the planner can degrade cache type', () => {
    assert.equal(snapContextToLadder(4095), 0);
    assert.equal(snapContextToLadder(0), 0);
  });
});

// ── planLlamaLaunch 8B dense ─────────────────────────────────────────────────

describe('planLlamaLaunch 8B dense × VRAM', () => {
  // Locked 2026-12-08 (auto context: toward 128k, q8_0 when it plans 25% more than f16) from
  // planLlamaLaunch + weightsBytesFor(8, 'Q4_K_M'). 12 GB trades f16 for q8_0 to pass 64k.
  const EXPECTED = {
    6: { ctxPerSlot: 4096, cache_type: 'q4_0', fits: false },
    8: { ctxPerSlot: 24576, cache_type: 'q8_0', fits: true },
    12: { ctxPerSlot: 90112, cache_type: 'q8_0', fits: true },
    24: { ctxPerSlot: 131072, cache_type: 'f16', fits: true },
    96: { ctxPerSlot: 131072, cache_type: 'f16', fits: true },
  };

  it('matches the locked ctx table and stays on the Auto grid', () => {
    for (const vram of VRAM_GBS) {
      const plan = planCuda(DENSE_8B, WEIGHTS_8B_Q4_KM, vram);
      const expected = EXPECTED[vram];
      assert.equal(plan.ctxPerSlot, expected.ctxPerSlot, `${vram}GB ctxPerSlot`);
      assert.equal(plan.ctx, expected.ctxPerSlot, `${vram}GB ctx at parallel=1`);
      assert.equal(plan.cache_type, expected.cache_type, `${vram}GB cache_type`);
      assert.equal(plan.fits, expected.fits, `${vram}GB fits`);
      assert.equal(snapAutoContext(plan.ctxPerSlot), plan.ctxPerSlot);
      assert.equal(plan.ctx <= TRAIN_CTX, true);
      assert.equal(plan.ctxPerSlot <= TRAIN_CTX, true);
    }
  });

  it('is monotonic: more VRAM never yields less context', () => {
    let prev = 0;
    for (const vram of VRAM_GBS) {
      const plan = planCuda(DENSE_8B, WEIGHTS_8B_Q4_KM, vram);
      assert.ok(plan.ctx >= prev, `${vram}GB ctx ${plan.ctx} < previous ${prev}`);
      prev = plan.ctx;
    }
  });

  it('uses a non-power-of-two ladder rung at 8 GB, which power2 snap would have killed', () => {
    // 8 GB fits 24576 at q8_0. maxContextForBudget's default power2 snap would have
    // reported 16384 and the 24576 rung would be dead.
    assert.equal(planCuda(DENSE_8B, WEIGHTS_8B_Q4_KM, 8).ctxPerSlot, 24576);
  });

  it('quantizes KV only up to the 128k goal, so a smaller card never out-plans a bigger one', () => {
    const small = planCuda(DENSE_8B, WEIGHTS_8B_Q4_KM, 12);
    assert.equal(small.cache_type, 'q8_0');
    assert.ok(small.ctxPerSlot <= AUTO_CONTEXT_GOAL_TOKENS);
    assert.ok(small.ctxPerSlot <= planCuda(DENSE_8B, WEIGHTS_8B_Q4_KM, 24).ctxPerSlot);
  });

  it('keeps f16 when q8_0 would not plan 25% more context', () => {
    const withFree = (freeVramGb) =>
      planLlamaLaunch({
        geometry: DENSE_8B,
        weightsBytes: WEIGHTS_8B_Q4_KM,
        trainCtx: TRAIN_CTX,
        hardware: { ...cudaHw(24), freeVramGb },
        variant: 'cuda-12.4',
      });
    // 20 GB free: f16 plans 110,592; q8_0 could reach the 131,072 goal, only 18.5% more.
    const near = withFree(20);
    assert.equal(near.cache_type, 'f16');
    assert.equal(near.ctxPerSlot, 110592);
    // 18 GB free: f16 falls far enough short that q8_0 takes over and reaches the goal.
    const short = withFree(18);
    assert.equal(short.cache_type, 'q8_0');
    assert.equal(short.ctxPerSlot, AUTO_CONTEXT_GOAL_TOKENS);
    assert.ok(Q8_MIN_CONTEXT_GAIN > 1);
  });

  it('defaults to f16 KV when the card has room for the goal', () => {
    assert.equal(planCuda(DENSE_8B, WEIGHTS_8B_Q4_KM, 24).cache_type, 'f16');
    assert.equal(planCuda(DENSE_8B, WEIGHTS_8B_Q4_KM, 96).cache_type, 'f16');
  });

  it('does not fit 6 GB even after KV degradation — estimate may exceed budget when fits is false', () => {
    const plan = planCuda(DENSE_8B, WEIGHTS_8B_Q4_KM, 6);
    assert.equal(plan.fits, false);
    assert.equal(plan.cache_type, 'q4_0');
    const est = estimatePlan(DENSE_8B, WEIGHTS_8B_Q4_KM, plan, 'cuda-12.4');
    const budget = launchBudgetBytes(cudaHw(6), 'cuda-12.4');
    assert.ok(est.totalBytes > budget);
    assert.match(plan.reason, /exceed/);
  });
});

// ── planLlamaLaunch 30B-A3B MoE ──────────────────────────────────────────────

describe('planLlamaLaunch 30B-A3B MoE × VRAM', () => {
  it('resolved the shipped Qwen3-MoE 30B geometry (family source, expert bank present)', () => {
    assert.equal(MOE_30B_A3B.source, 'family');
    assert.equal(MOE_30B_A3B.nLayers, 48);
    assert.equal(MOE_30B_A3B.nExperts, 128);
  });

  // 17.1 GiB Q4_K_M weights cannot land on 6/8/12 GB cards. Family geometry carries no
  // expert byte count, so there is no spill plan here — that path needs a GGUF header.
  const EXPECTED = {
    6: { ctxPerSlot: 4096, cache_type: 'q4_0', fits: false },
    8: { ctxPerSlot: 4096, cache_type: 'q4_0', fits: false },
    12: { ctxPerSlot: 4096, cache_type: 'q4_0', fits: false },
    24: { ctxPerSlot: 65536, cache_type: 'q8_0', fits: true },
    96: { ctxPerSlot: 131072, cache_type: 'f16', fits: true },
  };

  it('matches the locked MoE ctx table', () => {
    let prev = 0;
    for (const vram of VRAM_GBS) {
      const plan = planCuda(MOE_30B_A3B, WEIGHTS_30B_Q4_KM, vram);
      const expected = EXPECTED[vram];
      assert.equal(plan.ctxPerSlot, expected.ctxPerSlot, `${vram}GB`);
      assert.equal(plan.cache_type, expected.cache_type, `${vram}GB cache`);
      assert.equal(plan.fits, expected.fits, `${vram}GB fits`);
      assert.equal(snapAutoContext(plan.ctxPerSlot), plan.ctxPerSlot);
      assert.ok(plan.ctx >= prev);
      assert.ok(plan.ctxPerSlot <= TRAIN_CTX);
      prev = plan.ctx;
    }
  });
});

// ── planLlamaLaunch Gemma-style ──────────────────────────────────────────────

describe('planLlamaLaunch Gemma-style SWA × VRAM', () => {
  // Same 8B Q4_K_M file size as the dense fixture so the extra context at 8 GB is SWA, not weights.
  const EXPECTED = {
    6: { ctxPerSlot: 4096, cache_type: 'q4_0', fits: false },
    8: { ctxPerSlot: 49152, cache_type: 'q8_0', fits: true },
    12: { ctxPerSlot: 131072, cache_type: 'q8_0', fits: true },
    24: { ctxPerSlot: 131072, cache_type: 'f16', fits: true },
    96: { ctxPerSlot: 131072, cache_type: 'f16', fits: true },
  };

  it('matches the locked SWA ctx table and never plans less context than dense 8B at the same VRAM', () => {
    let prev = 0;
    for (const vram of VRAM_GBS) {
      const plan = planCuda(GEMMA_SWA, WEIGHTS_8B_Q4_KM, vram);
      const dense = planCuda(DENSE_8B, WEIGHTS_8B_Q4_KM, vram);
      const expected = EXPECTED[vram];
      assert.equal(plan.ctxPerSlot, expected.ctxPerSlot, `${vram}GB`);
      assert.equal(plan.cache_type, expected.cache_type);
      assert.equal(plan.fits, expected.fits);
      assert.ok(plan.ctx >= dense.ctx, `SWA ${vram}GB ${plan.ctx} < dense ${dense.ctx}`);
      assert.ok(plan.ctx >= prev);
      prev = plan.ctx;
    }
  });
});

// ── planLlamaLaunch budget ───────────────────────────────────────────────────

describe('planLlamaLaunch budget invariant', () => {
  it('keeps estimateRunMemory(plan) inside the launch budget whenever fits is true', () => {
    const cases = [
      [DENSE_8B, WEIGHTS_8B_Q4_KM],
      [MOE_30B_A3B, WEIGHTS_30B_Q4_KM],
      [GEMMA_SWA, WEIGHTS_8B_Q4_KM],
    ];
    for (const [geometry, weights] of cases) {
      for (const vram of VRAM_GBS) {
        const plan = planCuda(geometry, weights, vram);
        if (!plan.fits) continue;
        const est = estimatePlan(geometry, weights, plan, 'cuda-12.4');
        const budget = launchBudgetBytes(cudaHw(vram), 'cuda-12.4');
        assert.ok(
          est.totalBytes <= budget,
          `est ${est.totalBytes} > budget ${budget} at ${vram}GB`,
        );
      }
    }
  });
});

// ── planLlamaLaunch ceilings ─────────────────────────────────────────────────

describe('planLlamaLaunch ceilings and parallel', () => {
  it('sizes one shared context pool for unified KV regardless of parallel slots', () => {
    const single = planCuda(DENSE_8B, WEIGHTS_8B_Q4_KM, 24);
    const shared = planCuda(DENSE_8B, WEIGHTS_8B_Q4_KM, 24, { parallel: 3, kvUnified: true });
    assert.equal(shared.ctx, single.ctx);
    assert.equal(shared.ctxPerSlot, shared.ctx);
    assert.equal(shared.estimateGb, single.estimateGb);
    assert.match(shared.reason, /shared across slots/);
    const separate = planCuda(DENSE_8B, WEIGHTS_8B_Q4_KM, 24, { parallel: 3, kvUnified: false });
    assert.equal(separate.ctx, separate.ctxPerSlot * 3);
    // Three fixed partitions split the same budget, so each slot gets less than the shared pool.
    assert.ok(separate.ctxPerSlot < shared.ctxPerSlot);
  });

  it('never plans above trainCtx=8192 even on a 96 GB card', () => {
    const plan = planLlamaLaunch({
      geometry: DENSE_8B,
      weightsBytes: WEIGHTS_8B_Q4_KM,
      trainCtx: 8192,
      hardware: cudaHw(96),
      variant: 'cuda-12.4',
    });
    assert.equal(plan.ctx, 8192);
    assert.equal(plan.ctxPerSlot, 8192);
    assert.equal(plan.fits, true);
    assert.equal(plan.clampedFrom, null);
  });

  it('treats missing trainCtx as an 8192 ceiling on the target formula', () => {
    const plan = planLlamaLaunch({
      geometry: DENSE_8B,
      weightsBytes: WEIGHTS_8B_Q4_KM,
      hardware: cudaHw(96),
      variant: 'cuda-12.4',
    });
    assert.equal(plan.ctx, 8192);
    assert.equal(plan.ctxPerSlot, 8192);
  });

  it('treats requested.ctx as an upper cap, not a raise', () => {
    const capped = planCuda(DENSE_8B, WEIGHTS_8B_Q4_KM, 96, { requested: { ctx: 8192 } });
    assert.equal(capped.ctxPerSlot, 8192);
    const underCap = planCuda(DENSE_8B, WEIGHTS_8B_Q4_KM, 96, { requested: { ctx: 65536 } });
    assert.equal(underCap.ctxPerSlot, 65536);
    const ignoredRaise = planCuda(DENSE_8B, WEIGHTS_8B_Q4_KM, 96, { requested: { ctx: 4_000_000 } });
    assert.equal(ignoredRaise.ctxPerSlot, TRAIN_CTX);
  });

  it('plans past 256k for a 1M-token model when the card holds it', () => {
    const plan = planLlamaLaunch({
      geometry: DENSE_8B,
      weightsBytes: WEIGHTS_8B_Q4_KM,
      trainCtx: 1_048_576,
      hardware: cudaHw(192),
      variant: 'cuda-12.4',
    });
    assert.ok(plan.ctxPerSlot > 262144, `planned ${plan.ctxPerSlot}`);
    assert.equal(CONTEXT_LADDER.includes(plan.ctxPerSlot), true);
  });

  it('emits ctx = ctxPerSlot * parallel so -c is the total cache, not one slot', () => {
    const plan = planCuda(DENSE_8B, WEIGHTS_8B_Q4_KM, 24, { parallel: 4 });
    assert.equal(plan.ctxPerSlot, 61440);
    assert.equal(plan.ctx, 245760);
    assert.equal(plan.ctx, plan.ctxPerSlot * 4);
    assert.ok(plan.ctxPerSlot <= TRAIN_CTX);
    const est = estimatePlan(DENSE_8B, WEIGHTS_8B_Q4_KM, plan, 'cuda-12.4');
    const budget = launchBudgetBytes(cudaHw(24), 'cuda-12.4');
    assert.equal(plan.fits, true);
    assert.ok(est.totalBytes <= budget);
  });
});

// ── planLlamaLaunch variant ──────────────────────────────────────────────────

describe('planLlamaLaunch variant policy', () => {
  it('leaves n_gpu_layers null on GPU auto so llama.cpp --fit can pick the split', () => {
    const plan = planCuda(DENSE_8B, WEIGHTS_8B_Q4_KM, 24);
    assert.equal(plan.n_gpu_layers, null);
    assert.notEqual(plan.n_gpu_layers, 999);
  });

  it('sets n_gpu_layers to 0 on CPU because there is no GPU split to fit', () => {
    const plan = planLlamaLaunch({
      geometry: DENSE_8B,
      weightsBytes: WEIGHTS_8B_Q4_KM,
      trainCtx: TRAIN_CTX,
      hardware: { gpuVramGb: 0, availableRamGb: 32, totalRamGb: 64, backend: 'cpu_x86' },
      variant: 'cpu',
    });
    assert.equal(plan.n_gpu_layers, 0);
    assert.equal(plan.flash_attn, 'auto');
    assert.equal(plan.fits, true);
    assert.equal(plan.ctxPerSlot, 32768);
    assert.equal(CONTEXT_LADDER.includes(plan.ctxPerSlot), true);
    const est = estimatePlan(DENSE_8B, WEIGHTS_8B_Q4_KM, plan, 'cpu');
    const budget = launchBudgetBytes(
      { gpuVramGb: 0, availableRamGb: 32, totalRamGb: 64 },
      'cpu',
    );
    assert.ok(est.totalBytes <= budget);
  });

  it('turns flash attention on for cuda/metal/rocm and leaves auto for vulkan/cpu', () => {
    const hw = cudaHw(24);
    assert.equal(planLlamaLaunch({ geometry: DENSE_8B, weightsBytes: WEIGHTS_8B_Q4_KM, trainCtx: TRAIN_CTX, hardware: hw, variant: 'cuda-12.4' }).flash_attn, 'on');
    assert.equal(planLlamaLaunch({ geometry: DENSE_8B, weightsBytes: WEIGHTS_8B_Q4_KM, trainCtx: TRAIN_CTX, hardware: hw, variant: 'cuda-13' }).flash_attn, 'on');
    assert.equal(planLlamaLaunch({ geometry: DENSE_8B, weightsBytes: WEIGHTS_8B_Q4_KM, trainCtx: TRAIN_CTX, hardware: hw, variant: 'metal' }).flash_attn, 'on');
    assert.equal(planLlamaLaunch({ geometry: DENSE_8B, weightsBytes: WEIGHTS_8B_Q4_KM, trainCtx: TRAIN_CTX, hardware: hw, variant: 'rocm' }).flash_attn, 'on');
    assert.equal(planLlamaLaunch({ geometry: DENSE_8B, weightsBytes: WEIGHTS_8B_Q4_KM, trainCtx: TRAIN_CTX, hardware: hw, variant: 'vulkan' }).flash_attn, 'auto');
    assert.equal(planLlamaLaunch({ geometry: DENSE_8B, weightsBytes: WEIGHTS_8B_Q4_KM, trainCtx: TRAIN_CTX, hardware: hw, variant: 'cpu' }).flash_attn, 'auto');
  });
});

// ── planLlamaLaunch KV ───────────────────────────────────────────────────────

describe('planLlamaLaunch KV degradation', () => {
  it('quantizes KV under pressure before giving up, and still fits when q4_0 saves enough', () => {
    // ~6.36 GiB of 8B weights on 8 GB: neither f16 nor q8_0 KV fits at 4096; q4_0 does.
    const weights = WEIGHTS_8B_Q6_K + 0.2 * GIB;
    const plan = planCuda(DENSE_8B, weights, 8);
    assert.equal(plan.fits, true);
    assert.equal(plan.cache_type, 'q4_0');
    assert.equal(plan.ctxPerSlot, 4096);
    assert.deepEqual(plan.clampedFrom, { ctx: TRAIN_CTX, cache_type: 'f16' });
    const est = estimatePlan(DENSE_8B, weights, plan, 'cuda-12.4');
    assert.ok(est.totalBytes <= launchBudgetBytes(cudaHw(8), 'cuda-12.4'));
  });
});

// ── planLlamaLaunch Qwen4-style: n-gram table, MoE spill, MTP ───────────────

/**
 * Header facts of Qwen4-35B-A3B UD-IQ4_XS (both shards summed): an 11 GB per-layer n-gram
 * embedding table llama.cpp keeps on the CPU, 18 GB of experts, one MTP layer.
 */
const QWEN4_35B_A3B = {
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

function planQwen4(gpuVramGb, extra = {}) {
  return planLlamaLaunch({
    geometry: QWEN4_35B_A3B,
    weightsBytes: QWEN4_WEIGHTS,
    trainCtx: 1_048_576,
    hardware: { gpuVramGb, availableRamGb: 47, totalRamGb: 64, backend: 'cuda' },
    variant: 'cuda-13',
    ...extra,
  });
}

describe('planLlamaLaunch Qwen4-style weights', () => {
  it('keeps the host-resident n-gram table off the card, so 24 GB holds every weight', () => {
    const plan = planQwen4(24);
    assert.equal(plan.fits, true);
    assert.equal(plan.expertsOnHostGb, 0);
    assert.equal(plan.cache_type, 'q8_0');
    assert.ok(plan.ctxPerSlot >= 65536, `planned ${plan.ctxPerSlot}`);
    assert.ok(plan.vramGb <= launchBudgetBytes(cudaHw(24), 'cuda-13') / GIB);
  });

  it('recommends MTP for any weights with heads on the GPU, MoE included', () => {
    // Measured on a 4090: Qwen4-35B-A3B decodes 132 -> 167 tok/s with MTP (b12973).
    assert.equal(planQwen4(24).mtp, true);
    assert.equal(planQwen4(48).mtp, true);
    assert.equal(planQwen4(24, { geometry: { ...QWEN4_35B_A3B, nextnPredictLayers: 0 } }).mtp, false);
    assert.equal(planCuda({ ...DENSE_8B, nextnPredictLayers: 1 }, WEIGHTS_8B_Q4_KM, 24).mtp, true);
    assert.equal(planCuda(DENSE_8B, WEIGHTS_8B_Q4_KM, 24).mtp, false);
  });

  it('spills MoE experts to system RAM instead of collapsing to 4k when the weights do not fit', () => {
    const plan = planQwen4(16);
    assert.equal(plan.fits, true);
    assert.ok(plan.expertsOnHostGb > 0);
    assert.ok(plan.ctxPerSlot >= PREFERRED_CONTEXT_TOKENS, `planned ${plan.ctxPerSlot}`);
    assert.ok(plan.ctxPerSlot <= MOE_SPILL_CONTEXT_TOKENS);
    // Measured with eight layers of experts in RAM: MTP still lifts decode 95 -> 111 tok/s.
    assert.equal(plan.mtp, true);
    assert.match(plan.reason, /MoE experts in system RAM/);
    // Experts in RAM are uploaded per micro-batch: 512 leaves prompt reading PCIe-bound.
    assert.equal(plan.ubatch, SPILL_UBATCH);
  });

  it('uses a larger micro-batch for a MoE on the GPU only when it costs no context', () => {
    assert.equal(planQwen4(48).ubatch, MOE_GPU_UBATCH);
    // On 24 GB the batch would cost a context rung, so the default stays.
    const tight = planQwen4(24);
    assert.equal(tight.ubatch, null);
    assert.ok(tight.ctxPerSlot >= 65536, `planned ${tight.ctxPerSlot}`);
    assert.equal(planCuda(DENSE_8B, WEIGHTS_8B_Q4_KM, 24).ubatch, null);
  });

  it('budgets against free VRAM when it was measured, leaving the --fit margin', () => {
    const card = launchBudgetBytes(cudaHw(24), 'cuda-13');
    const busy = launchBudgetBytes({ ...cudaHw(24), freeVramGb: 20 }, 'cuda-13');
    assert.equal(busy, 20 * GIB - FREE_VRAM_MARGIN_MIB * 1024 * 1024);
    assert.ok(busy < card);
    assert.equal(launchBudgetBytes({ ...cudaHw(24), freeVramGb: 24 }, 'cuda-13'), card, 'never above the card reserve');
    // A desktop holding 1.5 GB still leaves Qwen4 on the card, with less context if need be.
    const plan = planQwen4(24, { hardware: { gpuVramGb: 24, freeVramGb: 22.5, availableRamGb: 47, totalRamGb: 64, backend: 'cuda' } });
    assert.equal(plan.expertsOnHostGb, 0);
    assert.ok(plan.vramGb * GIB <= 21.5 * GIB);
  });

  it('budgets the MTP block and its draft context only when the plan runs MTP', () => {
    const block = { ...QWEN4_35B_A3B, mtpLayerBytes: 593886208 };
    const measured = { gpuVramGb: 24, freeVramGb: 22.5, availableRamGb: 47, totalRamGb: 64, backend: 'cuda' };
    const withMtp = planQwen4(24, { geometry: block, hardware: measured });
    const without = planQwen4(24, { geometry: { ...block, nextnPredictLayers: 0 }, hardware: measured });
    assert.equal(withMtp.mtp, true);
    assert.equal(without.mtp, false);
    assert.ok(
      withMtp.vramGb > without.vramGb || withMtp.ctxPerSlot < without.ctxPerSlot,
      `with MTP ${withMtp.vramGb} GB @ ${withMtp.ctxPerSlot}, without ${without.vramGb} GB @ ${without.ctxPerSlot}`,
    );
    assert.equal(withMtp.expertsOnHostGb, 0, 'MTP never pushes experts off a card that holds them');
  });

  it('does not spill experts into RAM the machine does not have', () => {
    const plan = planQwen4(16, {
      hardware: { gpuVramGb: 16, availableRamGb: 8, totalRamGb: 16, backend: 'cuda' },
    });
    assert.equal(plan.expertsOnHostGb, 0);
  });
});
