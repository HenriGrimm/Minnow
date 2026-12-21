/**
 * MLX serve lifecycle — provider registration without a spawn.
 *
 * Loading an MLX model is not a process launch: mlx_lm.server is already up and
 * hosting every model, so `startServe` only has to make sure it is running and
 * point the provider at it. Two things this asserts that regressed easily:
 * the `.gguf` file check must not fire for a directory target, and no background
 * run may be created (there is no spawn log, so a runId would strand the load
 * poller on a 404).
 */

import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, mock, test } from 'node:test';

/** Calls into the managed-server manager, so the test can assert idempotence. */
const startServerCalls = [];
const stopServerCalls = [];
let mlxInstalled = true;

mock.module('../../server/servers/manager.js', {
  namedExports: {
    startServer: async (id, backend) => {
      startServerCalls.push(backend ?? id);
      return { ok: true, alreadyRunning: startServerCalls.length > 1 };
    },
    stopServer: async (id) => {
      stopServerCalls.push(id);
      return { ok: true, wasRunning: true };
    },
    getManagedServerPort: async () => 8087,
    isManagedServerRunning: () => true,
    subscribeServerState: () => () => {},
  },
});

mock.module('../../server/servers/mlx-lm.js', {
  namedExports: {
    isMlxSupported: () => true,
    getInstallStatus: async backend => ({ installed: mlxInstalled, version: backend === 'mlx-vlm' ? '0.8.5' : '0.32.2' }),
    MLX_UNSUPPORTED_MESSAGE: 'MLX runs only on Apple Silicon Macs.',
    MLX_LM_VERSION: '0.31.3',
  },
});

const { resetMinnowHomeCache } = await import('../../server/config/home.js');
const {
  listServes,
  getServe,
  resetServesForTests,
  setServeBackgroundRunOverrideForTests,
  setMlxWarmupOverrideForTests,
  startServe,
  stopServe,
} = await import('../../server/models/serve.js');
const { listProviders } = await import('../../server/providers/store.js');

/** @type {string} */
let homeDir;
/** @type {string | undefined} */
let prevHome;
/** @type {string} */
let mlxDir;
let backgroundRuns = 0;

