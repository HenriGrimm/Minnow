import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const previous = process.env.MINNOW_HOME;
const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'minnow-splash-compat-'));
process.env.MINNOW_HOME = home;
const runtime = await import('../../server/models/splash/runtime.js');
const compat = await import('../../server/models/splash/compat.js');
let version = '1.9.1';
const calls = [];
runtime.setSplashRuntimeOverridesForTests({
  status: async () => ({ installed: true, supported: true, version }),
  ask: async (question) => {
    calls.push(question);
    return { supported: true, family: 'From the header', revision: question.revision ?? null };
  },
});
after(async () => {
  await compat.clearSplashCompatibility();
  runtime.setSplashRuntimeOverridesForTests();
  if (previous == null) delete process.env.MINNOW_HOME;
  else process.env.MINNOW_HOME = previous;
  await fsp.rm(home, { force: true, recursive: true });
});

test('a missing GGUF part is not cached; all parts and the runtime version invalidate a decision', async () => {
  const first = path.join(home, 'unknown-00001-of-00002.gguf');
  const second = path.join(home, 'unknown-00002-of-00002.gguf');
  await fsp.writeFile(first, 'header');
  assert.match((await compat.inspectLocalModel(first)).reason, /00002-of-00002/);
  await fsp.writeFile(second, 'second header');
  const inspect = () => compat.inspectLocalModel(first);
  const before = calls.length;
  const [a, b] = await Promise.all([inspect(), inspect()]);
  assert.deepEqual(a, b);
  assert.equal(a.family, 'From the header');
  assert.deepEqual(calls.at(-1).files, [path.basename(first), path.basename(second)]);
  await inspect();
  assert.equal(calls.length, before + 1);
  await fsp.appendFile(second, 'changed');
  await inspect();
  version = '1.9.2';
  await inspect();
  assert.equal(calls.length, before + 3);
});

test('an MLX index, shard or assistant change invalidates the corresponding check', async () => {
  const target = path.join(home, 'target');
  const draft = path.join(home, 'draft');
  for (const dir of [target, draft]) {
    await fsp.mkdir(dir);
    await fsp.writeFile(path.join(dir, 'config.json'), '{}');
    await fsp.writeFile(path.join(dir, 'model.safetensors'), 'header');
  }
  const before = calls.length;
  await compat.inspectLocalModel(target);
  await fsp.writeFile(path.join(target, 'model.safetensors.index.json'), '{}');
  await compat.inspectLocalModel(target);
  await fsp.appendFile(path.join(target, 'model.safetensors'), 'changed');
  await compat.inspectLocalModel(target);
  assert.equal(calls.length, before + 3);
  assert.equal(await compat.checkAssistantFits(target, draft), null);
  await compat.checkAssistantFits(target, draft);
  await fsp.appendFile(path.join(draft, 'config.json'), ' ');
  await compat.checkAssistantFits(target, draft);
  assert.equal(calls.length, before + 5);
});
