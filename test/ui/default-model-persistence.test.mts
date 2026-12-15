import '../tools/install-dom-before-imports.mts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setStorageModeForTests } from '../../src/config/storage-mode.ts';
import { loadDefaultModelValue, persistDefaultModelValue, readPersistedDefaultModelValue, resolveDefaultModelSelectValue, applyDefaultModelToChat } from '../../src/ui/default-model.ts';

test('disk preference wins over origin cache and remains bound without catalog options', async () => {
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: window.localStorage });
  const original = globalThis.fetch;
  let value: string | null = 'host\u001fsaved';
  setStorageModeForTests('server');
  globalThis.fetch = (async (_url, init) => {
    if (init?.method === 'PUT') value = JSON.parse(String(init.body)).value;
    return Response.json({ value });
  }) as typeof fetch;
  try {
    localStorage.setItem('minnow-default-model-select', 'stale-origin-model');
    await loadDefaultModelValue();
    assert.equal(readPersistedDefaultModelValue(), value);
    assert.equal(resolveDefaultModelSelectValue(['other-model']), value);
    const chat: { modelId?: string; providerId?: string } = {};
    applyDefaultModelToChat(chat);
    assert.deepEqual(chat, { providerId: 'host', modelId: 'saved' });
    await Promise.all([persistDefaultModelValue('host\u001ffirst'), persistDefaultModelValue('host\u001flast')]);
    assert.equal(value, 'host\u001flast');
    localStorage.clear();
    await loadDefaultModelValue();
    assert.equal(readPersistedDefaultModelValue(), 'host\u001flast');
  } finally {
    globalThis.fetch = original;
    setStorageModeForTests(null);
    localStorage.clear();
  }
});

test('a new home adopts the browser’s cached default only when this home has that provider turned on', async () => {
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: window.localStorage });
  const { invalidateProviderCache } = await import('../../src/providers/store.ts');
  const original = globalThis.fetch;
  const puts: string[] = [];
  setStorageModeForTests('server');
  globalThis.fetch = (async (url, init) => {
    if (String(url) === '/api/providers') return Response.json({ activeProviderId: 'lm-studio', providers: [
      { id: 'lm-studio', label: 'LM Studio', baseUrl: '', apiKind: 'openai-v1', enabled: true },
      { id: 'claude-code-cli', label: 'Claude Code', baseUrl: '', apiKind: 'agent-cli-v1', enabled: false },
    ] });
    if (init?.method === 'PUT') { puts.push(JSON.parse(String(init.body)).value); return Response.json({ revision: 1 }); }
    return Response.json({ value: null, revision: 0 });
  }) as typeof fetch;
  try {
    // Another home on this origin chose a subscription this home has not turned on.
    invalidateProviderCache();
    localStorage.setItem('minnow-default-model-select', 'claude-code-cli\u001fclaude-sonnet-5-5');
    await loadDefaultModelValue();
    assert.equal(readPersistedDefaultModelValue(), '');
    assert.equal(localStorage.getItem('minnow-default-model-select'), null);
    assert.deepEqual(puts, []);

    invalidateProviderCache();
    localStorage.setItem('minnow-default-model-select', 'lm-studio\u001fqwen3-8b');
    await loadDefaultModelValue();
    assert.equal(readPersistedDefaultModelValue(), 'lm-studio\u001fqwen3-8b');
    assert.deepEqual(puts, ['lm-studio\u001fqwen3-8b']);
  } finally {
    globalThis.fetch = original;
    setStorageModeForTests(null);
    localStorage.clear();
  }
});
