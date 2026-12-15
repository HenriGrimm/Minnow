import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { DEFAULT_META } from '../../server/config/home.js';
import { mergeConfigMeta } from '../../server/config/validators.js';

// The goal evaluator, prompt expander and Design mode save these blocks with
// PUT /api/config/meta. The server used to drop them, so they reverted on reload.
describe('meta blocks the server used to drop', () => {
  test('goalEval is kept, trimmed and clamped like the client does', () => {
    const merged = mergeConfigMeta(DEFAULT_META, {
      goalEval: { modelId: ' qwen ', providerId: 'lm', maxTokens: 9999, temperature: 0.9 },
    });
    assert.deepEqual(merged.goalEval, { modelId: 'qwen', providerId: 'lm', maxTokens: 2048, temperature: 0.3 });
  });

  test('goalEval patches keep fields the patch leaves out', () => {
    const first = mergeConfigMeta(DEFAULT_META, { goalEval: { modelId: 'a', providerId: 'p', maxTokens: 256, temperature: 0.1 } });
    const second = mergeConfigMeta(first, { goalEval: { modelId: 'b' } });
    assert.deepEqual(second.goalEval, { modelId: 'b', providerId: 'p', maxTokens: 256, temperature: 0.1 });
  });

  test('promptExpander is kept', () => {
    const merged = mergeConfigMeta(DEFAULT_META, { promptExpander: { modelId: 'm', providerId: 'p' } });
    assert.deepEqual(merged.promptExpander, { modelId: 'm', providerId: 'p' });
  });

  test('design instances and history limit are kept', () => {
    const merged = mergeConfigMeta(DEFAULT_META, {
      design: { instances: { one: { name: 'Landing' }, '': { name: 'blank id' }, two: 'not an object' }, diffHistoryLimit: 8.7 },
    });
    assert.deepEqual(merged.design, { instances: { one: { name: 'Landing' } }, diffHistoryLimit: 8 });
  });

  test('a patch without these blocks leaves saved ones alone', () => {
    const saved = mergeConfigMeta(DEFAULT_META, { promptExpander: { modelId: 'm', providerId: 'p' } });
    const merged = mergeConfigMeta(saved, { layoutVersion: 2 });
    assert.deepEqual(merged.promptExpander, { modelId: 'm', providerId: 'p' });
  });
});
