import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { resetMinnowHomeCache } from '../../server/config/home.js';
import { closeSessionsDb } from '../../server/config/sessions-db.js';
import { readConfigJson } from '../../server/config/store.js';
import { ALL_TOOL_IDS } from '../../server/config/tool-ids.js';
import { MODEL_TOOL_HANDLERS as tools, setModelToolDepsForTests } from '../../server/models/agent-tools.js';
import { getLaunchPrefs } from '../../server/models/launch-prefs.js';
import { setLibraryBindingDepsForTests } from '../../server/models/library-binding.js';
import { getProviderRuntime, updateProviderSecrets } from '../../server/providers/store.js';
import { BUILT_IN_TOOLS } from '../../server/tools/builtin-catalog.js';
import { MODEL_READ_TOOLS, MODEL_TOOLS, MODEL_WRITE_TOOLS } from '../../server/tools/model-tool-catalog.js';
import { classifyToolCall, decidePermission } from '../../src/lib/permissions.mjs';

const LIBRARY_ID = 'gguf:acme/Tiny-GGUF:Tiny-Q4_K_M.gguf';
const library = {
  models: [{
    repo_id: 'acme/Tiny-GGUF', path: '/models/tiny', is_local_dir: true, size_bytes: 3 * 1024 ** 3,
    gguf_files: [
      { rel_path: 'Tiny-Q4_K_M.gguf', name: 'Tiny-Q4_K_M.gguf', quant: 'Q4_K_M', size_bytes: 2 * 1024 ** 3, role: 'model' },
      { rel_path: 'mmproj.gguf', name: 'mmproj.gguf', size_bytes: 1024 ** 3, role: 'projector' },
    ],
  }],
};
let home;
let server;
let origin;
const seenKeys = [];

