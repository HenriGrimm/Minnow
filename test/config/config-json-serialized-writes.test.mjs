/**
 * Config files are read-modified-written as one step. Each of these updates
 * read the file, awaited, then wrote the whole object back, so two concurrent
 * settings changes kept only the last one.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { useScratchHome } from '../helpers/scratch-home.mjs';

let home;
let store;

before(async () => {
  home = useScratchHome('config-serialized');
  store = await import('../../server/config/store.js');
  const { ensureMinnowLayout } = await import('../../server/config/home.js');
  await ensureMinnowLayout();
});

after(() => home.restore());

function readJson(name) {
  return JSON.parse(fs.readFileSync(path.join(home.dir, name), 'utf8'));
}

describe('config.json read-modify-write', () => {
  test('concurrent config.json patches from different features all survive', async () => {
    const { saveSynthesisConfig } = await import('../../server/brain/synthesis-config.js');
    const { patchModelsConfig } = await import('../../server/models/models-config.js');
    const { saveMemoryConfig } = await import('../../server/memory/store.js');
    const { writeDevServerSettings } = await import('../../server/dev-server/settings.js');
    const { setActiveProviderId } = await import('../../server/providers/store.js');
    fs.mkdirSync(path.join(home.dir, 'providers', 'serialized-test'), { recursive: true });
    const workspace = path.join(home.dir, 'some-project');

    await Promise.all([
      saveSynthesisConfig({ enabled: false }),
      patchModelsConfig({ serializedMarker: 'models' }),
      saveMemoryConfig({ maxInjectCharsFull: 4321 }),
      writeDevServerSettings(workspace, { port: 4321 }),
      setActiveProviderId('serialized-test', { chosen: true }),
    ]);

    const config = readJson('config.json');
    assert.equal(config.synthesis?.enabled, false, 'synthesis change kept');
    assert.equal(config.models?.serializedMarker, 'models', 'models change kept');
    assert.equal(config.memory?.maxInjectCharsFull, 4321, 'memory change kept');
    assert.ok(
      Object.values(config.workspace?.devServerSettingsByPath ?? {}).some((row) => row?.port === 4321),
      'dev server settings kept',
    );
    assert.equal(config.activeProviderId, 'serialized-test', 'active provider kept');
  });

  test('a settings update and a concurrent feature patch both survive', async () => {
    const { updateSettings } = await import('../../server/settings/update.js');
    const { patchModelsConfig } = await import('../../server/models/models-config.js');

    const [result] = await Promise.all([
      updateSettings([{ key: 'general.toolCalls.constrained', value: true }]),
      patchModelsConfig({ alongsideSettings: 1 }),
    ]);
    assert.deepEqual(result.errors, []);
    const config = readJson('config.json');
    assert.equal(config.toolCalls?.useConstrainedDecoding, true, 'settings change kept');
    assert.equal(config.models?.alongsideSettings, 1, 'feature change kept');
  });

  test('a settings resource update and a concurrent tools.json update both survive', async () => {
    const { updateSettings } = await import('../../server/settings/update.js');
    const [result] = await Promise.all([
      updateSettings([{ key: 'integrations.tools.cache', value: false }]),
      store.updateConfigJson('tools.json', (current) => ({
        ...(current ?? {}),
        plugins: { ...(current?.plugins ?? {}), 'serialized-plugin': { enabled: true } },
      })),
    ]);
    assert.deepEqual(result.errors, []);
    const tools = readJson('tools.json');
    assert.equal(tools.toolCache?.enabled, false, 'settings change kept');
    assert.equal(tools.plugins?.['serialized-plugin']?.enabled, true, 'plugin entry kept');
  });
});

describe('updateConfigJson', () => {
  test('serializes every key, not only an allowlist', async () => {
    await store.writeConfigJson('model-reasoning-defaults.json', { counter: 0 });
    await Promise.all(Array.from({ length: 20 }, () =>
      store.updateConfigJson('model-reasoning-defaults.json', (current) => ({ counter: (current?.counter ?? 0) + 1 }))));
    assert.equal(readJson('model-reasoning-defaults.json').counter, 20);
  });

  test('CONFIG_UNCHANGED skips the write', async () => {
    await store.writeConfigJson('onboarding.json', { stamp: 1 });
    const before = fs.statSync(path.join(home.dir, 'onboarding.json')).mtimeMs;
    await new Promise((resolve) => setTimeout(resolve, 20));
    const result = await store.updateConfigJson('onboarding.json', () => store.CONFIG_UNCHANGED);
    assert.deepEqual(result, { stamp: 1 });
    assert.equal(fs.statSync(path.join(home.dir, 'onboarding.json')).mtimeMs, before);
  });

  test('a mutator that reads its own key is refused instead of deadlocking', async () => {
    const attempt = store.updateConfigJson('skills.json', async (current) => {
      await store.readConfigJson('skills.json');
      return current;
    });
    const outcome = await Promise.race([
      attempt.then(() => 'resolved', (error) => error),
      new Promise((resolve) => setTimeout(() => resolve('deadlocked'), 3000).unref()),
    ]);
    assert.ok(outcome instanceof Error, `expected a refusal, got ${String(outcome)}`);
    assert.equal(outcome.code, 'CONFIG_LOCK_REENTRY');
    // The key is free again afterwards.
    assert.ok(await store.readConfigJson('skills.json'));

    // Work a mutator starts but does not await may use the key once the update is done.
    let later;
    await store.updateConfigJson('skills.json', (current) => {
      later = new Promise((resolve) => setTimeout(resolve, 10))
        .then(() => store.readConfigJson('skills.json'));
      return current;
    });
    assert.ok(await later);
  });
});

describe('ledger', () => {
  test('config.json is only written through updateConfigJson', () => {
    const offenders = [];
    const root = path.resolve('server');
    for (const file of fs.readdirSync(root, { recursive: true })) {
      if (!String(file).endsWith('.js')) continue;
      const rel = path.join('server', String(file)).replaceAll('\\', '/');
      if (rel === 'server/config/store.js') continue;
      const text = fs.readFileSync(path.join(root, String(file)), 'utf8');
      if (/writeConfigJson\(\s*['"]config\.json['"]/.test(text)) offenders.push(rel);
    }
    assert.deepEqual(offenders, [], 'use updateConfigJson(\'config.json\', mutator) instead');
  });
});
