import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { modelOptionSupport, resolveAgentModelSelection } from '../../server/chats/model-selection.js';
import { listAgentCapabilities } from '../../server/chats/capabilities.js';
import { normalizeCapabilitiesFile } from '../../server/providers/capabilities-schema.js';
import { cursorReasoningForModels } from '../../src/models/cursor-variants.mjs';

it('captures a supported CLI favorite without changing the configured selection', async () => {
  for (const providerId of ['codex-cli', 'claude-code-cli', 'cursor-agent-cli']) {
    const { adapters, providers, models } = fixture();
    const cursor = providerId === 'cursor-agent-cli';
    const modelId = cursor ? 'cli-model-low-fast' : 'cli-model';
    providers.push({ id: providerId, enabled: true, apiKind: 'agent-cli-v1' });
    models[providerId] = cursor ? cursorReasoningForModels([
      { id: modelId }, { id: 'cli-model-high-fast' },
    ]) : [{ id: modelId, reasoning: { allowed_options: ['off', 'low', 'high'], default: 'low' } }];
    let saved = 'high';
    adapters.readReasoningDefaults = async () => ({ [`${providerId}\u001f${cursor ? 'cli-model-high-fast' : modelId}`]: saved });
    const target = { providerId, modelId, options: {} };
    const resolve = (options, resolveCliDefaults = true) => resolveAgentModelSelection({ target: { ...target, options }, resolveCliDefaults }, { adapters });
    const capture = await resolve({});
    assert.deepEqual(capture.selection, { providerId, modelId: cursor ? 'cli-model-high-fast' : modelId, options: { reasoningEffort: 'high' } });
    assert.deepEqual((await resolve({}, false)).selection, target);
    assert.deepEqual((await resolve({ reasoningEffort: 'low' })).selection, { ...target, options: { reasoningEffort: 'low' } });
    if (!cursor) assert.deepEqual((await resolve({ thinkingMode: 'off' })).selection.options, { thinkingMode: 'off' });
    saved = 'max';
    assert.deepEqual((await resolve({})).selection, target);
    assert.equal(capture.selection.options.reasoningEffort, 'high');
  }
});

it('captures an API model favorite too, so a new chat runs at the starred level', async () => {
  // opencode-go/deepseek advertises low as its default; a starred High must win.
  const { adapters } = fixture();
  let saved = 'high';
  adapters.readReasoningDefaults = async () => ({ 'api\u001fsmall': saved });
  const target = { providerId: 'api', modelId: 'small', options: {} };
  const resolve = (options, resolveCliDefaults = true) => resolveAgentModelSelection({ target: { ...target, options }, resolveCliDefaults }, { adapters });
  assert.deepEqual((await resolve({})).selection, { ...target, options: { reasoningEffort: 'high' } });
  assert.deepEqual((await resolve({}, false)).selection, target, 'configuration keeps the chat on Default');
  assert.deepEqual((await resolve({ reasoningEffort: 'low' })).selection.options, { reasoningEffort: 'low' }, 'an explicit level wins');
  assert.deepEqual((await resolve({ thinkingMode: 'off' })).selection.options, { thinkingMode: 'off' }, 'Off wins');
  saved = 'max';
  assert.deepEqual((await resolve({})).selection, target, 'a level the model does not advertise is ignored');
});

