/**
 * The composer permission pill re-reads the saved level when the window comes
 * back. Regression: another surface reset the global level to Auto while this
 * window's pill kept showing Full access, so server chats kept asking for
 * approval under what looked like Full access.
 */
import '../tools/install-dom-before-imports.mts';

import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';

const g = globalThis as unknown as Record<string, unknown>;
const win = g.window as Window & typeof globalThis;
g.localStorage = win.localStorage;
g.Event = win.Event;

const { initComposerPermissionPill } = await import('../../src/ui/permission-level.ts');
const { resetToolSecurityMetaCache } = await import('../../src/config/tool-security-meta.ts');

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

const idle = () => new Promise((resolve) => setTimeout(resolve, 0));

test('pill follows a level changed elsewhere once the window regains focus', async () => {
  resetToolSecurityMetaCache();
  let saved = 'full';
  globalThis.fetch = (async () => Response.json({ toolSecurity: { permissionLevel: saved } })) as typeof fetch;
  const anchor = document.createElement('div');
  anchor.id = 'composerPermissionAnchor';
  document.body.append(anchor);

  initComposerPermissionPill();
  await idle(); await idle();
  const pill = document.getElementById('composerPermissionPill')!;
  assert.equal(pill.dataset.level, 'full');

  saved = 'auto'; // another window, a phone or Settings elsewhere
  window.dispatchEvent(new win.Event('focus'));
  await idle(); await idle();
  assert.equal(pill.dataset.level, 'auto');
});

test('Shift+Tab leaves the composer alone; Ctrl+Shift+M cycles, asking before a less safe level', async () => {
  const { isPermissionCycleKey, confirmPermissionChange } = await import('../../src/ui/permission-level.ts');
  const key = (init: Partial<KeyboardEvent>) => ({ key: 'm', shiftKey: false, ctrlKey: false, metaKey: false, altKey: false, ...init });
  assert.equal(isPermissionCycleKey(key({ key: 'Tab', shiftKey: true })), false);
  assert.equal(isPermissionCycleKey(key({ key: 'M', shiftKey: true, ctrlKey: true })), true);
  assert.equal(isPermissionCycleKey(key({ key: 'm', shiftKey: true, metaKey: true })), true);
  assert.equal(isPermissionCycleKey(key({ key: 'm', ctrlKey: true })), false);
  // Safer moves never ask (no dialog is mounted, so asking would hang).
  assert.equal(await confirmPermissionChange('full', 'manual'), true);
  assert.equal(await confirmPermissionChange('auto', 'auto'), true);
});
