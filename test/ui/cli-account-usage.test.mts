import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { Window } from 'happy-dom';
import { accountUsageSummary, createAccountUsageView, type AccountUsageView } from '../../src/ui/cli-account-usage.ts';
import { createAccountUsageTrigger } from '../../src/ui/cli-account-usage-trigger.ts';
import type { AgentCliAccountUsage } from '../../src/models/agent-clis.ts';
import { setSessionStateForTests, createEmptyChatObject } from '../../src/state/sessions.ts';
import { setRemoteChatRunning } from '../../src/chat/remote-turn-state.ts';

let win: Window;
const views: AccountUsageView[] = [];
const triggers: ReturnType<typeof createAccountUsageTrigger>[] = [];
const originalFetch = globalThis.fetch;
const snapshot: AgentCliAccountUsage = { kind: 'codex', status: 'ready', plan: 'pro',
  windows: [{ id: 'week', label: 'Weekly', usedPercent: 29, windowMinutes: 10080, resetsAt: new Date(Date.now() + 3 * 86_400_000).toISOString() }],
  checkedAt: new Date().toISOString(), fetchedAt: new Date().toISOString(), retryAt: null, message: null };
const tick = () => new Promise(resolve => setTimeout(resolve, 0));

beforeEach(() => {
  win = new Window({ url: 'http://localhost/' });
  globalThis.window = win as unknown as Window & typeof globalThis;
  globalThis.document = win.document as unknown as Document;
  // happy-dom does not yet implement the browser's native Popover API.
  Object.defineProperty(win.HTMLElement.prototype, 'hidePopover', { configurable: true, value() {} });
  Object.defineProperty(win.HTMLElement.prototype, 'showPopover', { configurable: true, value() {} });
});
afterEach(() => {
  for (const trigger of triggers.splice(0)) trigger.dispose();
  for (const view of views.splice(0)) view.stop();
  globalThis.fetch = originalFetch;
  win.close();
  Reflect.deleteProperty(globalThis, 'window');
  Reflect.deleteProperty(globalThis, 'document');
});

test('displays dynamic remaining allowance, accessible meters, reset times and last-known state', async () => {
  const view = createAccountUsageView('codex', { request: async () => ({ ...snapshot, status: 'stale', message: 'Temporarily limited' }) });
  views.push(view);
  document.body.append(view.root);
  view.start();
  await tick();
  assert.match(view.root.textContent ?? '', /71% left/);
  assert.match(view.root.textContent ?? '', /Showing last-known usage/);
  assert.match(view.root.textContent ?? '', /Resets/);
  assert.match(view.root.textContent ?? '', /Updated/);
  assert.equal(view.root.querySelector('progress')?.value, 71);
  assert.equal(view.root.querySelector('progress')?.getAttribute('aria-label'), 'Weekly allowance remaining');
  assert.equal(accountUsageSummary({ ...snapshot, windows: [] }), 'Usage unavailable');
  assert.equal(accountUsageSummary({ ...snapshot, windows: [{ ...snapshot.windows[0], usedPercent: 105 }] }), '0% left');
});

test('manual refresh forwards its intent and backoff disables refresh without inventing zero usage', async () => {
  const requests: boolean[] = [];
  const view = createAccountUsageView('claude', { request: async (_kind, options) => {
    requests.push(options?.refresh === true);
    return requests.length === 1 ? snapshot : { ...snapshot, status: 'error', windows: [], fetchedAt: null,
      message: 'Claude temporarily limited usage checks.', retryAt: new Date(Date.now() + 120000).toISOString(),
      quotaLimits: [{ label: 'opus', resetsAt: new Date(Date.now() + 3600000).toISOString() }] };
  } });
  views.push(view);
  document.body.append(view.root);
  view.start();
  await tick();
  view.root.querySelector<HTMLButtonElement>('button')!.click();
  await tick();
  assert.deepEqual(requests, [false, true]);
  assert.equal(view.root.querySelector('progress'), null);
  assert.equal(view.root.querySelector<HTMLButtonElement>('button')!.disabled, true);
  assert.match(view.root.textContent ?? '', /Usage limit reached for opus\. Resets/);
  assert.match(view.root.textContent ?? '', /Next usage check/);
});

