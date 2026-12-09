import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  computeBufferBytes,
  mtpDraftContextBytes,
  estimateRunMemory,
  fullAttentionLayers,
  GIB,
  kvCacheBytes,
  maxContextForBudget,
  weightsBytesFor,
} from '../../src/models/memory-model.mjs';
import { geometryFromGgufMetadata, resolveGeometry } from '../../src/models/model-geometry.mjs';

const geom = (over = {}) => ({
  nLayers: 32,
  nKvHeads: 8,
  headDim: 128,
  nEmbd: 4096,
  nVocab: 128256,
  nExperts: 0,
  swaWindow: 0,
  swaPeriod: 1,
  source: 'gguf',
  ...over,
});

describe('kv cache sizing', () => {
  it('is 2 * layers * kv heads * head dim * bytes per token', () => {
    // Llama-3.1-8B at f16: 128 KiB/token, so 8192 tokens is exactly 1 GiB.
    assert.equal(kvCacheBytes(geom(), 8192, 'f16'), GIB);
  });

  it('does not change when parameter count does', () => {
    // Qwen3-0.6B and Qwen3-8B share a KV geometry apart from block count. The old formula
    // scaled with parameters and so was ~11x apart on these two.
    const small = resolveGeometry({ architecture: 'qwen3', paramsB: 0.75 });
    const large = resolveGeometry({ architecture: 'qwen3', paramsB: 8.19 });
    // The only difference is 36 blocks against 28 — an 11x parameter gap moves nothing else.
    const ratio = kvCacheBytes(large, 8192) / kvCacheBytes(small, 8192);
    assert.equal(ratio, 36 / 28);
  });

  it('charges quantized cache types by their ggml block layout', () => {
    const f16 = kvCacheBytes(geom(), 8192, 'f16');
    // q8_0 stores 32 elements in 34 bytes.
    assert.equal(kvCacheBytes(geom(), 8192, 'q8_0'), (f16 / 2) * (34 / 32));
    assert.equal(kvCacheBytes(geom(), 8192, 'q4_0'), (f16 / 2) * (18 / 32));
  });

  it('falls back to f16 for an unknown cache type', () => {
    assert.equal(kvCacheBytes(geom(), 8192, 'nonsense'), kvCacheBytes(geom(), 8192, 'f16'));
  });

  it('caps sliding-window layers at their window plus a micro-batch', () => {
    const swa = geom({ nLayers: 48, headDim: 256, swaWindow: 1024, swaPeriod: 6 });
    assert.equal(fullAttentionLayers(swa), 8);

    const bytes = kvCacheBytes(swa, 32768, 'f16', { ubatch: 512 });
    const perLayerToken = 2 * 8 * 256 * 2;
    assert.equal(bytes, perLayerToken * (8 * 32768 + 40 * 1536));
  });

  it('lets an exact per-layer count override the period', () => {
    const exact = geom({ nLayers: 30, swaWindow: 1024, swaPeriod: 6, nFullAttentionLayers: 5 });
    assert.equal(fullAttentionLayers(exact), 5);
  });

  it('uses the narrower head size on windowed layers when the model has one', () => {
    const wide = geom({ nLayers: 6, headDim: 512, swaWindow: 1024, nFullAttentionLayers: 2 });
    const narrow = { ...wide, swaHeadDim: 256 };
    assert.ok(kvCacheBytes(narrow, 32768) < kvCacheBytes(wide, 32768));
  });

  it('sizes K and V separately when they carry different quantizations', () => {
    const f16 = kvCacheBytes(geom(), 8192, 'f16');
    const q8 = kvCacheBytes(geom(), 8192, 'q8_0');
    // A mixed pair is the mean of the two symmetric caches, not either one doubled.
    const mixed = kvCacheBytes(geom(), 8192, { k: 'f16', v: 'q8_0' });
    assert.equal(mixed, (f16 + q8) / 2);
    // A pair naming the same type on both sides matches the string form exactly.
    assert.equal(kvCacheBytes(geom(), 8192, { k: 'q8_0', v: 'q8_0' }), q8);
  });

  it('drops the sliding-window saving under --swa-full', () => {
    const swa = geom({ nLayers: 48, headDim: 256, swaWindow: 1024, swaPeriod: 6 });
    const windowed = kvCacheBytes(swa, 32768, 'f16', { ubatch: 512 });
    const full = kvCacheBytes(swa, 32768, 'f16', { ubatch: 512, swaFull: true });
    assert.ok(full > windowed);
    // Every layer now carries the whole context, so it matches a non-windowed model.
    const dense = geom({ nLayers: 48, headDim: 256, swaWindow: 0, swaPeriod: 1 });
    assert.equal(full, kvCacheBytes(dense, 32768, 'f16', { ubatch: 512 }));
  });

  it('charges only the full-attention layers on a linear-attention hybrid', () => {
    // Qwen3.5-9B: 8 of 32 layers grow a cache; the rest hold a constant-size state.
    const hybrid = geom({ nLayers: 32, nKvHeads: 4, headDim: 256, swaWindow: 0, swaPeriod: 4 });
    const dense = geom({ nLayers: 32, nKvHeads: 4, headDim: 256, swaWindow: 0, swaPeriod: 1 });
    const ratio = kvCacheBytes(dense, 125000) / kvCacheBytes(hybrid, 125000);
    assert.ok(ratio > 3.5 && ratio < 4.1, `ratio ${ratio}`);
  });
});

