import '../tools/install-dom-before-imports.mts';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { modelsFetchAbort, setModelsFetchAbort } from '../../src/app-state.ts';
import { fetchModels } from '../../src/api/models.ts';
import { setStorageModeForTests } from '../../src/config/storage-mode.ts';
import { holdNoticesForSetup, resetSetupNoticeHoldsForTests } from '../../src/onboarding/notice-hold.ts';
import { invalidateProviderCache } from '../../src/providers/store.ts';
import { resetProviderReachabilityNoticesForTests } from '../../src/providers/reachability-notice.ts';
import { flushScheduledSessionSaveForTests, setSessionStateForTests } from '../../src/state/sessions.ts';
import { resetToastsForTests } from '../../src/ui/toast.ts';
import { seedMinimalSession } from '../os/dom-helpers.mts';

const SEEDED_AT = '2026-12-14T10:00:00.000Z';

/** What a fresh Minnow home lists: LM Studio enabled + default, llama.cpp off. */
function freshHomeProviders() {
  return [
    {
      id: 'llama-cpp-local', label: 'llama.cpp (local)', baseUrl: 'http://127.0.0.1:8080',
      apiKind: 'openai-v1', enabled: false, createdAt: SEEDED_AT, updatedAt: SEEDED_AT,
      hasApiKey: false, hasBearer: false,
    },
    {
      id: 'lm-studio-local', label: 'LM Studio (local)', baseUrl: 'http://localhost:1234',
      apiKind: 'lm-studio-v0', enabled: true, createdAt: SEEDED_AT, updatedAt: SEEDED_AT,
      hasApiKey: false, hasBearer: false,
    },
  ];
}

const originalFetch = globalThis.fetch;
let select: HTMLSelectElement;
let activeProviderChosen = false;
let lmStudioUp = false;

function errorToasts(): string[] {
  return [...document.querySelectorAll<HTMLElement>('.mn-toast')]
    .filter(card => card.classList.contains('mn-toast--error'))
    .map(card => card.textContent ?? '');
}

async function refreshModels(): Promise<void> {
  invalidateProviderCache();
  await fetchModels();
}

beforeEach(() => {
  resetToastsForTests();
  resetSetupNoticeHoldsForTests();
  resetProviderReachabilityNoticesForTests();
  activeProviderChosen = false;
  lmStudioUp = false;
  seedMinimalSession();
  select = document.createElement('select');
  select.id = 'modelSelect';
  document.body.append(select);
  setStorageModeForTests('server');
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url === '/api/providers') {
      return Response.json({ providers: freshHomeProviders(), activeProviderId: 'lm-studio-local', activeProviderChosen });
    }
    if (url === '/api/providers/lm-studio-local/models') {
      // The proxy answers 200 + unreachable when LM Studio is not running.
      return lmStudioUp
        ? Response.json({ data: [{ id: 'local-model', type: 'llm', state: 'not-loaded' }] })
        : Response.json({ unreachable: true, error: 'connect ECONNREFUSED 127.0.0.1:1234' });
    }
    if (url === '/api/config/default-model') return Response.json({ value: '' });
    if (url === '/api/generations/routers') return Response.json({ routers: [] });
    if (url === '/api/models/cached') return Response.json({ models: [] });
    if (url === '/api/models/serve') return Response.json({ serves: [] });
    return Response.json({ models: {}, defaults: {} });
  };
});

afterEach(() => {
  modelsFetchAbort?.abort();
  setModelsFetchAbort(null);
  setSessionStateForTests(null);
  flushScheduledSessionSaveForTests();
  setStorageModeForTests(null);
  invalidateProviderCache();
  globalThis.fetch = originalFetch;
  select.remove();
  resetToastsForTests();
  resetSetupNoticeHoldsForTests();
  resetProviderReachabilityNoticesForTests();
});

test('a fresh home with LM Studio not running raises no error card', async () => {
  await refreshModels();
  await refreshModels();
  assert.deepEqual(errorToasts(), []);
});

test('an active LM Studio the user chose is warned about once, not on every refresh', async () => {
  activeProviderChosen = true;
  await refreshModels();
  assert.equal(errorToasts().length, 1);
  assert.match(errorToasts()[0], /Cannot reach LM Studio \(local\)\. Check Models → Providers\./);
  resetToastsForTests();

  await refreshModels();
  await refreshModels();
  assert.deepEqual(errorToasts(), [], 'Nothing changed, so no second card.');

  lmStudioUp = true;
  await refreshModels();
  assert.deepEqual(errorToasts(), [], 'A reachable LM Studio raises nothing.');
  lmStudioUp = false;
  await refreshModels();
  assert.equal(errorToasts().length, 1, 'Coming back and dropping again is worth a new card.');
});

test('a chat bound to an LM Studio model is warned about even with the seeded default', async () => {
  const chat = seedMinimalSession();
  chat.providerId = 'lm-studio-local';
  chat.modelId = 'local-model';
  await refreshModels();
  assert.equal(errorToasts().length, 1);
});

test('during first-run setup the warning waits, then shows on the next check', async () => {
  activeProviderChosen = true;
  const release = holdNoticesForSetup();
  await refreshModels();
  assert.deepEqual(errorToasts(), []);
  release();
  await refreshModels();
  assert.equal(errorToasts().length, 1);
});
