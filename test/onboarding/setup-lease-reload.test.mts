/**
 * Setup holds a 30 s lease so a second window cannot open it too. A reload of
 * the window that holds it, or a window that waited for a crashed holder, must
 * still get setup back.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { Window } from 'happy-dom';
import { installHappyDomGlobals } from '../os/dom-helpers.mts';
import { resetMinnowHomeCache } from '../../server/config/home.js';
import { readConfigJson } from '../../server/config/store.js';
import { updateOnboarding } from '../../server/config/onboarding.js';
import { resolveConfigPath } from '../../server/config/paths.js';
import { setStorageModeForTests } from '../../src/config/storage-mode.ts';
import { invalidateProviderCache } from '../../src/providers/store.ts';
import { tryClaimOnboardingOverlay } from '../../src/onboarding/persistence.ts';
import { createDefaultOnboardingState } from '../../src/onboarding/state-core.ts';
import { isOnboardingMounted, mountOnboarding, unmountOnboarding } from '../../src/onboarding/controller.ts';

const previousHome = process.env.MINNOW_HOME;
const previousFetch = globalThis.fetch;
const previousSessionStorage = Object.getOwnPropertyDescriptor(globalThis, 'sessionStorage');
let home = '';

before(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-setup-lease-'));
  process.env.MINNOW_HOME = home;
  resetMinnowHomeCache();
});

after(async () => {
  if (previousHome === undefined) delete process.env.MINNOW_HOME;
  else process.env.MINNOW_HOME = previousHome;
  resetMinnowHomeCache();
  globalThis.fetch = previousFetch;
  if (previousSessionStorage) Object.defineProperty(globalThis, 'sessionStorage', previousSessionStorage);
  else Reflect.deleteProperty(globalThis, 'sessionStorage');
  setStorageModeForTests(null);
  await fs.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** Route the renderer's setup calls to the real server lease logic. */
const serverFetch: typeof fetch = async (input, init) => {
  const url = String(input);
  if (url === '/api/config/onboarding') {
    try {
      return Response.json(await updateOnboarding(JSON.parse(String(init?.body))));
    } catch (error) {
      return Response.json({ error: (error as Error).message }, { status: 409 });
    }
  }
  if (url.includes('key=onboarding.json')) return Response.json(await readConfigJson('onboarding.json'));
  if (url.startsWith('/api/providers')) return Response.json({ providers: [], activeProviderId: null });
  return Response.json({});
};

function openWindow(): Window {
  const win = new Window({ url: 'http://localhost:9473/#/workspaces' });
  installHappyDomGlobals(win, { fetch: serverFetch });
  Object.defineProperty(globalThis, 'sessionStorage', { configurable: true, value: win.sessionStorage });
  setStorageModeForTests('server');
  invalidateProviderCache();
  return win;
}

async function waitUntil(predicate: () => boolean, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'Setup did not appear');
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}

test('a reloaded window claims back the setup it was holding', async () => {
  const win = openWindow();
  try {
    assert.equal((await tryClaimOnboardingOverlay(createDefaultOnboardingState())).claimed, true);
    // A reload runs the module again in the same window, before the lease runs out.
    const reloaded = await import('../../src/onboarding/persistence.ts?reload') as typeof import('../../src/onboarding/persistence.ts');
    assert.equal((await reloaded.tryClaimOnboardingOverlay(createDefaultOnboardingState())).claimed, true);
  } finally {
    await fs.rm(resolveConfigPath('onboarding.json'), { force: true });
    win.close();
  }
});

test('setup held by a window that went away opens once its lease runs out', async () => {
  const win = openWindow();
  try {
    // Another window claimed setup 29 s ago and stopped renewing.
    assert.equal((await updateOnboarding({ action: 'claim', owner: 'gone' }, Date.now() - 29_000)).claimed, true);
    await mountOnboarding();
    assert.equal(isOnboardingMounted(), false);
    await waitUntil(() => isOnboardingMounted(), 6000);
    assert.equal(win.document.querySelector('.mn-onboarding h2')?.textContent, 'Connect a provider');
  } finally {
    await unmountOnboarding(false);
    win.close();
  }
});