describe('compute buffer', () => {
  it('is dominated by the logits tensor, so vocabulary drives it', () => {
    const bigVocab = computeBufferBytes(geom({ nEmbd: 896, nVocab: 152064 }));
    const smallVocab = computeBufferBytes(geom({ nEmbd: 4096, nVocab: 32000 }));
    assert.ok(bigVocab > smallVocab);
  });

  it('matches what llama.cpp reserves, not one logits row per batch token', () => {
    // llama.cpp b12973 CUDA: Qwen4-35B-A3B reserved 177 / 685 / 1368 MiB at -ub 512 / 2048 /
    // 4096; Gemma-4-26B-A4B 209 / 840 MiB at 512 / 2048.
    const MiB = 1024 * 1024;
    const qwen4 = geom({ nEmbd: 2048, nVocab: 248320 });
    const gemma = geom({ nEmbd: 2816, nVocab: 262144 });
    for (const [g, ubatch, measured] of [[qwen4, 512, 177], [qwen4, 2048, 685], [qwen4, 4096, 1368], [gemma, 512, 209], [gemma, 2048, 840]]) {
      const est = computeBufferBytes(g, { ubatch }) / MiB;
      assert.ok(est >= measured * 0.95 && est <= measured * 1.4, `ub ${ubatch}: ${est.toFixed(0)} vs ${measured} MiB`);
    }
  });
});

describe('input embedding', () => {
  const sizes = { layerBytes: 6 * GIB, fixedBytes: 1 * GIB };
  const run = (extra) => estimateRunMemory({
    geometry: geom({ ...sizes, ...extra }), weightsBytes: 7 * GIB, ctx: 4096, backend: 'cuda',
  });

  it('stays on the CPU when the model has its own output layer', () => {
    const tied = run({});
    const untied = run({ inputEmbdBytes: 0.4 * GIB });
    assert.ok(Math.abs(tied.vramBytes - untied.vramBytes - 0.4 * GIB) < 1024);
    assert.equal(untied.breakdown.weightsHostOnly, 0.4 * GIB);
    assert.ok(Math.abs(tied.fitBytes - untied.fitBytes - 0.4 * GIB) < 1024);
  });

  it('is read from the header only when output.weight is separate', () => {
    assert.equal(geometryFromGgufMetadata({ nLayers: 2, nKvHeads: 1, headDim: 64, tokenEmbdBytes: 10, outputBytes: 12 }).inputEmbdBytes, 10);
    assert.equal(geometryFromGgufMetadata({ nLayers: 2, nKvHeads: 1, headDim: 64, tokenEmbdBytes: 10, outputBytes: 0 }).inputEmbdBytes, undefined);
  });
});

describe('MTP block', () => {
  it('is skipped only when MTP is off', () => {
    const geometry = geom({ layerBytes: 6 * GIB, fixedBytes: 1 * GIB, mtpLayerBytes: 0.5 * GIB });
    const est = (mtp) => estimateRunMemory({ geometry, weightsBytes: 7 * GIB, ctx: 4096, backend: 'cuda', mtp });
    assert.ok(Math.abs(est(undefined).vramBytes - est(false).vramBytes - 0.5 * GIB) < 1024);
    assert.equal(est(true).vramBytes, est(undefined).vramBytes);
    assert.ok(Math.abs(est(undefined).totalBytes - est(false).totalBytes - 0.5 * GIB) < 1024, 'not moved to RAM either');
  });
});

