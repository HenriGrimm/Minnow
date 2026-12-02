import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Window } from 'happy-dom';
import { verifyAgentCli, type EnabledSubscriptionAuth } from '../../src/models/agent-clis.ts';
import { startSubscriptionSignOutPoll } from '../../src/notifications/subscription-sign-out.ts';
import { resetToastsForTests } from '../../src/ui/toast.ts';

test('the background check shows one actionable toast per previously signed-in, enabled subscription', async t => {
  const win = new Window({ url: 'http://localhost/' });
  const oldWindow = globalThis.window;
  const oldDocument = globalThis.document;
  globalThis.window = win as unknown as Window & typeof globalThis;
  globalThis.document = win.document as unknown as Document;
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  let rows: EnabledSubscriptionAuth[] = [];
  let unavailable = false;
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    if (input === '/api/models/agent-clis/codex/verify') {
      return Response.json({ agentCli: { kind: 'codex', enabled: false, authStatus: 'signed-in' } });
    }
    assert.equal(input, '/api/models/agent-clis/auth-status');
    assert.equal(init.cache, 'no-store');
    requests++;
    if (unavailable) throw new Error('host offline');
    return Response.json({ subscriptions: rows });
  });
  const stop = startSubscriptionSignOutPoll();
  t.after(() => {
    stop();
    resetToastsForTests();
    win.close();
    globalThis.window = oldWindow;
    globalThis.document = oldDocument;
  });

  const claude = (authStatus: EnabledSubscriptionAuth['authStatus']): EnabledSubscriptionAuth => ({
    kind: 'claude', label: 'Claude Code', authStatus,
  });
  const codex = { kind: 'codex', label: 'Codex CLI', authStatus: 'signed-out' } as const;
  const check = async (...next: EnabledSubscriptionAuth[]) => {
    rows = next;
    now += 120_001;
    win.dispatchEvent(new win.Event('focus'));
    win.dispatchEvent(new win.Event('focus'));
    await new Promise(resolve => setImmediate(resolve));
  };
  const titles = () => Array.from(document.querySelectorAll('.mn-toast__title'), node => node.textContent);

  await check(claude('signed-in'), codex);
  assert.deepEqual(titles(), [], 'a never-signed-in subscription does not warn');
  assert.equal(requests, 1, 'focus signals coalesce');
  await check(codex);
  assert.deepEqual(titles(), [], 'disabled subscriptions are absent from the check');
  await check(claude('unknown'), codex);
  await check(claude('token'), codex);
  unavailable = true;
  await check();
  assert.deepEqual(titles(), [], 'unknown, token and failed probes do not warn');

  unavailable = false;
  await check(claude('signed-out'), codex);
  assert.deepEqual(titles(), ['You’re signed out of Claude Code']);
  assert.equal(document.querySelector('.mn-toast__action')?.textContent, 'Open Subscriptions');
  resetToastsForTests();
  await check(claude('signed-out'), codex);
  assert.deepEqual(titles(), [], 'a persistent sign-out does not warn again after dismissal');
  assert.equal(window.sessionStorage.getItem('minnow.subscription.signOutNotified.v1:claude'), '1');
  assert.equal(window.localStorage.getItem('minnow.subscription.signedIn.v1:claude'), '1');

  await verifyAgentCli('codex');
  await check(claude('signed-out'));
  assert.deepEqual(titles(), [], 'verifying sign-in while disabled does not start monitoring the subscription');
  await check(claude('signed-out'), codex);
  assert.deepEqual(titles(), ['You’re signed out of Codex CLI'], 'each enabled subscription has its own session limit');
});