test('a visible meter tracks a managed chat mid-turn, then returns to idle polling', async t => {
  const chat = createEmptyChatObject('fixture');
  chat.providerId = 'codex-cli';
  setSessionStateForTests({ version: 6, activeId: chat.id, sidebarCollapsed: false, chats: [chat] });
  t.after(() => { setRemoteChatRunning(chat.id, false, 'managed'); setSessionStateForTests(null); });
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  let calls = 0;
  const view = createAccountUsageView('codex', { request: async () => ({
    ...snapshot, windows: [{ ...snapshot.windows[0], usedPercent: ++calls * 10 }],
  }) });
  views.push(view);
  document.body.append(view.root);
  view.start();
  await Promise.resolve();
  assert.equal(view.root.querySelector('progress')?.value, 90);
  setRemoteChatRunning(chat.id, true, 'managed');
  t.mock.timers.tick(10_000);
  await Promise.resolve();
  assert.equal(view.root.querySelector('progress')?.value, 80);
  document.documentElement.setAttribute('data-mn-render', 'idle');
  t.mock.timers.tick(10_000);
  assert.equal(calls, 2);
  document.documentElement.removeAttribute('data-mn-render');
  setRemoteChatRunning(chat.id, false, 'managed');
  t.mock.timers.tick(10_000);
  await Promise.resolve();
  const settled = calls;
  t.mock.timers.tick(10_000);
  assert.equal(calls, settled);
  view.stop();
  t.mock.timers.tick(60_000);
  assert.equal(calls, settled);
});

test('hidden views skip requests and teardown aborts in-flight work so late replies cannot paint', async () => {
  let visible = false;
  let signal: AbortSignal | undefined;
  let resolve!: (value: AgentCliAccountUsage) => void;
  let changes = 0;
  const view = createAccountUsageView('codex', { visible: () => visible, onChange: () => { changes++; }, request: async (_kind, options) => {
    signal = options?.signal;
    return new Promise(done => { resolve = done; });
  } });
  views.push(view);
  document.body.append(view.root);
  view.start();
  assert.equal(signal, undefined);
  visible = true;
  const pending = view.refresh();
  assert.ok(signal);
  view.stop();
  assert.equal(signal.aborted, true);
  resolve(snapshot);
  await pending;
  assert.equal(changes, 0);
  assert.equal(view.root.querySelector('progress'), null);
});

test('composer quota switches providers without retaining the previous account result', async () => {
  globalThis.fetch = (async input => new Response(JSON.stringify({ usage: { ...snapshot,
    kind: String(input).includes('/claude/') ? 'claude' : 'codex' } }))) as typeof fetch;
  const trigger = createAccountUsageTrigger();
  triggers.push(trigger);
  document.body.append(trigger.button);
  // happy-dom has no layout; provide the visible button measurements.
  trigger.button.getClientRects = () => [{ width: 70, height: 32 }] as unknown as DOMRectList;
  const wrap = document.createElement('div');
  wrap.className = 'composer-model-trigger-wrap';
  wrap.getClientRects = trigger.button.getClientRects;
  document.body.append(wrap);
  wrap.append(trigger.button);
  trigger.setProvider('codex-cli');
  await tick();
  assert.equal(trigger.button.textContent, '71% left');
  trigger.setProvider('claude-code-cli');
  assert.equal(trigger.button.textContent, 'Usage');
  await tick();
  assert.equal(trigger.button.getAttribute('aria-label'), 'Claude account usage');
  trigger.setProvider('cursor-agent-cli');
  assert.equal(trigger.button.hidden, false);
  await tick();
  assert.equal(trigger.button.getAttribute('aria-label'), 'Cursor account usage');
  trigger.setProvider('local-provider');
  assert.equal(trigger.button.hidden, true);
  assert.equal(document.querySelector('.cli-account-usage__window'), null);
});

test('API trigger is hidden until real metrics and ignores stale selection and disposal', async () => {
  const replies = new Map<string, (value: Response) => void>();
  globalThis.fetch = (async input => new Promise<Response>(resolve => {
    replies.set(String(input), resolve);
  })) as typeof fetch;
  const trigger = createAccountUsageTrigger();
  triggers.push(trigger);
  const wrap = document.createElement('div');
  wrap.getClientRects = () => [{ width: 100, height: 32 }] as unknown as DOMRectList;
  document.body.append(wrap);
  wrap.append(trigger.button);
  const reply = (id: string) => replies.get('/api/providers/' + id + '/usage')!(
    new Response(JSON.stringify({ status: 'available', checkedAt: new Date().toISOString(),
      metrics: [{ label: 'Balance', remaining: 4, unit: 'USD' }] })));
  trigger.setProvider('api-old');
  assert.equal(trigger.button.hidden, true);
  trigger.setProvider('api-current');
  reply('api-old');
  await tick();
  assert.equal(trigger.button.hidden, true);
  reply('api-current');
  await tick();
  assert.equal(trigger.button.hidden, false);
  assert.match(trigger.button.title, /4 USD remaining/);
  trigger.setProvider('api-disposed');
  trigger.dispose();
  reply('api-disposed');
  await tick();
  assert.equal(trigger.button.hidden, true);
});
