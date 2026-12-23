import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, beforeEach, describe, test } from 'node:test';

const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'minnow-splash-downloads-'));
const saved = { MINNOW_HOME: process.env.MINNOW_HOME, HF_HUB_CACHE: process.env.HF_HUB_CACHE };
process.env.MINNOW_HOME = home;
process.env.HF_HUB_CACHE = path.join(home, 'hub');
const assistants = await import('../../server/models/splash/assistants.js');
const { checkpointPaths, removeUnusedAssistants } = await import('../../server/models/splash/cleanup.js');
const { setUpEngine, subscribeEngineSetup } = await import('../../server/models/engine-setup.js');
const { planDownload, settleAcceleration } = await import('../../server/models/download-plan.js');

const realFetch = globalThis.fetch;
const REPO = 'org/assistant';
const REVISION = 'c'.repeat(40);
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');
let files;
let urls;
beforeEach(() => {
  assistants.resetAssistantsForTests();
  files = { 'config.json': '{}', 'model.safetensors': 'weights', 'README.md': 'docs' };
  urls = [];
  globalThis.fetch = async (url, init) => {
    urls.push(String(url));
    if (String(url).includes('/api/models/')) {
      return Response.json({ sha: REVISION, siblings: Object.entries({ ...files, 'model.safetensors': 'weights' }).map(([rfilename, text]) => ({
        rfilename, size: text.length, ...(rfilename.endsWith('.safetensors') ? { lfs: { sha256: sha(text) } } : {}),
      })) });
    }
    const name = decodeURI(String(url).split(`/resolve/${REVISION}/`)[1] ?? '');
    const headers = { 'content-length': String(files[name].length) };
    return new Response(init?.method === 'HEAD' ? null : files[name], { headers });
  };
});
afterEach(async () => {
  globalThis.fetch = realFetch;
  await fsp.rm(assistants.getAssistantsRoot(), { recursive: true, force: true });
});
after(async () => {
  for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  await fsp.rm(home, { recursive: true, force: true });
});

describe('assistants', () => {
  test('are downloaded at one commit, without documentation, and found again offline', async () => {
    const seen = [];
    const installed = await assistants.ensureAssistant(REPO, { onProgress: (done, total) => seen.push([done, total]) });
    assert.equal(installed.revision, REVISION);
    assert.ok(urls.filter((url) => url.includes('/resolve/')).every((url) => url.includes(REVISION)));
    assert.deepEqual((await fsp.readdir(installed.dir)).sort(), ['assistant.json', 'config.json', 'model.safetensors']);
    assert.deepEqual(seen.at(-1), [9, 9]);
    globalThis.fetch = () => assert.fail('offline');
    assert.equal((await assistants.ensureAssistant(REPO)).dir, installed.dir);
  });

  test('models of one family share one download', async () => {
    const [a, b] = await Promise.all([assistants.ensureAssistant(REPO), assistants.ensureAssistant(REPO)]);
    assert.equal(a.dir, b.dir);
    assert.equal(urls.filter((url) => url.endsWith('model.safetensors')).length, 1);
  });

  test('weights that do not match their checksum are refused', async () => {
    files['model.safetensors'] = 'tampers';
    await assert.rejects(assistants.ensureAssistant(REPO));
    assert.equal(await assistants.findInstalledAssistant(REPO), null);
  });

  test('a truncated file makes the assistant missing, and a new download repairs it', async () => {
    const { dir } = await assistants.ensureAssistant(REPO);
    await fsp.writeFile(path.join(dir, 'model.safetensors'), 'w');
    assert.equal(await assistants.findInstalledAssistant(REPO), null);
    assert.ok(await assistants.ensureAssistant(REPO));
  });

  test('one is deleted when no model needs it, and kept while anything is uncertain', async () => {
    const mlx = { repo_id: 'org/glimmer', mlx_root: '/hub/glimmer', path: '/hub' };
    const deps = (changes = {}) => ({
      status: async () => ({ installed: true }), models: async () => ({ models: [mlx] }), serves: async () => [], downloads: async () => [],
      inspect: async () => ({ supported: true, facts: { draft_repo: REPO } }), ...changes,
    });
    await assistants.ensureAssistant(REPO);
    assert.deepEqual((await removeUnusedAssistants(deps())).removed, []);
    const none = { models: async () => ({ models: [] }) };
    assert.deepEqual((await removeUnusedAssistants(deps({ ...none, downloads: async () => [{ status: 'running' }] }))).removed, []);
    assert.deepEqual((await removeUnusedAssistants(deps({ ...none, serves: async () => [{ runtime: 'splash', status: 'running', splashSettings: { assistant: REPO } }] }))).removed, []);
    assert.deepEqual((await removeUnusedAssistants(deps({ inspect: async () => { throw new Error('unreadable'); } }))).removed, []);
    assert.deepEqual((await removeUnusedAssistants(deps(none))).removed, [REPO]);
    assert.equal(await assistants.findInstalledAssistant(REPO), null);
  });

  test('cleanup looks at downloaded, hub and MLX models, and skips projectors and partial ones', () => {
    assert.deepEqual(checkpointPaths([
      { repo_id: 'a/b', status: 'downloaded', path: '/d', gguf_files: [{ role: 'model', rel_path: 'q/x.gguf' }, { role: 'projector', rel_path: 'mmproj.gguf' }] },
      { repo_id: 'c/d', path: '/hub', gguf_files: [{ role: 'model', rel_path: 'rev/y.gguf' }] },
      { repo_id: 'e/f', mlx_root: '/m' }, { repo_id: 'g/h', has_incomplete: true, mlx_root: '/n' },
    ]), [path.join('/d', 'q', 'x.gguf'), path.join('/hub', 'models--c--d', 'snapshots', 'rev', 'y.gguf'), '/m']);
  });
});

