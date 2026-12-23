import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  buildSplashArgs, estimateSplashMemory, normalizeSplashSettings, resolveSplashSettings, SPLASH_PRESETS, splashControls, splashSamplingDefaults,
} from '../../src/models/splash-settings.mjs';
import { portableSettings, splashModelLabel } from '../../server/models/splash/serve.js';

const GIB = 1024 ** 3;
const GLIMMER = 'Muse-Glimmer-1.5-30B';
const glimmerFacts = { unusable: ['--ple-memory', '--expert-memory', '--state-format', '--cached-states'], kv_formats: ['int8', 'bf16', 'q4_gs32_zpf16'], activations: 'bf16', context_tokens: 1048576, max_context_tokens: 1048576, vision: true };
const qwenFacts = { unusable: ['--disable-ane'], kv_formats: ['int8', 'bf16'], activations: 'auto', context_tokens: 262144, max_context_tokens: 262144, experts: true, ple_table: true, recurrent_state: true };
const args = (settings, family, facts, extra = {}) => buildSplashArgs({
  settings: resolveSplashSettings({ settings, family, facts }), facts, port: 5000, modelPath: '/m', assistantDir: '/a', label: 'model', languageOnly: true, sampling: splashSamplingDefaults(family), ...extra,
});
const value = (list, flag) => list[list.indexOf(flag) + 1];

describe('launch arguments', () => {
  test('Balanced Glimmer matches the benchmarked profile', () => {
    const list = args({ context: 32768 }, GLIMMER, glimmerFacts);
    assert.equal(value(list, '--default-reasoning-effort'), 'xhigh');
    assert.deepEqual(list.filter((_, i) => list[i - 1] === '--sampling-default'), ['min_p=0.05', 'temperature=1', 'top_k=64', 'top_p=0.95']);
    for (const flag of ['--offline', '--no-webui', '--language-only', '--disable-ane']) assert.ok(list.includes(flag), flag);
    assert.deepEqual(
      ['--host', '--max-context', '--weights', '--kv-format', '--max-concurrent-requests', '--verify-rows', '--max-cache-disk', '--sampling-default'].map((flag) => value(list, flag)),
      ['127.0.0.1', '32768', 'original', 'bf16', '1', 'all', '0', 'min_p=0.05'],
    );
  });

  test('Glimmer settings stay with Glimmer', () => {
    const list = args({}, 'Qwen4-35B-A3B', qwenFacts);
    assert.equal(value(list, '--kv-format'), 'int8');
    assert.equal(value(list, '--verify-rows'), 'auto');
    assert.equal(value(list, '--max-cache-disk'), 'auto');
    assert.ok(!list.includes('--sampling-default'));
  });

  test('no preset or setting changes the weights', () => {
    for (const preset of SPLASH_PRESETS) assert.equal(value(args({ preset }, GLIMMER, glimmerFacts), '--weights'), 'original');
    assert.deepEqual(normalizeSplashSettings({ weights: 'nvfp4' }), {});
  });

  test('every start is loopback only and offline', () => {
    for (const [family, facts] of [[GLIMMER, glimmerFacts], ['Qwen4-35B-A3B', qwenFacts], ['New-Family', {}]]) {
      const list = args({}, family, facts);
      assert.equal(value(list, '--host'), '127.0.0.1');
      assert.ok(list.includes('--offline'));
    }
  });

  test('images use the projector only when the model may see', () => {
    assert.ok(!args({}, GLIMMER, glimmerFacts, { projector: '/p.gguf' }).includes('--mmproj'));
    const seeing = args({}, GLIMMER, glimmerFacts, { projector: '/p.gguf', languageOnly: false });
    assert.equal(value(seeing, '--mmproj'), '/p.gguf');
    assert.ok(!seeing.includes('--language-only'));
  });
});

describe('settings', () => {
  test('only what the model supports is offered', () => {
    const glimmer = splashControls(glimmerFacts);
    assert.deepEqual([glimmer.neuralEngine, glimmer.expertStreaming, glimmer.kvFormats.includes('nvfp4')], [true, false, false]);
    const qwen = splashControls(qwenFacts);
    assert.deepEqual([qwen.neuralEngine, qwen.expertStreaming, qwen.recurrentState], [false, true, true]);
  });

  test('bad values are dropped, not passed on', () => {
    assert.deepEqual(normalizeSplashSettings({ preset: 'turbo', kv_format: 'q2', context: -1, concurrent: 0, idle_minutes: 0, max_memory_gb: 'x', expert_memory: 'off' }), { idle_minutes: 0, expert_memory: 'off' });
    assert.deepEqual(normalizeSplashSettings(null), {});
  });

  test('a preset owns its settings until Custom takes them over', () => {
    const quality = resolveSplashSettings({ settings: { preset: 'quality', kv_format: 'int8', concurrent: 3 }, family: GLIMMER, facts: glimmerFacts });
    assert.deepEqual([quality.kv_format, quality.concurrent], ['bf16', 3]);
    assert.equal(resolveSplashSettings({ settings: { preset: 'custom', kv_format: 'int8' }, family: GLIMMER, facts: glimmerFacts }).kv_format, 'int8');
  });

  test('the automatic context fits memory, and a chosen one is capped by the model', () => {
    const roomy = resolveSplashSettings({ family: GLIMMER, facts: glimmerFacts, weightBytes: 16 * GIB, budgetBytes: 100 * GIB });
    assert.equal(roomy.context, 131072);
    const tight = resolveSplashSettings({ family: GLIMMER, facts: glimmerFacts, weightBytes: 16 * GIB, budgetBytes: 18 * GIB });
    assert.ok(tight.context >= 16384 && tight.context < 131072);
    assert.equal(resolveSplashSettings({ family: GLIMMER, facts: glimmerFacts, weightBytes: 16 * GIB, budgetBytes: 16 * GIB }).context, null);
    assert.equal(resolveSplashSettings({ settings: { context: 1_000_000 }, facts: qwenFacts }).context, 262144);
  });

  test('memory grows with context and precision', () => {
    const base = { weightBytes: GIB, assistantBytes: 0 };
    assert.ok(estimateSplashMemory({ ...base, contextTokens: 65536 }) > estimateSplashMemory({ ...base, contextTokens: 1024 }));
    assert.ok(estimateSplashMemory({ ...base, contextTokens: 65536, kvFormat: 'bf16' }) > estimateSplashMemory({ ...base, contextTokens: 65536, kvFormat: 'int8' }));
  });
});

describe('migration', () => {
  test('settings that mean the same thing carry over from llama.cpp once', () => {
    assert.deepEqual(portableSettings({ ctx_pin: 65536, idle_ttl_ms: 600_000, no_mmproj: true, flash_attn: 'on' }), { context: 65536, idle_minutes: 10, vision: false });
    assert.deepEqual(portableSettings({ ctx_pin: 65536, splash: { preset: 'quality' } }), {});
    assert.deepEqual(portableSettings(undefined), {});
  });

  test('a GGUF keeps the model id llama.cpp reported, and an MLX model gets its repository', () => {
    assert.equal(splashModelLabel({ libraryId: 'gguf:a/b:x.gguf' }, '/m/Glimmer-Q8_0.gguf'), 'Glimmer-Q8_0');
    assert.equal(splashModelLabel({ libraryId: 'mlx:org/glimmer-4bit' }, '/hub/snapshots/abc'), 'org/glimmer-4bit');
    assert.equal(splashModelLabel({}, '/m/My Model.gguf'), 'My-Model');
  });
});