function fixture() {
  const calls = [];
  const providers = [{ id: 'api', label: 'API', enabled: true, apiKind: 'openai-v1', baseUrl: 'https://private.invalid', hasApiKey: true, customHeaders: { Authorization: 'secret' } }, { id: 'cli', label: 'CLI', enabled: true, apiKind: 'agent-cli-v1' }];
  const models = { api: [
    { id: 'small', reasoning: { allowed_options: ['off', 'low', 'high'], default: 'low' } },
    { id: 'large', reasoning: { allowed_options: ['low', 'high', 'max'], default: 'high' } },
    { id: 'unknown' }, { id: 'embed', type: 'embedding' },
  ], cli: [{ id: 'cli-model', reasoning: { allowed_options: ['low', 'high'] } }] };
  const pool = { id: 'pool', name: 'Mixed pool', enabled: true, entries: [
    { id: 'first', providerId: 'api', modelId: 'small', enabled: true },
    { id: 'second', providerId: 'api', modelId: 'large', enabled: true },
  ] };
  const library = [{ repo_id: 'repo/model', gguf_files: [{ name: 'model.gguf', rel_path: 'model.gguf', role: 'model' }, { name: 'mmproj.gguf', rel_path: 'mmproj.gguf', role: 'projector' }] }];
  const adapters = {
    listProviders: async () => { calls.push('providers'); return { providers }; },
    listModels: async (id) => { calls.push(`catalog:${id}`); return { data: models[id] ?? [] }; },
    readCapabilities: async () => ({ models: {} }),
    listPools: async () => ({ routers: [pool], revision: 7 }),
    resolvePoolId: async (id) => id === 'old-pool' ? 'pool' : id,
    poolAvailability: async () => ({ first: { available: true }, second: { available: true } }),
    listLibraryModels: async () => ({ models: library }),
    resolveLibraryTarget: async () => ({ runtime: 'llama-cpp' }),
    listServes: async () => [],
    listAgentTypes: async () => ({ types: { explore: { label: 'Explore', enabled: true }, retired: { enabled: false } } }),
    modelAvailability: async () => ({ available: true }),
  };
  return { calls, providers, models, pool, library, adapters, context: { adapters } };
}

