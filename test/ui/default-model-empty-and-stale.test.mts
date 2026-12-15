import '../tools/install-dom-before-imports.mts';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { fetchModels } from '../../src/api/models.ts';
import { setStorageModeForTests } from '../../src/config/storage-mode.ts';
import { invalidateProviderCache } from '../../src/providers/store.ts';
import { mountComposerModelTrigger, syncComposerModelTriggers } from '../../src/ui/composer-model-trigger.ts';
import { seedMinimalSession } from '../os/dom-helpers.mts';

Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: window.localStorage });
const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  setStorageModeForTests(null);
  localStorage.clear();
  document.body.replaceChildren();
});

function mount() {
  seedMinimalSession();
  const select = document.createElement('select');
  select.id = 'modelSelect';
  const anchor = document.createElement('div');
  document.body.append(select, anchor);
  mountComposerModelTrigger(anchor, 'desktop');
  return { select, label: () => anchor.querySelector('.composer-model-trigger__label')!.textContent };
}

function serve(defaultValue: string | null) {
  invalidateProviderCache();
  setStorageModeForTests('server');
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    switch (String(input)) {
      case '/api/config/default-model': return init?.method === 'PUT' ? Response.json({ revision: 1 }) : Response.json({ value: defaultValue, revision: 0 });
      case '/api/providers': return Response.json({ providers: [
        { id: 'other', label: 'Other', baseUrl: 'https://other.invalid', apiKind: 'openai-v1', enabled: true },
      ] });
      case '/api/providers/other/models': return Response.json({ data: [{ id: 'other-model' }] });
      case '/api/generations/routers': return Response.json({ routers: [] });
      case '/api/models/cached': return Response.json({ models: [] });
      case '/api/models/serve': return Response.json({ serves: [] });
      default: return Response.json({ models: {}, defaults: {} });
    }
  }) as typeof fetch;
}

test('a home with no default asks the user to choose a model', async () => {
  // A default cached by another home on this origin is not this home's choice.
  localStorage.setItem('minnow-default-model-select', 'claude-code-cli\u001fclaude-sonnet-5-5');
  serve(null);
  const { select, label } = mount();
  await fetchModels();
  syncComposerModelTriggers();
  assert.equal(select.value, '');
  assert.equal([...select.options].some(option => /unavailable|not connected/.test(option.text)), false);
  assert.equal(label(), 'Choose a model');
});

test('a default whose provider is not connected keeps a readable name', async () => {
  serve('claude-code-cli\u001fclaude-sonnet-5-5');
  const { select } = mount();
  await fetchModels();
  assert.equal(select.value, 'claude-code-cli\u001fclaude-sonnet-5-5');
  assert.equal(select.selectedOptions[0].text, 'Claude Sonnet 5.5 · not connected');
});