describe('engine setup', () => {
  const runtimePart = { kind: 'runtime', engine: 'splash', label: 'Splash runtime', bytes: 10 };
  const assistantPart = { kind: 'assistant', engine: 'splash', label: 'assistant', bytes: 20, repo: REPO };
  function world() {
    const have = new Set();
    const calls = [];
    return {
      calls, have,
      resolve: async () => ({ ready: have.has('runtime') && have.has('assistant'), missing: have.has('runtime') ? (have.has('assistant') ? [] : [assistantPart]) : [runtimePart], offer: null }),
      installSplash: async () => { calls.push('splash'); have.add('runtime'); }, ensureAssistant: async (repo) => { calls.push(repo); have.add('assistant'); },
      ensureLlama: async () => { calls.push('llama'); }, installMlx: async () => { calls.push('mlx'); },
    };
  }

  test('installs what was agreed to and stops to ask about the rest', async () => {
    const deps = world();
    const first = await setUpEngine({ modelPath: '/m1' }, ['splash'], deps);
    assert.deepEqual(deps.calls, ['splash']);
    assert.deepEqual(first.missing, [assistantPart]);
    assert.equal((await setUpEngine({ modelPath: '/m1' }, ['assistant'], deps)).ready, true);
  });

  test('installs nothing without agreement', async () => {
    const deps = world();
    await setUpEngine({ modelPath: '/m2' }, [], deps);
    assert.deepEqual(deps.calls, []);
  });

  test('reports a failure and can be tried again', async () => {
    const deps = world();
    const phases = [];
    const stop = subscribeEngineSetup((job) => phases.push(job.phase));
    await assert.rejects(setUpEngine({ modelPath: '/m3' }, ['splash'], { ...deps, installSplash: async () => { throw new Error('offline'); } }), /offline/);
    stop();
    assert.equal(phases.at(-1), 'failed');
    await setUpEngine({ modelPath: '/m3' }, ['splash', 'assistant'], deps);
    assert.deepEqual(deps.calls, ['splash', REPO]);
  });
});

describe('download plan', () => {
  const answer = { supported: true, family: 'Glimmer', vision: true, weight_bytes: { original: 1000 }, memory_budget_bytes: 1e12, facts: { draft_repo: REPO } };
  const plan = (changes = {}, input = {}) => planDownload({ repoId: 'org/model', filename: 'm-Q4_K_M.gguf', ...input }, {
    list: async () => [{ path: 'm-Q4_K_M.gguf', size: 1000 }, { path: 'model.safetensors', size: 900 }], freeBytes: async () => 1e12, defaultEngine: async () => 'auto',
    splashStatus: async () => ({ supported: true, installed: true, downloadBytes: 50 }), inspect: async () => answer, assistant: async () => null, describeAssistant: async () => ({ sizeBytes: 200 }),
    ggufMeta: async () => ({}), config: async () => ({}), llama: async () => ({ path: '/l', engineId: 'upstream' }), llamaInstallable: () => true, mlxSupported: () => true, mlxStatus: async () => ({ installed: false }), ...changes,
  });

  test('adds the assistant to the total, once', async () => {
    const out = await plan();
    assert.deepEqual([out.engine, out.compatibility, out.modelBytes, out.assistantBytes, out.runtimeBytes, out.totalBytes], ['splash', 'verified', 1000, 200, 0, 1200]);
    assert.equal((await plan({ assistant: async () => ({ sizeBytes: 200 }) })).totalBytes, 1000);
  });

  test('a refused GGUF plans for llama.cpp, and a refused MLX model for MLX, asked for later', async () => {
    const inspect = async () => ({ supported: false, reason: 'unsupported' });
    const gguf = await plan({ inspect });
    assert.deepEqual([gguf.engine, gguf.assistantBytes, gguf.totalBytes], ['llama-cpp', 0, 1000]);
    const mlx = await plan({ inspect }, { format: 'mlx', filename: undefined });
    assert.equal(mlx.engine, 'mlx-lm');
    assert.match(mlx.note, /asks before/);
  });

  test('respects a chosen engine and a Mac Splash does not run on', async () => {
    assert.equal((await plan({ defaultEngine: async () => 'llama-cpp' })).engine, 'llama-cpp');
    assert.equal((await plan({ splashStatus: async () => ({ supported: false, reason: 'M1' }) })).engine, 'llama-cpp');
  });

  test('an unreadable repository is not a refusal of the download', async () => {
    const out = await plan({ inspect: async () => { throw new Error('offline'); } });
    assert.equal(out.engine, 'llama-cpp');
    assert.match(out.reason, /could not check/);
  });

  test('the real check decides before the weights', async () => {
    assert.equal((await settleAcceleration({ repoId: 'a/b' }, { inspect: async () => answer })).assistantRepo, REPO);
    assert.equal((await settleAcceleration({ repoId: 'a/b' }, { inspect: async () => ({ supported: false, reason: 'no' }) })).assistantRepo, null);
    assert.equal((await settleAcceleration({ repoId: 'a/b', projector: 'mmproj.gguf' }, { inspect: async () => ({ ...answer, vision: false }) })).assistantRepo, null);
  });
});
