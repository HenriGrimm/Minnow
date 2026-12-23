/**
 * Prove startServe reads the GGUF header for llama-cpp and threads it into
 * buildLlamaServerArgs. mock.module wraps both modules so we can inspect the
 * call without changing serve-async.test.mjs (which uses a 4-byte GGUF stub).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, mock, test } from 'node:test';

/** Paths readGgufMetadata was asked to parse. */
const ggufReads = [];
/** Distinctive header object startServe must pass through unchanged. */
const FAKE_GGUF_META = {
  arch: 'llama',
  nLayers: 80,
  nKvHeads: 8,
  headDim: 128,
  nEmbd: 4096,
  nVocab: 128256,
};
const QWEN4_GGUF_META = {
  arch: 'qwen4exp',
  tokenizerPre: 'qwen4',
  splitCount: 2,
  nLayers: 41,
  nKvHeads: 2,
  headDim: 256,
  nEmbd: 2048,
  nVocab: 248320,
  trainCtx: 1048576,
  layerBytes: 110,
  fixedBytes: 10,
};

const ggufMetadata = await import('../../server/models/gguf-metadata.js');

mock.module('../../server/models/gguf-metadata.js', {
  namedExports: {
    ...ggufMetadata,
    readGgufMetadata: async (filePath) => {
      ggufReads.push(filePath);
      // A PLE-only shard holds just per_layer_token_embd, which the reader reports as host-resident.
      if (path.basename(filePath).includes('-00002-of-')) return { layerBytes: 0, fixedBytes: 0, hostResidentBytes: 240, pleOnly: true };
      if (filePath.endsWith('.gguf_file')) return { layerBytes: 0, fixedBytes: 0, hostResidentBytes: 500, fileSizeBytes: 512, pleOnly: true };
      return path.basename(filePath).startsWith('Qwen4-') ? QWEN4_GGUF_META : FAKE_GGUF_META;
    },
  },
});

const llamaArgs = await import('../../server/models/llama-args.js');
/** Last opts object startServe handed to buildLlamaServerArgs. */
let lastBuildOpts = null;

mock.module('../../server/models/llama-args.js', {
  namedExports: {
    getLlamaCppConfigPath: llamaArgs.getLlamaCppConfigPath,
    readLlamaCppConfig: llamaArgs.readLlamaCppConfig,
    writeLlamaCppConfig: llamaArgs.writeLlamaCppConfig,
    buildLlamaServerLaunch: (opts) => {
      lastBuildOpts = opts;
      return llamaArgs.buildLlamaServerLaunch(opts);
    },
    buildLlamaServerArgs: (opts) => {
      lastBuildOpts = opts;
      return llamaArgs.buildLlamaServerArgs(opts);
    },
    warnIfReasoningBudgetCliFlag: llamaArgs.warnIfReasoningBudgetCliFlag,
    findSiblingMmproj: llamaArgs.findSiblingMmproj,
    buildLlamaServerSpawnEnv: llamaArgs.buildLlamaServerSpawnEnv,
  },
});

const llamaRuntime = await import('../../server/models/llama-runtime.js');
// This suite is about llama.cpp's launch plan. Which engine runs a file is engine-resolver's test.
mock.module('../../server/models/engine-resolver.js', {
  namedExports: {
    ...await import('../../server/models/engine-resolver.js'),
    resolveEngineForStart: async () => ({ engine: 'llama-cpp', reason: '' }),
    resolveEngine: async () => ({ engine: 'llama-cpp', ready: true, missing: [] }),
  },
});
/** Installed variant the runtime reports; a CUDA build turns on the free-VRAM probe. */
let installedVariant = null;
/** Calls startServe made to measure free GPU memory. */
let freeMemoryProbes = 0;

mock.module('../../server/models/llama-runtime.js', {
  namedExports: {
    ...llamaRuntime,
    getInstalledLlamaVariant: async () => installedVariant ?? llamaRuntime.getInstalledLlamaVariant(),
    listLlamaGpuDevices: async () => [],
    readLlamaGpuFreeMemory: async () => {
      freeMemoryProbes += 1;
      return installedVariant ? [{ id: 'CUDA0', totalMiB: 24563, freeMiB: 22528 }] : [];
    },
  },
});

const { resetMinnowHomeCache } = await import('../../server/config/home.js');
const {
  resetServesForTests,
  setServeBackgroundRunOverrideForTests,
  setServeHealthOverrideForTests,
  setServePidAliveOverrideForTests,
  startServe,
  stopServe,
} = await import('../../server/models/serve.js');

