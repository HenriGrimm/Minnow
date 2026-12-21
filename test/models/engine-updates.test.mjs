import assert from 'node:assert/strict';
import { test } from 'node:test';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createEngineUpdates, engineUpdateState } from '../../server/models/engine-updates.js';
import { expectedAssetNames } from '../../server/models/llama-variant.js';
import { MLX_LM_VERSION } from '../../server/servers/mlx-lm.js';
import { stageRuntime } from '../../server/servers/staged-install.js';
import { handleModelsRequest } from '../../server/models/routes.js';
import { setRequestIngress } from '../../server/network/ingress.js';

test('checks installed engines only, caches releases and keeps the existing llama.cpp variant', async () => {
  const calls = [];
  const installed = { 'llama-cpp': { version: 'b9999', variant: 'cpu' }, 'mlx-lm': { version: '0.31.3' } };
  const updates = createEngineUpdates({
    detect: async kind => installed[kind],
    fetch: async url => {
      calls.push(url);
      if (url.includes('pypi.org')) return Response.json({ info: { version: '0.99.0' } });
      return Response.json([
        { tag_name: 'v2.0.0' }, { tag_name: 'b99999', draft: true }, { tag_name: 'b99998', assets: [] },
        { tag_name: 'b99997', assets: [{ name: expectedAssetNames('cpu', 'b99997').main }] },
      ]);
    },
    install: async (kind, version, { variant }) => {
      assert.equal(variant, 'cpu');
      installed[kind].version = version;
    },
  });
  const { engines } = await updates.check();
  assert.deepEqual(engines.map(row => row.latestVersion), ['0.99.0', 'b99997']);
  assert.ok(engines.every(row => row.state === 'available'));
  await updates.check();
  assert.equal(calls.length, 2);
  await updates.check(true);
  assert.equal(calls.length, 4);
  assert.deepEqual(await updates.update('llama-cpp'), { installedVersion: 'b99997' });
  assert.equal((await updates.check()).engines[1].state, 'current');
  await assert.rejects(updates.update('llama-cpp'), /No engine update/);
});

test('MLX falls back to the tested pin offline, deduplicates upgrades and verifies the new install', async () => {
  let version = '0.31.3';
  let count = 0;
  const updates = createEngineUpdates({
    detect: async kind => kind === 'mlx-lm' ? { version } : null,
    fetch: async () => { throw new Error('offline'); },
    install: async (kind, target) => {
      assert.equal(kind, 'mlx-lm');
      assert.equal(target, MLX_LM_VERSION);
      if (++count === 1) return;
      version = target;
    },
  });
  assert.equal((await updates.check()).engines[0].state, 'available');
  await assert.rejects(updates.update('mlx-lm'), /verify/);
  const first = updates.update('mlx-lm');
  const second = updates.update('mlx-lm');
  await Promise.all([first, second]);
  assert.equal(count, 2);
  assert.deepEqual((await updates.check()).installing, []);
  assert.equal((await updates.check()).engines[0].state, 'unavailable');
  assert.equal(engineUpdateState('mlx-lm', '0.33.0', '0.32.2'), 'current');
  assert.equal(engineUpdateState('mlx-lm', '0.32.0', '0.33.0rc1'), 'unavailable');
  assert.equal(engineUpdateState('llama-cpp', 'b10000', 'b9999'), 'current');
});










test('MLX-VLM has an independent update feed and installed version', async () => {
  let version = '0.8.5';
  const updates = createEngineUpdates({
    detect: async kind => kind === 'mlx-vlm' ? { version } : null,
    fetch: async url => {
      assert.equal(url, 'https://pypi.org/pypi/mlx-vlm/json');
      return Response.json({ info: { version: '0.8.6' } });
    },
    install: async (kind, target) => { assert.equal(kind, 'mlx-vlm'); version = target; },
  });
  const { engines } = await updates.check();
  assert.deepEqual(engines.map(row => row.label), ['MLX-VLM']);
  assert.equal(engines[0].state, 'available');
  await updates.update('mlx-vlm');
  assert.equal((await updates.check()).engines[0].state, 'current');
});

test('removed engines cannot be updated', async () => {
  const updates = createEngineUpdates();
  await assert.rejects(updates.update('mtplx'), /does not manage/);
  await assert.rejects(updates.update('unknown'), /does not manage/);
});

test('engine checks and mutations require local host access', async () => {
  for (const [method, endpoint] of [['GET', 'updates'], ['POST', 'mlx-lm/update'], ['POST', 'mlx-vlm/update'], ['POST', 'llama-cpp/update']]) {
    for (const [ingress, kind] of [['tailnet', 'host'], ['loopback', 'device']]) {
      const req = { method, minnowAuth: { kind } };
      setRequestIngress(req, ingress);
      const res = { setHeader() {}, end() {} };
      assert.equal(await handleModelsRequest(req, res, '/api/models/engines/' + endpoint), true);
      assert.equal(res.statusCode, 403);
    }
  }
});

test('a failed staging step leaves a working installation untouched', async t => {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'minnow-engine-'));
  t.after(() => fsp.rm(root, { recursive: true, force: true }));
  const dest = path.join(root, 'engine');
  const write = (dir, text) => fsp.writeFile(path.join(dir, 'version'), text);
  await stageRuntime(dest, dir => write(dir, 'old'));
  await assert.rejects(stageRuntime(dest, async dir => {
    await write(dir, 'partial');
    throw new Error('verification failed');
  }), /verification failed/);
  assert.equal(await fsp.readFile(path.join(dest, 'version'), 'utf8'), 'old');
  await stageRuntime(dest, dir => write(dir, 'new'));
  assert.equal(await fsp.readFile(path.join(dest, 'version'), 'utf8'), 'new');
  assert.deepEqual(await fsp.readdir(root), ['engine']);
});
