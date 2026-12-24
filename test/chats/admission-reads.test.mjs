/**
 * Send admission reads each catalog once. One send resolves four policy
 * snapshots (caller, target, profile, recheck); they share the tool catalog,
 * agents and prompt reads, while settings stay fresh. Provider model catalogs
 * are shared for a minute and dropped on provider writes.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createChatPreparationAdapters, enterChatReadScope, withChatReadScope } from '../../server/chats/preparation.js';
import { cachedProviderModels, invalidateProviderCatalog, LLAMA_CPP_CATALOG_TTL_MS, PROVIDER_CATALOG_TTL_MS } from '../../server/providers/catalog-cache.js';
import { createAgentModelAdapters, inspectAgentModel } from '../../server/chats/model-selection.js';

function countingAdapters() {
  const calls = { listTools: 0, loadWorkAgents: 0, loadSubAgentTypes: 0, loadPromptSources: 0, readSettings: 0 };
  const adapters = createChatPreparationAdapters({
    listTools: async () => { calls.listTools++; return { definitions: [], mcpHints: {} }; },
    loadWorkAgents: async () => { calls.loadWorkAgents++; return { agents: [], overrides: {} }; },
    loadSubAgentTypes: async () => { calls.loadSubAgentTypes++; return { types: {} }; },
    loadPromptSources: async agents => { calls.loadPromptSources++; return { builtinRaw: {}, userRaw: { count: agents.length } }; },
    readSettings: async () => { calls.readSettings++; return { meta: {} }; },
  });
  return { adapters, calls };
}

test('one read scope shares catalog reads but reads settings every time', async () => {
  const { adapters, calls } = countingAdapters();
  await withChatReadScope(async () => {
    for (let i = 0; i < 4; i++) {
      await Promise.all([adapters.listTools(), adapters.loadWorkAgents(), adapters.loadSubAgentTypes(), adapters.readSettings()]);
    }
  });
  assert.deepEqual(calls, { listTools: 1, loadWorkAgents: 1, loadSubAgentTypes: 1, loadPromptSources: 0, readSettings: 4 });
});

test('reads outside a scope, and after it closes, are fresh', async () => {
  const { adapters, calls } = countingAdapters();
  await adapters.listTools(); await adapters.listTools();
  let later;
  await withChatReadScope(async () => {
    await adapters.listTools();
    later = new Promise(resolve => setTimeout(resolve, 5)).then(() => adapters.listTools());
  });
  await later; // Scheduled inside the scope, ran after it closed.
  assert.equal(calls.listTools, 4);
});

test('a shared result is a copy each caller may extend', async () => {
  const { adapters, calls } = countingAdapters();
  await withChatReadScope(async () => {
    const first = await adapters.loadPromptSources([{ id: 'a' }]);
    first.userRaw.extra = 'type prompt';
    const second = await adapters.loadPromptSources([{ id: 'a' }]);
    assert.equal(second.userRaw.extra, undefined);
    await adapters.loadPromptSources([{ id: 'b' }, { id: 'c' }]);
  });
  assert.equal(calls.loadPromptSources, 2, 'different arguments are different reads');
});

test('adapters wrapped twice do not wait on themselves', async () => {
  const { adapters, calls } = countingAdapters();
  const outer = createChatPreparationAdapters(adapters);
  const result = await Promise.race([
    withChatReadScope(async () => { await outer.listTools(); await outer.listTools(); return 'done'; }),
    new Promise(resolve => setTimeout(() => resolve('deadlock'), 2000)),
  ]);
  assert.equal(result, 'done');
  assert.equal(calls.listTools, 1);
});

test('a failed read is not shared', async () => {
  let attempts = 0;
  const adapters = createChatPreparationAdapters({ listTools: async () => { if (++attempts === 1) throw new Error('mcp down'); return { definitions: [] }; } });
  await withChatReadScope(async () => {
    await assert.rejects(adapters.listTools(), /mcp down/);
    assert.deepEqual(await adapters.listTools(), { definitions: [] });
  });
  assert.equal(attempts, 2);
});

test('an HTTP handler scope ends when its release runs', async () => {
  const { adapters, calls } = countingAdapters();
  await (async () => {
    const release = enterChatReadScope();
    await adapters.listTools(); await adapters.listTools();
    release();
    await adapters.listTools();
  })();
  assert.equal(calls.listTools, 2);
});

test('provider catalogs are shared for a minute and dropped on invalidation', async () => {
  const id = 'catalog-test-' + Math.random().toString(36).slice(2);
  let reads = 0;
  const read = async () => { reads++; return { data: [{ id: 'm' }] }; };
  const now = Date.now();
  await cachedProviderModels(id, { read, now });
  await cachedProviderModels(id, { read, now: now + PROVIDER_CATALOG_TTL_MS - 1 });
  assert.equal(reads, 1);
  await cachedProviderModels(id, { read, now: now + PROVIDER_CATALOG_TTL_MS });
  assert.equal(reads, 2, 'expired');
  invalidateProviderCatalog(id);
  await cachedProviderModels(id, { read, now: now + PROVIDER_CATALOG_TTL_MS });
  assert.equal(reads, 3, 'invalidated');
  await cachedProviderModels(id, { read, refresh: true, now: now + PROVIDER_CATALOG_TTL_MS });
  assert.equal(reads, 4, 'refresh');
  invalidateProviderCatalog(id);
});

test('a llama-server restarted with another model is noticed on the next send', async () => {
  const id = 'catalog-llama-' + Math.random().toString(36).slice(2);
  let loaded = 'first', reads = 0;
  const read = async () => { reads++; return { data: [{ id: loaded, owned_by: 'llamacpp' }] }; };
  const now = Date.now();
  await cachedProviderModels(id, { read, now });
  await cachedProviderModels(id, { read, now: now + LLAMA_CPP_CATALOG_TTL_MS - 1 });
  assert.equal(reads, 1, 'one send shares one read');
  loaded = 'second';
  const catalog = await cachedProviderModels(id, { read, now: now + LLAMA_CPP_CATALOG_TTL_MS });
  assert.equal(catalog.data[0].id, 'second');
  invalidateProviderCatalog(id);
});

test('an unreachable, signed-out or failed catalog is not kept', async () => {
  const id = 'catalog-fail-' + Math.random().toString(36).slice(2);
  let reads = 0;
  const answers = [{ data: [], unreachable: true, error: 'signed out' }, Promise.reject(new Error('HTTP 500')), { data: [{ id: 'm' }] }];
  const read = async () => answers[reads++];
  assert.equal((await cachedProviderModels(id, { read })).unreachable, true);
  await assert.rejects(cachedProviderModels(id, { read }), /HTTP 500/);
  await cachedProviderModels(id, { read }); await cachedProviderModels(id, { read });
  assert.equal(reads, 3);
  invalidateProviderCatalog(id);
});

test('a model missing from the shared catalog is looked up fresh before refusing', async () => {
  let fresh = 0;
  const adapters = createAgentModelAdapters({
    listProviders: async () => [{ id: 'p', apiKind: 'openai-v1', enabled: true }],
    listModels: async () => ({ data: [{ id: 'old' }] }),
    refreshModels: async () => { fresh++; return { data: [{ id: 'old' }, { id: 'downloaded' }] }; },
    readCapabilities: async () => ({ models: {} }),
    modelAvailability: async () => ({ available: true }),
  });
  const inspected = await inspectAgentModel({ providerId: 'p', modelId: 'downloaded' }, { adapters });
  assert.equal(inspected.model.id, 'downloaded');
  assert.equal(fresh, 1);
  await inspectAgentModel({ providerId: 'p', modelId: 'old' }, { adapters });
  assert.equal(fresh, 1, 'a listed model needs no fresh lookup');
});

test('a stubbed catalog never falls back to the real provider proxy', () => {
  const adapters = createAgentModelAdapters({ listModels: async () => ({ data: [] }) });
  assert.equal(adapters.refreshModels, undefined);
});

test('reading a missing optional config file does not rebuild the home layout', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-optional-config-'));
  const saved = process.env.MINNOW_HOME;
  process.env.MINNOW_HOME = root;
  const { resetMinnowHomeCache } = await import('../../server/config/home.js');
  const { readConfigJson } = await import('../../server/config/store.js');
  t.after(async () => {
    if (saved === undefined) delete process.env.MINNOW_HOME; else process.env.MINNOW_HOME = saved;
    resetMinnowHomeCache();
    await fs.rm(root, { recursive: true, force: true });
  });
  resetMinnowHomeCache();
  assert.equal(await readConfigJson('sub-agents.json'), null);
  assert.deepEqual(await fs.readdir(root), [], 'no scaffold was written for an optional file');
  assert.notEqual(await readConfigJson('rules.json'), null, 'a default file is still repaired');
});