describe('MLX serve', () => {
  before(async () => {
    prevHome = process.env.MINNOW_HOME;
    homeDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'minnow-mlx-serve-'));
    process.env.MINNOW_HOME = homeDir;
    resetMinnowHomeCache();

    mlxDir = path.join(homeDir, 'models', 'artifacts', 'mlx-community--Qwen3-8B-4bit');
    await fsp.mkdir(mlxDir, { recursive: true });
    await fsp.writeFile(path.join(mlxDir, 'config.json'), '{"quantization":{"bits":4}}');
    await fsp.writeFile(path.join(mlxDir, 'model.safetensors'), Buffer.alloc(128));

    setServeBackgroundRunOverrideForTests(() => {
      backgroundRuns += 1;
      return { runId: 'should-never-happen' };
    });
    // mlx_lm loads weights on first request — stub the 1-token warmup POST.
    setMlxWarmupOverrideForTests(async () => {});
  });

  beforeEach(async () => {
    await resetServesForTests();
    startServerCalls.length = 0;
    stopServerCalls.length = 0;
    backgroundRuns = 0;
    mlxInstalled = true;
    // resetServesForTests clears the spawn override, so reinstate it.
    setServeBackgroundRunOverrideForTests(() => {
      backgroundRuns += 1;
      return { runId: 'should-never-happen' };
    });
    setMlxWarmupOverrideForTests(async () => {});
  });

  after(async () => {
    if (prevHome === undefined) delete process.env.MINNOW_HOME;
    else process.env.MINNOW_HOME = prevHome;
    resetMinnowHomeCache();
    await resetServesForTests();
    await fsp.rm(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  test('serves a directory target without tripping the .gguf check', async () => {
    const serve = await startServe({
      modelPath: mlxDir,
      runtime: 'mlx-lm',
      modelLabel: mlxDir,
    });

    assert.equal(serve.runtime, 'mlx-lm');
    assert.equal(serve.status, 'running');
    assert.equal(serve.modelPath, mlxDir);
    assert.equal(serve.port, 8087);
    assert.equal(serve.baseUrl, 'http://127.0.0.1:8087');
  });

  test('never creates a background run', async () => {
    await startServe({ modelPath: mlxDir, runtime: 'mlx-lm', modelLabel: mlxDir });
    // A runId would make the client poll a spawn log that does not exist.
    assert.equal(backgroundRuns, 0);
    const [serve] = await listServes();
    assert.equal(serve.runId ?? null, null);
  });

  test('registers the shared mlx-lm-local provider and enables it', async () => {
    const serve = await startServe({ modelPath: mlxDir, runtime: 'mlx-lm', modelLabel: mlxDir });
    assert.equal(serve.providerId, 'minnow-library');

    const { providers } = await listProviders();
    const provider = providers.find((p) => p.id === 'mlx-lm-local');
    assert.ok(provider, 'expected an mlx-lm-local provider row');
    assert.equal(provider.enabled, true);
    assert.equal(provider.apiKind, 'openai-v1');
    assert.equal(provider.baseUrl, 'http://127.0.0.1:8087');
  });

  test('ensures the managed server is up before registering', async () => {
    await startServe({ modelPath: mlxDir, runtime: 'mlx-lm', modelLabel: mlxDir });
    assert.deepEqual(startServerCalls, ['mlx-lm']);
  });

  test('routes Qwen4 MoE by config and switches back for ordinary MLX weights', async () => {
    const dir = path.join(homeDir, 'models', 'artifacts', 'unnamed-snapshot');
    await fsp.mkdir(dir, { recursive: true });
    await fsp.writeFile(path.join(dir, 'config.json'), JSON.stringify({ model_type: 'qwen4_moe' }));
    const first = await startServe({ modelPath: dir, runtime: 'mlx-lm' });
    assert.equal(first.mlxSettings.backend, 'mlx-vlm');
    assert.equal(first.mlxSettings.mlxLmVersion, '0.8.5');
    await startServe({ modelPath: mlxDir, runtime: 'mlx-lm' });
    assert.deepEqual(startServerCalls, ['mlx-vlm', 'mlx-lm']);
  });

  test('a second model is a request, not a restart', async () => {
    const other = path.join(homeDir, 'models', 'artifacts', 'mlx-community--Llama-3B-4bit');
    await fsp.mkdir(other, { recursive: true });
    await fsp.writeFile(path.join(other, 'config.json'), '{"quantization":{"bits":4}}');

    const first = await startServe({ modelPath: mlxDir, runtime: 'mlx-lm', modelLabel: mlxDir });
    const second = await startServe({ modelPath: other, runtime: 'mlx-lm', modelLabel: other });

    const serves = await listServes();
    const firstRow = serves.find((s) => s.id === first.id);
    assert.equal(firstRow?.status, 'stopped');

    // Same process, same provider, same port — only the model key differs.
    assert.equal(first.port, second.port);
    assert.equal(first.providerId, second.providerId);
    assert.notEqual(first.modelLabel, second.modelLabel);
    assert.equal(backgroundRuns, 0);
  });

  test('keeps the provider enabled while another MLX serve is still running', async () => {
    const other = path.join(homeDir, 'models', 'artifacts', 'mlx-community--Llama-3B-4bit');
    await fsp.mkdir(other, { recursive: true });

    const first = await startServe({ modelPath: mlxDir, runtime: 'mlx-lm', modelLabel: mlxDir });
    await startServe({ modelPath: other, runtime: 'mlx-lm', modelLabel: other });
    await stopServe(first.id);

    const { providers } = await listProviders();
    assert.equal(providers.find((p) => p.id === 'mlx-lm-local')?.enabled, true);
  });

  test('stops the managed server when the last MLX serve is ejected', async () => {
    const serve = await startServe({ modelPath: mlxDir, runtime: 'mlx-lm', modelLabel: mlxDir });
    await stopServe(serve.id);
    assert.deepEqual(stopServerCalls, ['mlx-lm']);
  });

  test('does not stop the managed server while another MLX serve is active', async () => {
    const other = path.join(homeDir, 'models', 'artifacts', 'mlx-community--Llama-3B-4bit');
    await fsp.mkdir(other, { recursive: true });

    const first = await startServe({ modelPath: mlxDir, runtime: 'mlx-lm', modelLabel: mlxDir });
    await startServe({ modelPath: other, runtime: 'mlx-lm', modelLabel: other });
    stopServerCalls.length = 0;
    await stopServe(first.id);
    assert.equal(stopServerCalls.length, 0);
  });

  test('rejects a model directory that is not there', async () => {
    await assert.rejects(
      () =>
        startServe({
          modelPath: path.join(homeDir, 'models', 'artifacts', 'nope'),
          runtime: 'mlx-lm',
          modelLabel: 'nope',
        }),
      /MLX model directory not found/,
    );
  });

  test('refuses to serve when the runtime is not installed', async () => {
    mlxInstalled = false;
    await assert.rejects(
      () => startServe({ modelPath: mlxDir, runtime: 'mlx-lm', modelLabel: mlxDir }),
      /not installed/,
    );
  });

  test('holds starting until the warmup stub returns', async () => {
    let releaseWarmup;
    const warmupGate = new Promise((resolve) => {
      releaseWarmup = resolve;
    });
    setMlxWarmupOverrideForTests(() => warmupGate);

    const pending = startServe({
      modelPath: mlxDir,
      runtime: 'mlx-lm',
      modelLabel: mlxDir,
    });

    const deadline = Date.now() + 2_000;
    let starting = null;
    while (Date.now() < deadline) {
      const rows = await listServes();
      if (rows[0]?.status === 'starting') {
        starting = rows[0];
        break;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(starting?.status, 'starting');

    releaseWarmup();
    const serve = await pending;
    assert.equal(serve.status, 'running');
    assert.equal(serve.id, starting.id);
  });

  test('warmup failure marks the row error instead of running', async () => {
    setMlxWarmupOverrideForTests(async () => {
      throw new Error('MLX model did not finish loading (HTTP 500)');
    });
    await assert.rejects(
      () => startServe({ modelPath: mlxDir, runtime: 'mlx-lm', modelLabel: mlxDir }),
      /did not finish loading/,
    );
    const [row] = await listServes();
    assert.equal(row.status, 'error');
    assert.match(row.error, /did not finish loading/);
  });

  test('async:true returns starting before warmup finishes', async () => {
    let releaseWarmup;
    const warmupGate = new Promise((resolve) => {
      releaseWarmup = resolve;
    });
    setMlxWarmupOverrideForTests(() => warmupGate);

    const serve = await startServe({
      modelPath: mlxDir,
      runtime: 'mlx-lm',
      modelLabel: mlxDir,
      libraryId: 'lib-mlx-1',
      quant: 'mlx-4bit',
      weightsGb: 4,
      async: true,
    });

    assert.equal(serve.status, 'starting');
    assert.equal(serve.libraryId, 'lib-mlx-1');
    assert.equal(serve.mlxSettings?.snapshotPath, mlxDir);
    assert.equal(serve.mlxSettings?.quant, 'mlx-4bit');
    assert.equal(serve.mlxSettings?.mlxLmVersion, '0.32.2');
    assert.equal(serve.mlxSettings?.port, 8087);
    assert.equal(serve.mlxSettings?.contextLength, null);

    const listed = await getServe(serve.id);
    assert.equal(listed?.status, 'starting');
    assert.equal(listed?.libraryId, 'lib-mlx-1');

    releaseWarmup();
    const deadline = Date.now() + 2_000;
    let running = null;
    while (Date.now() < deadline) {
      running = await getServe(serve.id);
      if (running?.status === 'running') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(running?.status, 'running');
    assert.equal(running?.id, serve.id);
    assert.equal(running?.libraryId, 'lib-mlx-1');
  });

  test('async warmup failure marks the row error without throwing to the caller', async () => {
    setMlxWarmupOverrideForTests(async () => {
      throw new Error('MLX model did not finish loading (HTTP 500)');
    });
    const serve = await startServe({
      modelPath: mlxDir,
      runtime: 'mlx-lm',
      modelLabel: mlxDir,
      libraryId: 'lib-mlx-fail',
      async: true,
    });
    assert.equal(serve.status, 'starting');

    const deadline = Date.now() + 2_000;
    let errored = null;
    while (Date.now() < deadline) {
      errored = await getServe(serve.id);
      if (errored?.status === 'error') break;
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(errored?.status, 'error');
    assert.match(errored?.error ?? '', /did not finish loading/);
  });
});