describe('agent model selection preflight', () => {
  it('validates and captures Fast for advertised CLI models only', async () => {
    const { models, context } = fixture();
    models.cli[0].supportsFastMode = true;
    const parentSelection = { providerId: 'cli', modelId: 'cli-model', options: { fastMode: true, reasoningEffort: 'high' } };
    const resolved = await resolveAgentModelSelection({ target: parentSelection }, context);
    assert.deepEqual(resolved.selection.options, parentSelection.options);
    await assert.rejects(resolveAgentModelSelection({
      target: { providerId: 'api', modelId: 'small', options: { fastMode: true } },
    }, context), { code: 'options_unsupported' });
    const child = await resolveAgentModelSelection({ parentSelection, target: { providerId: 'api', modelId: 'small' } }, context);
    assert.deepEqual(child.selection.options, { reasoningEffort: 'high' });
  });

  it('admits tools and streaming after an inconclusive legacy capability probe', async () => {
    for (const streaming of [true, false]) {
      const { context, adapters } = fixture();
      adapters.readCapabilities = async () => normalizeCapabilitiesFile({ models: { small: {
        tools: false, streaming, sources: { tools: 'probe', streaming: 'probe' },
      } } });
      const result = await resolveAgentModelSelection({ target: { providerId: 'api', modelId: 'small' } },
        { ...context, request: { tools: [{ type: 'function' }], stream: true } });
      assert.equal(result.selection.modelId, 'small');
    }
  });

  it('delivers attachments when catalogs omit vision metadata or retain an inferred catalog negative', async () => {
    const images = [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,aA==' } }] }];
    for (const stored of [undefined, { vision: false, sources: { vision: 'catalog' } }]) {
      const { context, adapters, models } = fixture();
      models.api[0].type = 'llm';
      adapters.readCapabilities = async () => ({ models: stored ? { small: stored } : {} });
      const selected = await resolveAgentModelSelection({ target: { providerId: 'api', modelId: 'small' } }, { ...context, request: { messages: images } });
      assert.equal(selected.vision, true);
    }
  });

  it('keeps explicit text-only catalogs and negative vision probes authoritative', async () => {
    const images = [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,aA==' } }] }];
    for (const source of ['probe', 'catalog', 'row', 'lm-studio']) {
      const { context, adapters, models, providers } = fixture();
      if (source === 'probe') {
        models.api[0].catalogVision = true;
        adapters.readCapabilities = async () => ({ models: { small: { vision: false, sources: { vision: 'probe' } } } });
      } else if (source === 'catalog') models.api[0].catalogVision = false;
      else if (source === 'row') models.api[0].capabilities = { vision: false };
      else {
        providers[0].apiKind = 'lm-studio-v0';
        models.api[0].type = 'llm';
      }
      const input = { target: { providerId: 'api', modelId: 'small' } };
      assert.equal((await resolveAgentModelSelection(input, context)).vision, false, source);
      await assert.rejects(resolveAgentModelSelection(input, { ...context, request: { messages: images } }), error => error.code === 'model_unavailable', source);
    }
  });

  it('captures explicit/type/routing/parent pairs without global writes or model loading', async () => {
    const { context, calls } = fixture();
    const input = { parentSelection: { providerId: 'api', modelId: 'small' }, defaultModel: { providerId: 'cli', modelId: 'cli-model' }, typeConfig: { providerId: 'api', modelId: 'large' } };
    for (const [value, source, modelId] of [
      [{ ...input, target: { providerId: 'api', modelId: 'small' } }, 'explicit', 'small'],
      [input, 'type', 'large'],
      [{ ...input, typeConfig: undefined }, 'routing', 'cli-model'],
      [{ ...input, typeConfig: undefined, defaultModel: undefined }, 'parent', 'small'],
    ]) {
      const resolved = await resolveAgentModelSelection(value, context);
      assert.equal(resolved.source, source);
      assert.equal(resolved.selection.modelId, modelId);
      assert.equal(resolved.exactModel, source === 'explicit');
    }
    assert.ok(calls.every((value) => value === 'providers' || value.startsWith('catalog:')));
  });

  it('inherits chat reasoning across model pairs and honors an explicit empty clear', async () => {
    const { context } = fixture();
    const parentSelection = { providerId: 'api', modelId: 'small', options: { reasoningEffort: 'high' } };
    assert.equal((await resolveAgentModelSelection({ parentSelection }, context)).selection.options.reasoningEffort, 'high');
    assert.deepEqual((await resolveAgentModelSelection({ parentSelection, target: { providerId: 'api', modelId: 'large' } }, context)).selection.options, { reasoningEffort: 'high' });
    const cleared = await resolveAgentModelSelection({ parentSelection, typeConfig: { thinkingMode: 'off' }, target: { providerId: 'api', modelId: 'small', options: {} } }, context);
    assert.deepEqual(cleared.selection.options, {});
  });

  it('lets explicit effort replace a conflicting inherited type thinking default', async () => {
    const { context } = fixture();
    const resolved = await resolveAgentModelSelection({ typeConfig: { thinkingMode: 'off' }, target: { providerId: 'api', modelId: 'small', options: { reasoningEffort: 'high' } } }, context);
    assert.deepEqual(resolved.selection.options, { reasoningEffort: 'high' });
    const inherited = await resolveAgentModelSelection({ parentSelection: { providerId: 'api', modelId: 'small', options: { reasoningEffort: 'high' } }, typeConfig: { thinkingMode: 'off' } }, context);
    assert.deepEqual(inherited.selection.options, { reasoningEffort: 'high' });
  });

  it('rejects partial selected pairs and unavailable/unsupported targets without fallback', async () => {
    const { context, providers } = fixture();
    const fails = (input, code) => assert.rejects(resolveAgentModelSelection(input, context), (error) => error.code === code);
    await fails({ typeConfig: { modelId: 'large' }, parentSelection: { providerId: 'api', modelId: 'small' } }, 'invalid_request');
    await fails({ target: { providerId: 'api', modelId: 'missing' } }, 'model_unavailable');
    await fails({ target: { providerId: 'api', modelId: 'embed' } }, 'model_unavailable');
    await fails({ target: { providerId: 'api', modelId: 'small', options: { reasoningEffort: 'max' } } }, 'options_unsupported');
    await fails({ target: { providerId: 'api', modelId: 'unknown', options: { thinkingMode: 'on' } } }, 'options_unsupported');
    providers[0].enabled = false;
    await fails({ target: { providerId: 'api', modelId: 'small' }, defaultModel: { providerId: 'cli', modelId: 'cli-model' } }, 'model_unavailable');
  });

  it('does not block an explicit complete target on an unrelated incomplete legacy binding', async () => {
    const { context } = fixture();
    const result = await resolveAgentModelSelection({ target: { providerId: 'api', modelId: 'small' }, typeConfig: { modelId: 'missing-provider' }, parentSelection: { modelId: 'missing-provider' } }, context);
    assert.equal(result.selection.modelId, 'small');
  });

  it('captures a pool identity/revision while filtering exact requested options', async () => {
    const { context, pool } = fixture();
    const input = { target: { providerId: 'minnow-router', modelId: 'old-pool', options: { reasoningEffort: 'max' } } };
    const selected = await resolveAgentModelSelection(input, context);
    assert.equal(selected.selection.modelId, 'pool');
    assert.deepEqual(selected.pool, { id: 'pool', revision: 7, eligibleEntryIds: ['second'] });
    pool.entries[1].enabled = false;
    await assert.rejects(resolveAgentModelSelection(input, context), (error) => error.code === 'options_unsupported');
  });

  it('retains unloaded library identity and excludes projector artifacts', async () => {
    const { context } = fixture();
    const result = await resolveAgentModelSelection({ target: { providerId: 'minnow-library', modelId: 'gguf:repo/model:model.gguf' } }, context);
    assert.equal(result.selection.providerId, 'minnow-library');
    assert.equal(result.availability.state, 'loadable');
    await assert.rejects(resolveAgentModelSelection({ target: { providerId: 'minnow-library', modelId: 'gguf:repo/model:mmproj.gguf' } }, context), (error) => error.code === 'model_unavailable');
  });

  it('says why a provider or model cannot be used, without the upstream error text', async () => {
    const attempt = async (listModels, modelId = 'small') => {
      const { context, adapters } = fixture();
      adapters.listModels = listModels;
      const providers = await adapters.listProviders();
      (providers.providers ?? providers).find((row) => row.id === 'api').label = 'My server';
      adapters.listProviders = async () => providers;
      return resolveAgentModelSelection({ target: { providerId: 'api', modelId } }, context).then(() => assert.fail('resolved'), (error) => error);
    };
    const revoked = await attempt(async () => { throw Object.assign(new Error('Upstream models HTTP 401: private-secret'), { status: 401 }); });
    assert.equal(revoked.code, 'model_unavailable');
    assert.match(revoked.message, /My server didn’t accept your API key/);
    assert.deepEqual(revoked.failure, { status: 401, providerId: 'api' });
    const failed = await attempt(async () => { throw Object.assign(new Error('Upstream models HTTP 500: private-secret'), { status: 500 }); });
    assert.match(failed.message, /HTTP 500/);
    assert.doesNotMatch(failed.message + revoked.message, /private-secret/);
    const down = await attempt(async () => ({ data: [], unreachable: true, error: 'fetch failed' }));
    assert.match(down.message, /Couldn’t reach My server/);
    assert.equal(down.failure.kind, 'unavailable');
    const swapped = await attempt(async () => ({ data: [{ id: '/models/new.gguf', type: 'llm' }, { id: 'embed', type: 'embedding' }] }), '/models/old.gguf');
    assert.match(swapped.message, /no longer offers old\. It now offers new\./);
    assert.deepEqual(swapped.failure, { code: 'model_not_offered', providerId: 'api', modelId: '/models/old.gguf', offeredModelId: '/models/new.gguf' });
    assert.equal((await attempt(async () => ({ data: [{ id: 'a' }, { id: 'b' }] }))).failure.offeredModelId, undefined);
  });

  it('honors negative probes and never advertises a synthetic CLI thinking budget', () => {
    const row = { id: 'model', reasoning: { allowed_options: ['low', 'high'] } };
    assert.deepEqual(modelOptionSupport(row, { models: { model: { reasoning: false } } }).reasoningEffort, []);
    assert.equal(modelOptionSupport(row, {}, { apiKind: 'agent-cli-v1' }).thinkingBudgetTokens.supported, false);
    assert.equal(modelOptionSupport(row, {}, { apiKind: 'openai-v1' }).thinkingBudgetTokens.enforcement, 'runner');
  });

  it('treats a zero thinking budget as off and will not silently disable an always-on model', async () => {
    const { context } = fixture();
    const selected = await resolveAgentModelSelection({ target: { providerId: 'api', modelId: 'small', options: { thinkingBudgetTokens: 0 } } }, context);
    assert.deepEqual(selected.selection.options, { thinkingMode: 'off', thinkingBudgetTokens: 0 });
    await assert.rejects(resolveAgentModelSelection({ target: { providerId: 'api', modelId: 'large', options: { thinkingBudgetTokens: 0 } } }, context), (error) => error.code === 'options_unsupported');
  });

  it('does no adapter work after cancellation', async () => {
    const { context, calls } = fixture();
    const controller = new AbortController(); controller.abort();
    await assert.rejects(resolveAgentModelSelection({ target: { providerId: 'api', modelId: 'small' } }, { ...context, signal: controller.signal }), { name: 'AbortError' });
    assert.deepEqual(calls, []);
  });

  it('rejects known request incompatibility and current provider allowance before creating work', async () => {
    const { context, adapters } = fixture();
    adapters.readCapabilities = async () => ({ models: { small: { tools: false } } });
    await assert.rejects(resolveAgentModelSelection({ target: { providerId: 'api', modelId: 'small' } }, { ...context, request: { tools: [{ type: 'function' }] } }), (error) => error.code === 'model_unavailable');
    adapters.modelAvailability = async () => ({ available: false, kind: 'quota', reason: 'private-secret' });
    await assert.rejects(resolveAgentModelSelection({ target: { providerId: 'api', modelId: 'small' } }, context), (error) => error.code === 'model_unavailable' && !error.message.includes('private-secret'));
    const capabilities = await listAgentCapabilities({ search: 'small' }, context);
    assert.equal(capabilities.targets[0].availability.state, 'unavailable');
    assert.equal(capabilities.targets[0].availability.reason, 'Provider usage limit reached');
  });
});

describe('bounded agent capability discovery', () => {
  it('returns only public metadata, inherited identity and enabled types', async () => {
    const { context } = fixture();
    const result = await listAgentCapabilities({}, { ...context, inherited: { providerId: 'api', modelId: 'small' } });
    assert.deepEqual(result.types, [{ id: 'explore', label: 'Explore' }]);
    assert.equal(result.targets[0].modelId, 'small');
    const serialized = JSON.stringify(result);
    for (const secret of ['private.invalid', 'Authorization', 'secret', 'baseUrl', 'hasApiKey']) assert.equal(serialized.includes(secret), false, secret);
    assert.equal(result.targets.find((row) => row.kind === 'library').availability.state, 'loadable');
    assert.equal(result.targets.some((row) => row.modelId === 'embed'), false);
  });

  it('limits large catalogs while keeping current/favorite models and searchable omitted entries', async () => {
    const { context, models } = fixture();
    models.api = Array.from({ length: 200 }, (_, index) => ({ id: `model-${String(index).padStart(3, '0')}` }));
    const favorite = { providerId: 'api', modelId: 'model-199' };
    const result = await listAgentCapabilities({}, { ...context, favorites: [favorite] });
    assert.equal(result.targets.filter((row) => row.providerId === 'api').length, 9);
    assert.equal(result.targets[0].modelId, favorite.modelId);
    assert.ok(result.omittedModels >= 191);
    const found = await listAgentCapabilities({ search: 'model-199' }, context);
    assert.deepEqual(found.targets.map((row) => row.modelId), ['model-199']);
  });

  it('paginates a search and rejects changed-catalog or mismatched cursors', async () => {
    const { context, models } = fixture();
    const first = await listAgentCapabilities({ search: 'api', limit: 1 }, context);
    const second = await listAgentCapabilities({ search: 'api', limit: 1, cursor: first.nextCursor }, context);
    assert.notEqual(first.targets[0].modelId, second.targets[0].modelId);
    await assert.rejects(listAgentCapabilities({ search: 'cli', cursor: first.nextCursor }, context), (error) => error.code === 'invalid_request');
    models.api.push({ id: 'new-model' });
    await assert.rejects(listAgentCapabilities({ search: 'api', cursor: first.nextCursor }, context), (error) => error.code === 'stale_revision');
    await assert.rejects(listAgentCapabilities({ limit: 101 }, context), (error) => error.code === 'invalid_request');
  });
});

it('NemoChonk Nano admits only Low, High and Max with High as the default', () => {
  const row = { id: 'unsloth/NemoChonk-Nano-95B-A7B-Preview-Q4_K_M.gguf', reasoning: { allowed_options: ['off', 'on'] } };
  const support = modelOptionSupport(row);
  assert.deepEqual(support.reasoningEffort, ['low', 'high', 'max']);
  assert.deepEqual(support.thinkingMode, ['inherit', 'on']);
  assert.equal(support.sendCapabilities.reasoningDefault, 'high');
  assert.deepEqual(modelOptionSupport({ id: 'mistral-5-nano-preview' }).reasoningEffort, support.reasoningEffort);
  assert.deepEqual(modelOptionSupport({ id: 'NemoChonk-Flash' }).reasoningEffort, []);
});
