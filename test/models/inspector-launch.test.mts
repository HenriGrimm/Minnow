/**
 * Load-tab draft helpers. A draft is Auto plus pins: no Manual mode, and Load sends `{}` until
 * the user changes something, so the server planner owns context, KV type and GPU layers.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { llamaSettingsFromLaunchPrefs, estimateLoadDurationMs } from '../../src/config/library-launch-meta.ts';
import {
  applyDraftPatch,
  BASIC_CONTEXT_MAX,
  changedSettingKeys,
  CONTEXT_SLIDER_MIN,
  contextSliderMax,
  launchValidationError,
  migrateManualDraft,
  settingsForDraft,
  snapCtxPerSlot,
} from '../../src/ui/models/inspector-launch.ts';

describe('inspector launch drafts', () => {
  it('settingsForDraft(undefined) is {} so Load lets Auto plan everything', () => {
    assert.deepEqual(settingsForDraft(undefined), {});
    assert.deepEqual(settingsForDraft({}), {});
  });

  it('never sends fit_mode or the planned ctx / cache_type / n_gpu_layers', () => {
    assert.deepEqual(
      settingsForDraft({ fit_mode: 'auto', ctx: 65536, cache_type: 'q8_0', n_gpu_layers: 20, parallel: 2 }),
      { parallel: 2 },
    );
  });

  it('a Manual draft becomes Auto with its context, KV type and GPU layers pinned', () => {
    const saved = {
      fit_mode: 'manual' as const,
      ctx: 8192,
      n_gpu_layers: 12,
      cache_type: 'q8_0',
      parallel: 2,
      lastLoadMs: 5000,
      lastWeightsBytes: 1_000_000_000,
    };
    const draft = llamaSettingsFromLaunchPrefs(saved);
    assert.ok(draft);
    assert.equal((draft as { lastLoadMs?: number }).lastLoadMs, undefined);
    assert.deepEqual(settingsForDraft(draft), {
      ctx_pin: 8192,
      n_gpu_layers_pin: 12,
      cache_type_pin: 'q8_0',
      parallel: 2,
    });
  });

  it('drops the old -ngl 999 sentinel instead of pinning it', () => {
    assert.deepEqual(migrateManualDraft({ fit_mode: 'manual', ctx: 4096, n_gpu_layers: 999 }), { ctx_pin: 4096 });
  });

  it('applyDraftPatch sets values and clears undefined ones back to Auto', () => {
    const pinned = applyDraftPatch({ fast_images: true }, { ctx_pin: 131072, cache_type_pin: 'f16' });
    assert.deepEqual(pinned, { fast_images: true, ctx_pin: 131072, cache_type_pin: 'f16' });
    const cleared = applyDraftPatch(pinned, { ctx_pin: undefined, fast_images: undefined });
    assert.deepEqual(cleared, { cache_type_pin: 'f16' });
    assert.deepEqual(changedSettingKeys(cleared), ['cache_type_pin']);
  });

  it('estimateLoadDurationMs scales monotonically with file size', () => {
    assert.equal(estimateLoadDurationMs(2_000_000_000, 10_000, 1_000_000_000), 20_000);
    assert.equal(estimateLoadDurationMs(1_000_000_000, 10_000, 1_000_000_000), 10_000);
    assert.equal(estimateLoadDurationMs(0, 10_000, 1_000_000_000), null);
  });

  it('blocks a draft-model spec mode with no draft model, and nothing else', () => {
    assert.equal(launchValidationError(undefined), null);
    assert.equal(launchValidationError({ spec_type: 'none' }), null);
    // MTP and the ngram families need no second model.
    assert.equal(launchValidationError({ spec_type: 'draft-mtp' }, true), null);
    assert.equal(launchValidationError({ spec_type: 'ngram-simple' }), null);

    const missing = launchValidationError({ spec_type: 'draft-simple' });
    assert.match(String(missing), /second, smaller model/);
    assert.equal(
      launchValidationError({ spec_type: 'draft-simple', spec_draft_model: '/tmp/d.gguf' }),
      null,
    );
    // Whitespace is not a path.
    assert.ok(launchValidationError({ spec_type: 'draft-eagle3', spec_draft_model: '   ' }));
  });

  it('blocks draft-mtp only once the header says the heads are absent', () => {
    // null = header still loading. Guessing here would lock a user out of a working mode.
    assert.equal(launchValidationError({ spec_type: 'draft-mtp' }, null), null);
    assert.equal(launchValidationError({ spec_type: 'draft-mtp' }, true), null);
    assert.match(
      String(launchValidationError({ spec_type: 'draft-mtp' }, false)),
      /no multi-token-prediction heads/,
    );
  });

  it('carries speculative settings only with an explicit mode', () => {
    const payload = settingsForDraft({
      spec_type: 'draft-mtp',
      spec_draft_n_max: 5,
      spec_draft_p_min: 0.4,
    });
    assert.equal(payload.spec_type, 'draft-mtp');
    assert.equal(payload.spec_draft_n_max, 5);
    assert.equal(payload.spec_draft_p_min, 0.4);
    // `none` is an explicit Off: unset means Auto, which turns MTP on for capable weights.
    assert.deepEqual(settingsForDraft({ spec_type: 'none', spec_draft_n_max: 3 }), { spec_type: 'none' });
    assert.deepEqual(settingsForDraft({ spec_draft_n_max: 3 }), {});
  });

  it('carries device split fields and K/V side types through', () => {
    const payload = settingsForDraft({
      device: 'CUDA1,CUDA0',
      split_mode: 'layer',
      tensor_split: '5,5',
      cache_type_k: 'q8_0',
      cache_type_v: 'turbo3',
    });
    assert.equal(payload.device, 'CUDA1,CUDA0');
    assert.equal(payload.split_mode, 'layer');
    assert.equal(payload.tensor_split, '5,5');
    assert.equal(payload.cache_type_k, 'q8_0');
    assert.equal(payload.cache_type_v, 'turbo3');
  });

  it('the Basic slider stops at the trained context and at 256k', () => {
    assert.equal(contextSliderMax(8192), 8192);
    assert.equal(contextSliderMax(131072), 131072);
    assert.equal(contextSliderMax(1_048_576), BASIC_CONTEXT_MAX);
    assert.equal(contextSliderMax(null), BASIC_CONTEXT_MAX);
    assert.equal(snapCtxPerSlot(500_000, contextSliderMax(131072)), 131072);
    assert.equal(snapCtxPerSlot(1, 131072), CONTEXT_SLIDER_MIN);
    assert.equal(snapCtxPerSlot(70_000, 131072) % 1024, 0);
  });
});