describe('run memory', () => {
  it('keeps everything on the GPU at full offload', () => {
    const est = estimateRunMemory({
      geometry: geom(),
      weightsBytes: 4.58 * GIB,
      ctx: 8192,
      backend: 'cuda',
    });
    assert.equal(est.breakdown.weightsRam, 0);
    assert.equal(est.breakdown.kvRam, 0);
    assert.ok(est.vramGb > 5.5 && est.vramGb < 7);
  });

  it('splits the KV cache with the layers on partial offload', () => {
    const est = estimateRunMemory({
      geometry: geom(),
      weightsBytes: 8 * GIB,
      ctx: 8192,
      nGpuLayers: 16,
      backend: 'cuda',
    });
    assert.equal(est.gpuLayers, 16);
    assert.equal(est.breakdown.kvVram, est.breakdown.kvRam);
    assert.equal(est.breakdown.weightsVram, 4 * GIB);
  });

  it('uses exact per-role tensor bytes to split weights when the header supplied them', () => {
    // A quarter of the file is embeddings and output, which stay on the CPU until -ngl
    // exceeds the block count.
    const withTensorBytes = geom({ layerBytes: 3, fixedBytes: 1 });
    const est = estimateRunMemory({
      geometry: withTensorBytes,
      weightsBytes: 8 * GIB,
      ctx: 0,
      nGpuLayers: 32,
      backend: 'cuda',
    });
    assert.equal(est.breakdown.weightsVram, 6 * GIB);
    assert.equal(est.breakdown.weightsRam, 2 * GIB);
  });

  it('never charges the host-resident n-gram table to VRAM', () => {
    // Qwen4-style: half the file is a per-layer embedding table llama.cpp keeps on the CPU.
    const geometry = geom({ layerBytes: 3, fixedBytes: 1, hostResidentBytes: 4 });
    const est = estimateRunMemory({ geometry, weightsBytes: 8 * GIB, ctx: 0, backend: 'cuda' });
    assert.equal(est.breakdown.weightsVram, 4 * GIB);
    assert.equal(est.breakdown.weightsHostOnly, 4 * GIB);
    assert.equal(est.fitBytes, est.totalBytes - 4 * GIB);
    const cpu = estimateRunMemory({ geometry, weightsBytes: 8 * GIB, ctx: 0, nGpuLayers: 0 });
    assert.equal(cpu.fitBytes, cpu.totalBytes);
  });

  it('counts unset -ngl as llama.cpp does: output and embeddings on the GPU too', () => {
    const geometry = geom({ layerBytes: 3, fixedBytes: 1 });
    const est = estimateRunMemory({ geometry, weightsBytes: 8 * GIB, ctx: 0, backend: 'cuda' });
    assert.equal(est.breakdown.weightsVram, 8 * GIB);
    assert.equal(est.breakdown.weightsRam, 0);
  });

  it('moves spilled MoE experts off the card, never more than the experts on it', () => {
    const geometry = geom({ layerBytes: 6 * GIB, fixedBytes: 2 * GIB, expertBytes: 4 * GIB });
    const est = estimateRunMemory({
      geometry, weightsBytes: 8 * GIB, ctx: 0, backend: 'cuda', expertsOnHostBytes: 3 * GIB,
    });
    assert.equal(est.breakdown.weightsVram, 5 * GIB);
    assert.equal(est.breakdown.weightsHostOnly, 3 * GIB);
    const capped = estimateRunMemory({
      geometry, weightsBytes: 8 * GIB, ctx: 0, backend: 'cuda', expertsOnHostBytes: 40 * GIB,
    });
    assert.equal(capped.breakdown.weightsVram, 4 * GIB);
  });

  it('adds the sparse-attention indexer cache at f32 whatever the KV type', () => {
    // llama-server: "indexer KV cache" 1280 MiB at 262144 tokens over 10 full-attention layers.
    const base = geom({ nLayers: 10, nKvHeads: 2, headDim: 256 });
    const withIndexer = { ...base, indexerKeyLength: 128 };
    for (const cacheType of ['f16', 'q4_0']) {
      const extra = kvCacheBytes(withIndexer, 262144, cacheType) - kvCacheBytes(base, 262144, cacheType);
      assert.equal(extra, 1280 * 1024 * 1024, cacheType);
    }
  });

  it('runs on the CPU at ngl 0', () => {
    const est = estimateRunMemory({ geometry: geom(), weightsBytes: 4 * GIB, ctx: 8192, nGpuLayers: 0 });
    assert.equal(est.vramGb, 0);
    assert.ok(est.ramGb > 4);
  });
});

