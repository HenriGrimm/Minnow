import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { Window } from 'happy-dom';
import { createUpdateCenter } from '../../src/os/update-center.ts';
import { initUpdateMenubarPill } from '../../src/os/update-menubar.ts';
import { holdNoticesForSetup, resetSetupNoticeHoldsForTests } from '../../src/onboarding/notice-hold.ts';
import { installHappyDomGlobals } from './dom-helpers.mts';
import { resetToastsForTests } from '../../src/ui/toast.ts';

let win: Window;
let cleanup: (() => void) | undefined;
const originalFetch = globalThis.fetch;

afterEach(() => {
  cleanup?.();
  cleanup = undefined;
  resetToastsForTests();
  resetSetupNoticeHoldsForTests();
  win?.close();
  globalThis.fetch = originalFetch;
});

function mountUpdates(center: ReturnType<typeof createUpdateCenter>) {
  const slot = document.createElement('div');
  document.body.append(slot);
  cleanup = initUpdateMenubarPill(slot, center);
  const trigger = slot.querySelector('button')!;
  const rect = new win.DOMRect(400, 220, 32, 32);
  trigger.getBoundingClientRect = () => rect;
  trigger.getClientRects = () => [rect] as unknown as DOMRectList;
  trigger.style.visibility = 'visible';
  return { trigger };
}

const tick = () => new Promise(resolve => setTimeout(resolve, 0));

test('first-run setup keeps the updates card back; the badge still counts', async () => {
  win = new Window({ url: 'http://localhost' });
  installHappyDomGlobals(win);
  Object.defineProperty(document, 'hidden', { value: false });
  globalThis.fetch = async () => Response.json({ checkedAt: Date.now(), items: ['claude', 'codex', 'cursor'].map(kind => ({
    kind, label: kind, installedVersion: '1.0.0', latestVersion: '1.1.0', state: 'available',
  })) });
  const release = holdNoticesForSetup();
  const center = createUpdateCenter();
  const { trigger } = mountUpdates(center);
  await center.checkComponents();
  await tick();
  assert.equal(trigger.getAttribute('aria-label'), '3 updates available');
  assert.equal(document.querySelector('.mn-toast'), null, 'No card while setup is open.');

  release();
  await tick();
  const action = document.querySelector<HTMLButtonElement>('.mn-toast__action');
  assert.equal(action?.textContent, 'View updates', 'The card shows once setup is done.');
  assert.equal(document.querySelectorAll('.mn-toast').length, 1);
});
