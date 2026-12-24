/**
 * A llama-server the user runs themselves is asked how far it has read the
 * prompt; servers that do not name themselves llama.cpp never see the field.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { ensureMinnowLayout, resetMinnowHomeCache } from '../../server/config/home.js';
import { writeConfigJson } from '../../server/config/store.js';
import { createProvider } from '../../server/providers/store.js';
import { cachedProviderModels, invalidateProviderCatalog, peekProviderModels } from '../../server/providers/catalog-cache.js';
import { createGenerationState, deleteGenerationsForProviderShutdown } from '../../server/generations/store.js';
import { pumpUpstreamAsync } from '../../server/generations/upstream.js';
import { resetHostCooldownForTests } from '../../server/generations/host-cooldown.js';

const previousHome = process.env.MINNOW_HOME;
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'minnow-prompt-progress-'));

before(async () => {
  process.env.MINNOW_HOME = home;
  resetMinnowHomeCache();
  await ensureMinnowLayout();
  await createProvider({ id: 'own-server', label: 'Own server', baseUrl: 'http://127.0.0.1:9', apiKind: 'openai-v1' });
  await writeConfigJson('config.json', { fallbackChains: { enabled: false } });
});

after(() => {
  deleteGenerationsForProviderShutdown();
  invalidateProviderCatalog();
  // Restore, never unset: a late write must not fall through to the real home.
  if (previousHome !== undefined) process.env.MINNOW_HOME = previousHome;
  resetMinnowHomeCache();
  fs.rmSync(home, { recursive: true, force: true });
});

/** The body the provider received. */
async function sentBody(t, ownedBy, stream = true) {
  invalidateProviderCatalog();
  await cachedProviderModels('own-server', { read: async () => ({ data: [{ id: 'local', owned_by: ownedBy }] }) });
  resetHostCooldownForTests();
  let sent = null;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    sent = JSON.parse(Buffer.from(init.body).toString('utf8'));
    return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] }),
      { status: 200, headers: { 'Content-Type': 'application/json' } });
  });
  const state = createGenerationState({
    providerId: 'own-server',
    body: { model: 'local', messages: [{ role: 'user', content: 'hi' }], stream },
    candidates: [{ providerId: 'own-server', modelId: 'local' }],
  });
  await pumpUpstreamAsync({ state });
  if (state.evictTimer) clearTimeout(state.evictTimer);
  assert.equal(state.status, 'complete', state.errorMessage);
  return sent;
}

test('a streamed request to a llama-server asks for prompt progress', async (t) => {
  assert.equal((await sentBody(t, 'llamacpp')).return_progress, true);
});

test('other servers and non-streamed requests are sent unchanged', async (t) => {
  assert.equal('return_progress' in await sentBody(t, 'vllm'), false);
  assert.equal('return_progress' in await sentBody(t, 'llamacpp', false), false);
});

test('peeking never asks the provider and forgets a dropped catalog', async () => {
  invalidateProviderCatalog();
  assert.deepEqual(peekProviderModels('own-server'), []);
  await cachedProviderModels('own-server', { read: async () => [{ id: 'a' }] });
  assert.deepEqual(peekProviderModels('own-server'), [{ id: 'a' }]);
  invalidateProviderCatalog('own-server');
  assert.deepEqual(peekProviderModels('own-server'), []);
});