describe('maxContextForBudget', () => {
  it('solves for context instead of halving until it fits', () => {
    // 128 KiB/token, so 3 GiB of budget holds 24576 tokens — rounded down to 16384.
    assert.equal(maxContextForBudget(geom(), 3 * GIB), 16384);
    assert.equal(maxContextForBudget(geom(), 4 * GIB), 32768);
  });

  it('keeps power-of-two snap by default so Discover display strings stay stable', () => {
    assert.equal(maxContextForBudget(geom(), 3 * GIB, 'f16', { snap: 'power2' }), 16384);
  });

  it('returns the raw token count when snap is none, so non-pot ladder rungs stay reachable', () => {
    // Same 3 GiB / 128 KiB = 24576, which is a CONTEXT_LADDER rung but not a power of two.
    assert.equal(maxContextForBudget(geom(), 3 * GIB, 'f16', { snap: 'none' }), 24576);
  });

  it('reports nothing when even the minimum context does not fit', () => {
    assert.equal(maxContextForBudget(geom(), 0.05 * GIB), 0);
    assert.equal(maxContextForBudget(geom(), -1), 0);
  });
});

describe('weightsBytesFor', () => {
  it('matches published GGUF file sizes within a few percent', () => {
    const cases = [
      [8.03, 'Q4_K_M', 4.58],
      [7.25, 'Q4_K_M', 4.07],
      [70.6, 'Q4_K_M', 39.6],
      [8.03, 'Q8_0', 7.95],
      [8.03, 'Q6_K', 6.15],
    ];
    for (const [paramsB, quant, realGib] of cases) {
      const estimate = weightsBytesFor(paramsB, quant) / GIB;
      const error = Math.abs(estimate - realGib) / realGib;
      assert.ok(error < 0.05, `${paramsB}B ${quant}: ${estimate.toFixed(2)} vs ${realGib}`);
    }
  });
});

describe('mtpDraftContextBytes', () => {
  // Qwen4-35B-A3B's draft context at 37888 tokens, from llama-server's own log (b13069):
  // 74 + 18.5 MiB of KV (f16 plus indexer keys) and a 117.8 MiB compute buffer.
  const qwen4 = {
    nFullAttentionLayers: 11, nLayers: 41, nKvHeads: 2, headDim: 256, nEmbd: 2048, nVocab: 248320,
    nExperts: 256, swaWindow: 0, swaPeriod: 4, source: 'gguf', indexerKeyLength: 128,
    nextnPredictLayers: 1,
  };
  const MiB = 1024 * 1024;

  it('matches the measured draft KV and compute buffer within 10%', () => {
    const measured = (74 + 18.5 + 117.84) * MiB;
    const est = mtpDraftContextBytes(qwen4, 37888);
    assert.ok(Math.abs(est - measured) / measured < 0.1, `estimated ${(est / MiB).toFixed(1)} MiB`);
  });

  it('is zero without MTP heads, and estimateRunMemory counts it only when MTP runs', () => {
    assert.equal(mtpDraftContextBytes({ ...qwen4, nextnPredictLayers: 0 }, 37888), 0);
    const base = { geometry: { ...qwen4, layerBytes: 18 * 1024 ** 3, fixedBytes: 1024 ** 3 }, weightsBytes: 19 * 1024 ** 3, ctx: 65536 };
    const on = estimateRunMemory({ ...base, mtp: true });
    const unset = estimateRunMemory(base);
    assert.ok(Math.abs(on.vramBytes - unset.vramBytes - mtpDraftContextBytes(qwen4, 65536)) < 1);
  });

  it('shrinks the draft KV with --spec-draft-type-k/v q8_0, and the estimate follows it', () => {
    const f16 = mtpDraftContextBytes(qwen4, 114688);
    const q8 = mtpDraftContextBytes(qwen4, 114688, 'q8_0');
    // Indexer keys stay f32, so q8_0 saves the K/V share only: ~105 MiB at 112k.
    assert.ok(f16 - q8 > 90 * MiB && f16 - q8 < 130 * MiB, `saved ${((f16 - q8) / MiB).toFixed(0)} MiB`);
    const base = { geometry: { ...qwen4, layerBytes: 18 * 1024 ** 3, fixedBytes: 1024 ** 3 }, weightsBytes: 19 * 1024 ** 3, ctx: 114688, mtp: true };
    const draftF16 = estimateRunMemory(base);
    const draftQ8 = estimateRunMemory({ ...base, draftCacheType: 'q8_0' });
    assert.ok(Math.abs(draftF16.vramBytes - draftQ8.vramBytes - (f16 - q8)) < 1);
  });
});