before(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-agent-models-'));
  process.env.MINNOW_HOME = home;
  resetMinnowHomeCache();
  server = http.createServer((req, res) => {
    seenKeys.push(req.headers.authorization ?? null);
    res.setHeader('Content-Type', 'application/json');
    if (req.url !== '/v1/models') { res.statusCode = 404; res.end('{}'); return; }
    res.end(JSON.stringify({ data: [{ id: 'alpha' }, { id: 'beta-large' }] }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});
afterEach(() => { setModelToolDepsForTests(); setLibraryBindingDepsForTests(); });
after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  closeSessionsDb();
  delete process.env.MINNOW_HOME;
  resetMinnowHomeCache();
  await fs.rm(home, { recursive: true, force: true });
});

test('model tools are in the catalog, the id list and have handlers', () => {
  assert.deepEqual(MODEL_TOOLS.map((tool) => tool.id).sort(), [...MODEL_READ_TOOLS, ...MODEL_WRITE_TOOLS].sort());
  for (const { id } of MODEL_TOOLS) {
    assert.ok(BUILT_IN_TOOLS.some((row) => row.id === id), id);
    assert.ok(ALL_TOOL_IDS.includes(id), id);
    assert.ok(tools[id], id);
  }
  assert.doesNotMatch(JSON.stringify(MODEL_TOOLS.map((tool) => Object.keys(tool.definition.function.parameters.properties))), /key|secret|token"/i);
});

test('changes ask first; adding providers and downloads ask even with a chat grant', () => {
  const grants = ['app:models'];
  for (const name of ['provider_add', 'provider_update', 'provider_remove', 'model_download']) {
    const action = classifyToolCall(name, { id: 'x', repo: 'a/b' });
    assert.equal(action.risk, 'high', name);
    assert.equal(decidePermission('auto', action, { grants }).decision, 'ask', name);
    assert.equal(decidePermission('full', action).decision, 'allow', name);
  }
  for (const name of ['model_configure', 'model_start', 'model_stop']) {
    const action = classifyToolCall(name, { model: LIBRARY_ID });
    assert.equal(decidePermission('auto', action).decision, 'ask', name);
    assert.equal(decidePermission('auto', action, { grants }).decision, 'allow', name);
    assert.equal(decidePermission('full', action, { clamp: 'read-only' }).decision, 'deny', name);
    assert.equal(decidePermission('full', action, { clamp: 'lead' }).decision, 'allow', name);
  }
  assert.equal(decidePermission('manual', classifyToolCall('provider_list', {})).decision, 'allow');
  assert.equal(decidePermission('auto', classifyToolCall('model_search', { query: 'qwen' })).decision, 'allow');
  assert.match(classifyToolCall('provider_add', { name: 'Work', base_url: 'https://llm.example.com' }).detail, /base url: https:\/\/llm\.example\.com/);
});

test('an agent adds, reads, edits and removes a provider', async () => {
  const added = await tools.provider_add({ name: 'My Server', base_url: `${origin}/v1` });
  assert.equal(added.added.id, 'my-server');
  assert.equal(added.added.base_url, origin);
  assert.equal(added.reachable, true);
  assert.deepEqual(added.models, ['alpha', 'beta-large']);
  assert.equal(added.needs_key, undefined);
  assert.deepEqual((await tools.provider_list({ id: 'my-server', query: 'BETA' })).models, ['beta-large']);
  assert.ok((await tools.provider_list({})).providers.some((row) => row.id === 'my-server' && row.enabled));

  const chosen = await tools.model_configure({ provider: 'my-server', model: 'alpha', use_for_new_chats: true });
  assert.deepEqual(chosen.new_chats_use, { provider: 'my-server', model: 'alpha' });
  assert.equal((await readConfigJson('default-model.json')).value, 'my-server\u001falpha');
  await assert.rejects(tools.model_configure({ provider: 'my-server', model: 'nope', use_for_new_chats: true }), /does not offer/);

  assert.equal((await tools.provider_update({ id: 'my-server', name: 'Lab', enabled: false })).updated.enabled, false);
  await assert.rejects(tools.provider_update({ id: 'my-server' }), /Nothing to change/);
  assert.deepEqual(await tools.provider_remove({ id: 'my-server' }), { removed: 'my-server' });
  await assert.rejects(tools.provider_update({ id: 'my-server', enabled: true }), /No provider/);
});

test('keys are refused as arguments and a saved key never follows a provider to another server', async () => {
  await assert.rejects(tools.provider_add({ name: 'x', base_url: origin, api_key: 'sk-secret' }), /Models → Providers/);
  setModelToolDepsForTests({ proxyModels: async () => { throw new Error('Upstream models HTTP 401'); } });
  const cloud = await tools.provider_add({ preset: 'groq' });
  assert.equal(cloud.needs_key, true);
  assert.equal(cloud.reachable, false);
  setModelToolDepsForTests();

  await updateProviderSecrets('groq', { apiKey: 'sk-saved', headerOverrides: { 'X-Extra': 'private' } });
  await assert.rejects(tools.provider_update({ id: 'groq', base_url: origin, api: 'nonsense' }), /Invalid apiKind/);
  assert.equal((await getProviderRuntime('groq')).secrets.apiKey, 'sk-saved', 'a refused edit keeps the key');
  seenKeys.length = 0;
  const moved = await tools.provider_update({ id: 'groq', base_url: origin });
  assert.equal(moved.key_removed, true);
  assert.equal(moved.updated.key_saved, false);
  assert.ok(seenKeys.length > 0 && seenKeys.every((key) => !key?.includes('sk-saved')));
  const { secrets } = await getProviderRuntime('groq');
  assert.equal(secrets.apiKey, '');
  assert.deepEqual(secrets.headerOverrides, {});

  await updateProviderSecrets('groq', { apiKey: 'sk-local' });
  await tools.provider_update({ id: 'groq', base_url: `${origin}/gateway` });
  assert.equal((await getProviderRuntime('groq')).secrets.apiKey, 'sk-local', 'a new path on the same server keeps the key');
});

test('Minnow’s own provider rows are off limits', async () => {
  await assert.rejects(tools.provider_add({ id: 'minnow-library', base_url: origin }), /reserved/);
  await assert.rejects(tools.provider_update({ id: 'llama-cpp-local', base_url: origin }), /manages this provider|No provider/);
});

test('an agent configures, starts and stops a downloaded model', async () => {
  let serves = [];
  const stopped = [];
  setModelToolDepsForTests({
    listCachedModels: async () => library,
    listServes: async () => serves,
    stopServe: async (id) => { stopped.push(id); serves = []; },
  });
  setLibraryBindingDepsForTests({
    listCachedModels: async () => library,
    findLiveLlamaCppServe: async () => null, findLiveMlxServe: async () => null, findLiveSplashServe: async () => null,
    listServes: async () => serves,
    startServe: async (body) => {
      const row = { id: 's1', runtime: 'llama-cpp', status: 'running', modelLabel: body.modelLabel, modelPath: body.modelPath, libraryId: body.libraryId };
      serves = [row];
      return row;
    },
  });

  const listed = await tools.model_list({});
  assert.deepEqual(listed.models.map((row) => [row.id, row.status, row.size_gb]), [[LIBRARY_ID, 'stopped', 2]]);

  const saved = await tools.model_configure({ model: 'acme/Tiny-GGUF', context_tokens: 32768, unload_after_minutes: 10, temperature: 0.4, use_for_new_chats: true });
  assert.deepEqual(saved.settings, { context_tokens: 32768, unload_after_minutes: 10, temperature: 0.4 });
  assert.equal((await getLaunchPrefs()).byLibraryId[LIBRARY_ID].ctx_pin, 32768);
  assert.equal((await readConfigJson('default-model.json')).value, `minnow-library\u001f${LIBRARY_ID}`);
  const cleared = await tools.model_configure({ model: LIBRARY_ID, context_tokens: null });
  assert.deepEqual(cleared.settings, { unload_after_minutes: 10, temperature: 0.4 }, 'other settings stay');
  await assert.rejects(tools.model_configure({ model: LIBRARY_ID, gpu_layers: 'all' }), /positive number/);
  await assert.rejects(tools.model_configure({ model: LIBRARY_ID }), /Nothing to change/);

  const started = await tools.model_start({ model: 'Tiny-Q4_K_M' });
  assert.deepEqual(started, { status: 'running', use: { provider: 'minnow-library', model: LIBRARY_ID } });
  assert.equal((await tools.model_list({})).models[0].status, 'running');
  assert.match((await tools.model_configure({ model: LIBRARY_ID, threads: 4 })).note, /Stop and start/);
  assert.equal((await tools.model_stop({ model: LIBRARY_ID })).status, 'stopped');
  assert.deepEqual(stopped, ['s1']);
  assert.match((await tools.model_stop({ model: LIBRARY_ID })).note, /was not running/);
  await assert.rejects(tools.model_start({ model: 'acme/Other' }), /not downloaded/);
});

test('a slow load hands the turn back', async () => {
  setModelToolDepsForTests({ listCachedModels: async () => library, startWaitMs: 5 });
  setLibraryBindingDepsForTests({ findLiveLlamaCppServe: () => new Promise(() => {}) });
  assert.equal((await tools.model_start({ model: LIBRARY_ID })).status, 'starting');
});

test('finding and downloading a model', async () => {
  let body;
  setModelToolDepsForTests({
    searchHubModels: async () => ({ results: [{ repoId: 'acme/Tiny-GGUF', format: 'gguf', paramsB: 4, sizeBytes: null, downloads: 9, toolCapable: true, gated: false }], reason: null }),
    getHubFiles: async () => ({ files: [{ filename: 'Tiny-Q4_K_M.gguf', quant: 'Q4_K_M', sizeBytes: 2 * 1024 ** 3, error: null }] }),
    startDownload: async (value) => { body = value; return { id: 'd1', repoId: value.repoId, filename: value.filename, status: 'queued', bytesReceived: 0, totalBytes: 100 }; },
  });
  assert.equal((await tools.model_search({ query: 'tiny' })).results[0].repo, 'acme/Tiny-GGUF');
  assert.deepEqual((await tools.model_search({ repo: 'acme/Tiny-GGUF' })).files, [{ file: 'Tiny-Q4_K_M.gguf', quant: 'Q4_K_M', size_gb: 2 }]);
  await assert.rejects(tools.model_search({}), /query or a repo/);
  const result = await tools.model_download({ repo: 'acme/Tiny-GGUF', file: 'Tiny-Q4_K_M.gguf' });
  assert.equal(result.download.id, 'd1');
  assert.deepEqual(body, { repoId: 'acme/Tiny-GGUF', filename: 'Tiny-Q4_K_M.gguf', format: 'gguf' });
});