describe('startServe GGUF metadata', () => {
  /** @type {string} */
  let homeDir;
  /** @type {string} */
  let modelPath;

  before(async () => {
    homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-serve-gguf-'));
    process.env.MINNOW_HOME = homeDir;
    resetMinnowHomeCache();
    await resetServesForTests();

    modelPath = path.join(homeDir, 'test-model.gguf');
    await fs.writeFile(modelPath, 'GGUF');

    const managedRoot = path.join(homeDir, 'models-runtime', 'llama-cpp');
    await fs.mkdir(managedRoot, { recursive: true });
    const binName = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
    await fs.writeFile(path.join(managedRoot, binName), '');
    await fs.writeFile(
      path.join(managedRoot, 'meta.json'),
      `${JSON.stringify({ variant: 'cpu', version: 'test', path: path.join(managedRoot, binName) })}\n`,
    );

    setServeBackgroundRunOverrideForTests(async () => ({ runId: 'test-run', pid: 12345 }));
    setServeHealthOverrideForTests(async () => true);
    // The fake pid 12345 must never depend on the machine: Windows drops a
    // pid's low two bits, so a live pid 12344 would make it look alive.
    setServePidAliveOverrideForTests(() => false);
  });

  after(async () => {
    delete process.env.MINNOW_HOME;
    resetMinnowHomeCache();
    await resetServesForTests();
    await fs.rm(homeDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  test('llama-cpp startServe reads GGUF metadata and passes it to buildLlamaServerArgs', async () => {
    ggufReads.length = 0;
    lastBuildOpts = null;

    const serve = await startServe({
      modelPath,
      runtime: 'llama-cpp',
      async: true,
    });
    assert.equal(serve.status, 'starting');

    assert.deepEqual(ggufReads, [modelPath]);
    assert.ok(lastBuildOpts);
    assert.equal(lastBuildOpts.ggufMeta, FAKE_GGUF_META);

    await stopServe(serve.id);
  });

  test('Qwen4 launches from shard one with both shards accounted for and an optional projector', async () => {
    const modelDir = path.join(homeDir, 'UD-IQ4_XS');
    await fs.mkdir(modelDir);
    const prefix = 'Qwen4-35B-A3B-UD-IQ4_XS';
    const shard = path.join(modelDir, `${prefix}-00001-of-00002.gguf`);
    const engram = path.join(modelDir, `${prefix}-00002-of-00002.gguf`);
    const projector = path.join(modelDir, 'mmproj-F16.gguf');
    await fs.writeFile(shard, Buffer.alloc(128));
    await assert.rejects(startServe({ modelPath: shard }), /Split GGUF is missing/);
    await fs.writeFile(engram, Buffer.alloc(256));
    await fs.writeFile(projector, Buffer.alloc(64));

    const serve = await startServe({ modelPath: shard, async: true, weightsGb: 128 / 1024 ** 3 });
    assert.equal(serve.status, 'starting');
    assert.equal(lastBuildOpts.modelPath, shard);
    assert.equal(lastBuildOpts.weightsBytes, 384);
    assert.equal(lastBuildOpts.mmprojPath, projector);
    assert.deepEqual(lastBuildOpts.ggufMeta, {
      ...QWEN4_GGUF_META,
      hostResidentBytes: 240,
      expertBytes: 0,
      tokenEmbdBytes: 0,
      outputBytes: 0,
    });
    await stopServe(serve.id);
  });

  test('Unsloth Qwen4 finds the projector at the snapshot root for a hash-bearing library id', async () => {
    // HF cache layout: snapshots/<sha>/UD-IQ4_XS/<shards>, with mmproj-F16.gguf at <sha>/.
    const sha = '85a51187d937d87d799be9a10fa30732ee31432c';
    const snapshot = path.join(homeDir, 'snapshots', sha);
    const quantDir = path.join(snapshot, 'UD-IQ4_XS');
    await fs.mkdir(quantDir, { recursive: true });
    const prefix = 'Qwen4-35B-A3B-UD-IQ4_XS';
    const shard = path.join(quantDir, `${prefix}-00001-of-00002.gguf`);
    await fs.writeFile(shard, Buffer.alloc(128));
    await fs.writeFile(path.join(quantDir, `${prefix}-00002-of-00002.gguf`), Buffer.alloc(256));
    const projector = path.join(snapshot, 'mmproj-F16.gguf');
    await fs.writeFile(projector, Buffer.alloc(96));

    const libraryId = `gguf:unsloth/Qwen4-35B-A3B-GGUF:${sha}/UD-IQ4_XS/${prefix}-00001-of-00002.gguf`;
    const serve = await startServe({ modelPath: shard, libraryId, async: true });
    assert.equal(lastBuildOpts.mmprojPath, projector);
    assert.equal(lastBuildOpts.mmprojBytes, 96);
    assert.ok(serve.llamaSettings);
    await stopServe(serve.id);

    // Without the Unsloth id the root projector stays unattached: it may belong to another model.
    const other = await startServe({ modelPath: shard, libraryId: `gguf:someone/other:${sha}/UD-IQ4_XS/x.gguf`, async: true });
    assert.equal(lastBuildOpts.mmprojPath, undefined);
    assert.equal(lastBuildOpts.mmprojBytes, 0);
    await stopServe(other.id);
  });

  test('Qwen4 budgets an explicit n-gram table in place of the default shard', async () => {
    const shard = path.join(homeDir, 'Qwen4-alt-00001-of-00002.gguf');
    const table = path.join(homeDir, 'Qwen4-engram-Q8_0.gguf_file');
    await fs.writeFile(shard, Buffer.alloc(128));
    await fs.writeFile(table, Buffer.alloc(512));
    const serve = await startServe({ modelPath: shard, async: true, llama: { extra_args: ['--ple', table] } });
    assert.equal(lastBuildOpts.weightsBytes, 640);
    assert.equal(lastBuildOpts.ggufMeta.fixedBytes, 10);
    assert.equal(lastBuildOpts.ggufMeta.hostResidentBytes, 500);
    await stopServe(serve.id);
  });

  test('empty llama settings store planned auto llamaSettings without 999', async () => {
    const serve = await startServe({
      modelPath,
      runtime: 'llama-cpp',
      async: true,
    });
    assert.ok(serve.llamaSettings);
    assert.equal(serve.llamaSettings.fit_mode, 'auto');
    assert.notEqual(serve.llamaSettings.n_gpu_layers, 999);
    assert.ok(serve.llamaSettings.ctx != null);
    await stopServe(serve.id);
  });

  test('a Load that sends a cached hardware snapshot still plans against free VRAM', async () => {
    // The Models app posts its hardware snapshot, which knows total VRAM only. Skipping the
    // probe sized Qwen4 for the whole card, so --fit spilled experts and decode fell ~15%.
    installedVariant = 'cuda-13';
    freeMemoryProbes = 0;
    try {
      const serve = await startServe({
        modelPath,
        runtime: 'llama-cpp',
        async: true,
        hardware: { gpuVramGb: 24, availableRamGb: 47, totalRamGb: 64, backend: 'cuda', hasGpu: true },
      });
      assert.equal(freeMemoryProbes, 1);
      assert.equal(lastBuildOpts.hardware.freeVramGb, 22);
      await stopServe(serve.id);

      freeMemoryProbes = 0;
      const measured = await startServe({
        modelPath,
        runtime: 'llama-cpp',
        async: true,
        hardware: { gpuVramGb: 24, freeVramGb: 20, availableRamGb: 47, totalRamGb: 64, backend: 'cuda', hasGpu: true },
      });
      assert.equal(freeMemoryProbes, 0, 'a caller that measured free VRAM is trusted');
      assert.equal(lastBuildOpts.hardware.freeVramGb, 20);
      await stopServe(measured.id);
    } finally {
      installedVariant = null;
    }
  });

  test('manual over-budget startServe appends a fit planner warning to the serve log', async () => {
    const serve = await startServe({
      modelPath,
      runtime: 'llama-cpp',
      async: true,
      weightsGb: 5,
      paramsB: 8,
      hardware: { gpuVramGb: 0, availableRamGb: 8, totalRamGb: 8, backend: 'cpu' },
      llama: { fit_mode: 'manual', ctx: 128000, cache_type: 'f16' },
    });
    assert.equal(serve.llamaSettings.fit_mode, 'manual');
    assert.equal(serve.llamaSettings.ctx, 128000);

    const logPath = path.join(homeDir, 'logs', 'models', `${serve.runId}.log`);
    const text = await fs.readFile(logPath, 'utf8');
    assert.match(text, /fit planner/);
    assert.match(text, /warning: you overrode the fit planner/);
    await stopServe(serve.id);
  });
});
