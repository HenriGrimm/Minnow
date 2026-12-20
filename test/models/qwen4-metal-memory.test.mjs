import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildLlamaServerLaunch } from '../../server/models/llama-args.js';
import { estimatePlanMemoryBytes } from '../../server/models/admit-serve.js';
import { geometryFromGgufMetadata } from '../../src/models/model-geometry.mjs';
import { GIB } from '../../src/models/memory-model.mjs';

// Qwen4-35B-A3B UD-Q4_K_XL. Header facts across both shards, no model files needed.
const ggufMeta = {
  arch: 'qwen4exp', nLayers: 41, nKvHeads: 2, headDim: 256, nEmbd: 2048, nVocab: 248320,
  nExperts: 256, nFullAttentionLayers: 11, trainCtx: 1048576, nextnPredictLayers: 1,
  layerBytes: 24000368128, fixedBytes: 707731456, hostResidentBytes: 11520258048,
  expertBytes: 21944598528, indexerKeyLength: 128, lastBlockBytes: 593886208,
  tokenEmbdBytes: 286064640, outputBytes: 421666816,
};
const hardware = { gpuVramGb: 102.4, totalRamGb: 128, availableRamGb: 86.8, backend: 'metal' };
const weightsBytes = 36239364384;
const launch = (settings = {}, overrides = {}) => buildLlamaServerLaunch({
  modelPath: '/fixture/qwen4.gguf', port: 8085, variant: 'metal',
  hardware, ggufMeta, weightsBytes, settings, ...overrides,
});

test('Metal Auto limits the shared pool and micro-batch while keeping longer pins available', () => {
  const { plan, args, settings } = launch();
  assert.equal(plan.ctx, 262144);
  assert.equal(plan.ctxPerSlot, 262144);
  assert.equal(plan.maxCtxPerSlot, 1048576);
  assert.equal(plan.cache_type, 'f16');
  assert.equal(plan.spec_type, 'draft-mtp');
  assert.equal(plan.ubatch, 512);
  assert.ok(plan.vramGb > 30 && plan.vramGb < 36, String(plan.vramGb));
  for (const [flag, value] of [['-ub', '512'], ['--parallel', '4'], ['--spec-draft-n-max', '2'], ['-c', '262144']]) {
    assert.equal(args[args.indexOf(flag) + 1], value);
  }
  assert.ok(args.includes('--kv-unified'));
  assert.equal(settings.ubatch_size, undefined);
  assert.equal(launch({ parallel: 1 }).plan.parallel, 1);
  assert.equal(launch({ kv_unified: false }).plan.kvUnified, false);
  assert.equal(launch({}, { variant: 'cuda-13' }).plan.ubatch, 2048);
});

test('target and MTP allocations follow the measured Metal traces across slot layouts', () => {
  // Measured GPU allocations in GiB. Includes both graphs and both indexer caches.
  for (const [ctx, parallel, unified, ubatch_size, measured] of [
    [1048576, 4, true, 2048, 80.1],
    [589824, 4, true, 2048, 55.4],
    [1048576, 4, false, 2048, 58.3],
    [1048576, 1, false, 2048, 65.1],
    [278528, 2, true, 512, 32.95],
  ]) {
    const { plan } = launch({ ctx_pin: ctx, parallel, kv_unified: unified, ubatch_size });
    assert.equal(plan.ctx, ctx);
    assert.equal(plan.ctxPerSlot, unified ? ctx : ctx / parallel);
    assert.equal(plan.breakdown.kvVram, 28160 * ctx);
    assert.ok(Math.abs(plan.vramGb - measured) < 1, JSON.stringify({ ctx, parallel, unified, measured, got: plan.vramGb }));
    const saved = {
      ...plan, variant: 'metal', weightsBytes, geometry: geometryFromGgufMetadata(ggufMeta),
    };
    const resident = estimatePlanMemoryBytes(saved);
    assert.ok(Math.abs(resident / GIB - plan.vramGb) < 0.1, 'admission matches the preview');
    assert.equal(estimatePlanMemoryBytes({ ...saved, specContextBytes: GIB }), resident,
      'the runtime report does not charge an included MTP context twice');
    const legacy = estimatePlanMemoryBytes({ ...saved, kvUnified: undefined, vramGb: 0 });
    assert.ok(Math.abs(legacy / GIB - plan.vramGb) < 0.1, 'old plans infer pool layout from the per-slot context');
  }
});

test('manual mode, smaller batches, disabled MTP and engine overrides change the estimate', () => {
  const opts = { ctx_pin: 1048576, parallel: 4, kv_unified: true, ubatch_size: 2048 };
  const base = launch(opts).plan;
  const manual = launch({ ...opts, fit_mode: 'manual', ctx: 1048576, cache_type: 'f16' }).plan;
  assert.equal(manual.vramGb, base.vramGb);
  const off = launch({ ...opts, spec_type: 'none' }).plan;
  assert.equal(off.mtp, false);
  assert.equal(off.breakdown.kvVram, 25 * GIB);
  assert.ok(base.vramGb - off.vramGb > 15);
  assert.equal(launch(opts, { defaultMtp: false }).plan.vramGb, off.vramGb);
  assert.equal(launch({ ...opts, extra_args: ['--spec-type', 'none'] }).plan.vramGb, off.vramGb);
  const small = launch({ ...opts, ubatch_size: 512 }).plan;
  assert.ok(base.vramGb - small.vramGb > 14);
  assert.equal(launch({ ...opts, extra_args: ['-ub', '512'] }).plan.vramGb, small.vramGb);
  const raw = launch({ ...opts, extra_args: ['--ctx-size', '278528', '-np', '2', '-ub', '512'] });
  assert.equal(raw.plan.ctx, 278528);
  assert.equal(raw.plan.parallel, 2);
  assert.ok(Math.abs(raw.plan.vramGb - 32.95) < 1);
  assert.equal(raw.args.filter(a => a === '-ub').length, 1);
  assert.equal(raw.args.includes('--parallel'), false);
  assert.equal(raw.args.includes('-c'), false);
  const tight = launch(opts, { hardware: { ...hardware, gpuVramGb: 64 } }).plan;
  assert.ok(tight.maxCtxPerSlot < opts.ctx_pin);
  assert.ok(tight.overflowGb > 0);
});
