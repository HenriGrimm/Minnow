import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';

const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'minnow-splash-serve-'));
const previousHome = process.env.MINNOW_HOME;
process.env.MINNOW_HOME = home;
const { diagnoseSplashFailure, SPLASH_GRACEFUL_STOP, startSplashServe } = await import('../../server/models/splash/serve.js');
after(async () => {
  if (previousHome === undefined) delete process.env.MINNOW_HOME; else process.env.MINNOW_HOME = previousHome;
  await fsp.rm(home, { recursive: true, force: true });
});

const answer = {
  supported: true, family: 'Muse-Glimmer-1.5-30B', format: 'gguf', vision: true, projector: '/m/mmproj.gguf', weight_bytes: { original: 1e9 }, memory_budget_bytes: 1e11,
  facts: { draft_repo: 'org/assistant', kv_formats: ['bf16', 'int8'], unusable: [], max_context_tokens: 262144, context_tokens: 262144, vision: true },
};
let deps;
let log;
beforeEach(() => {
  log = [];
  let port = 5000;
  deps = {
    rows: [], commit: async (event) => { log.push(event); }, findPort: async () => port++, admit: async () => { log.push('admit'); },
    createRun: async (run) => { log.push('spawn'); deps.run = run; return { runId: `r${log.length}`, pid: 42 }; }, getRun: () => ({}), readLogTail: async () => '',
    stopRun: async () => { log.push('stop'); }, stopRequested: () => false, upsert: async (provider) => { deps.provider = provider; }, watch: () => { log.push('watch'); },
    runtime: async () => ({ version: '1.9.1', root: '/splash', contract: {} }), inspect: async () => answer,
    checkAssistant: async () => null,
    assistant: async () => ({ repo: 'org/assistant', dir: '/a', revision: 'abc', sizeBytes: 1e8 }),
    wait: async () => ({ ok: true }), models: async (baseUrl) => ({ id: 'served-name', context: 98304, vision: true, efforts: ['low'], baseUrl }), status: async () => null,
  };
});
const start = (body = {}) => startSplashServe({ modelPath: '/m/Glimmer-Q8_0.gguf', ...body }, deps);

describe('start', () => {
  test('makes room, spawns under supervision, waits, then registers the provider', async () => {
    const row = await start();
    assert.deepEqual(log, ['admit', 'splash-starting', 'spawn', 'splash-spawned', 'watch', 'splash-running']);
    assert.equal(row.status, 'running');
    assert.deepEqual(deps.run.gracefulStop, SPLASH_GRACEFUL_STOP);
    assert.ok(deps.run.args.includes(path.join('/splash', 'install', 'launcher.py')));
    assert.equal(deps.run.env.HF_HUB_OFFLINE, '1');
    assert.equal(deps.provider.id, 'splash-local');
  });

  test('takes the model id and context the server reports', async () => {
    const row = await start();
    assert.equal(row.modelLabel, 'served-name');
    assert.equal(row.splashSettings.context, 98304);
    assert.deepEqual(row.splashSettings.reasoning.efforts, ['low']);
  });

  test('never loads the same checkpoint twice', async () => {
    const first = await start();
    assert.equal(await start(), first);
    assert.equal(log.filter((event) => event === 'spawn').length, 1);
  });

  test('refuses before spawning when the model or its assistant is not usable', async () => {
    deps.inspect = async () => ({ supported: false, reason: 'unsupported architecture' });
    await assert.rejects(start(), { code: 'unsupported_model' });
    deps.inspect = async () => answer;
    deps.assistant = async () => null;
    await assert.rejects(start(), { code: 'assistant_missing' });
    assert.deepEqual(log, []);
  });

  test('a mismatched draft is rejected before admission', async () => {
    deps.checkAssistant = async () => 'hidden size mismatch';
    await assert.rejects(start(), { code: 'assistant_incompatible' });
    assert.deepEqual(log, []);
  });

  test('takes another port once when its own was taken', async () => {
    let tries = 0;
    deps.wait = async () => (tries++ ? { ok: true } : { ok: false, logTail: 'error: cannot bind 127.0.0.1:5000', exitCode: 1 });
    const row = await start();
    assert.equal(row.port, 5001);
    assert.equal(row.status, 'running');
  });

  test('a failed start leaves a row that explains it, and stops the process', async () => {
    deps.wait = async () => ({ ok: false, logTail: 'error: not enough free memory', exitCode: 1 });
    await assert.rejects(start(), /Not enough free memory/);
    assert.equal(deps.rows[0].status, 'error');
    assert.equal(deps.rows[0].failure.code, 'oom_vram');
    assert.ok(log.includes('stop'));
  });

  test('ejecting during a load does not bring the model back', async () => {
    deps.wait = async () => { deps.rows[0].status = 'stopped'; return { ok: true }; };
    const row = await start();
    assert.equal(row.status, 'stopped');
    assert.equal(deps.provider, undefined);
  });

  test('a malformed model catalog fails the load and releases the process', async () => {
    deps.models = async () => ({ id: '' });
    await assert.rejects(start(), /model id/);
    assert.equal(deps.rows[0].status, 'error');
    assert.ok(log.includes('stop'));
    assert.equal(deps.provider, undefined);
  });

  test('vision off loads text only', async () => {
    await start({ splash: { vision: false } });
    assert.ok(deps.run.args.includes('--language-only'));
    assert.ok(!deps.run.args.includes('--mmproj'));
  });
});

test('failures are told apart', () => {
  const code = (text) => diagnoseSplashFailure(text, 1).code;
  assert.equal(code('error: Address already in use'), 'port_conflict');
  assert.equal(code('ModuleNotFoundError: No module named server'), 'runtime_damaged');
  assert.equal(code('error: unsupported tensor layout'), 'unsupported_model');
  assert.equal(diagnoseSplashFailure('error: unsupported tensor layout').retryable, false);
  assert.equal(code(''), 'unknown');
});
