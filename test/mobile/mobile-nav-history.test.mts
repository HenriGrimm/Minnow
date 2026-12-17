/**
 * Phone navigation and the session history: entries are bound to workspace,
 * tab and screen, so Back and Forward undo and redo the right push on the
 * right tab, and traversals the app starts never close unrelated screens.
 */

import assert from 'node:assert/strict';
import { after, afterEach, before, beforeEach, test } from 'node:test';
import { Window } from 'happy-dom';

let win: Window;

/** A session history that traverses asynchronously and fires popstate, like a browser. */
class FakeHistory {
  entries: unknown[] = [null];
  index = 0;
  goCalls: number[] = [];
  get state(): unknown {
    return this.entries[this.index];
  }
  pushState(state: unknown): void {
    this.entries.splice(this.index + 1);
    this.entries.push(structuredClone(state));
    this.index += 1;
  }
  replaceState(state: unknown): void {
    this.entries[this.index] = structuredClone(state);
  }
  go(delta: number): void {
    this.goCalls.push(delta);
    setTimeout(() => this.traverse(delta), 0);
  }
  back(): void {
    this.go(-1);
  }
  forward(): void {
    this.go(1);
  }
  /** The user's back or forward gesture. */
  traverse(delta: number): void {
    const next = Math.min(Math.max(this.index + delta, 0), this.entries.length - 1);
    if (next === this.index) return;
    this.index = next;
    win.dispatchEvent(new win.PopStateEvent('popstate', { state: this.state }));
  }
}

let fake: FakeHistory;

before(() => {
  win = new Window({ url: 'http://127.0.0.1:9473/' });
  Object.assign(globalThis, {
    window: win,
    document: win.document,
    HTMLElement: win.HTMLElement,
    Element: win.Element,
    Node: win.Node,
    Event: win.Event,
    PopStateEvent: win.PopStateEvent,
    requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(0), 0) as unknown as number,
  });
});

beforeEach(() => {
  fake = new FakeHistory();
  Object.assign(globalThis, { history: fake });
});

afterEach(async () => {
  const { resetMobileNavForTests } = await import('../../src/mobile/nav.ts');
  resetMobileNavForTests();
});

after(async () => {
  await win.happyDOM.close();
});

const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

type Log = string[];

async function screen(key: string, log: Log) {
  const { el } = await import('../../src/mobile/dom.ts');
  return {
    key,
    el: el('section', { className: 'm-screen' }),
    onShow: () => log.push(`show:${key}`),
    onHide: () => log.push(`hide:${key}`),
    dispose: () => log.push(`dispose:${key}`),
  };
}

async function setup(log: Log) {
  const nav = await import('../../src/mobile/nav.ts');
  const host = () => win.document.createElement('div') as unknown as HTMLElement;
  nav.registerTab('chats', host(), await screen('chats', log));
  nav.registerTab('issues', host(), await screen('issues', log));
  return nav;
}

test('Back from another tab undoes the push that made the entry, on its own tab', async () => {
  const log: Log = [];
  const nav = await setup(log);
  nav.pushScreen(await screen('chat:a', log));
  nav.selectTab('issues');
  assert.equal(nav.getTopScreen()?.key, 'issues');

  fake.traverse(-1);
  await settle();
  assert.equal(nav.getActiveTab(), 'chats', 'Back shows the tab whose screen it closed');
  assert.equal(nav.getTopScreen()?.key, 'chats');
  nav.selectTab('issues', { popToRoot: false });
  assert.equal(nav.getTopScreen()?.key, 'issues', 'the Issues root was never popped');
});

test('Back then Forward on the same tab restores the same detail', async () => {
  const log: Log = [];
  const nav = await setup(log);
  nav.selectTab('issues');
  nav.pushScreen(await screen('issue:1', log));
  nav.pushScreen(await screen('issue:2', log));

  fake.traverse(-1);
  await settle();
  assert.equal(nav.getTopScreen()?.key, 'issue:1');
  assert.equal(log.includes('dispose:issue:2'), false, 'kept for Forward');

  fake.traverse(1);
  await settle();
  assert.equal(nav.getTopScreen()?.key, 'issue:2', 'Forward restores the detail Back closed');

  fake.traverse(-1);
  await settle();
  nav.pushScreen(await screen('issue:3', log));
  assert.ok(log.includes('dispose:issue:2'), 'a new push drops the forward screen');
});

test('cross-tab Back and Forward restore the right detail on each tab', async () => {
  const log: Log = [];
  const nav = await setup(log);
  nav.pushScreen(await screen('chat:a', log));
  nav.pushScreen(await screen('issue:1', log), 'issues');

  fake.traverse(-1);
  await settle();
  assert.equal(nav.getActiveTab(), 'chats');
  assert.equal(nav.getTopScreen()?.key, 'chat:a');

  fake.traverse(1);
  await settle();
  assert.equal(nav.getActiveTab(), 'issues');
  assert.equal(nav.getTopScreen()?.key, 'issue:1');
});

test('closing several screens in the app steps history back once', async () => {
  const log: Log = [];
  const nav = await setup(log);
  nav.pushScreen(await screen('chat:a', log));
  nav.pushScreen(await screen('chat:b', log));
  nav.pushScreen(await screen('chat:c', log));
  nav.popToRoot('chats');
  await settle();
  assert.deepEqual(fake.goCalls, [-3]);
  assert.equal(fake.index, 0);
  assert.equal(nav.getTopScreen()?.key, 'chats');
});

test('a push while the app steps history back is not closed when that traversal lands', async () => {
  const log: Log = [];
  const nav = await setup(log);
  nav.pushScreen(await screen('chat:a', log));
  nav.popScreen();
  await Promise.resolve(); // the back step is queued now; its popstate has not arrived
  nav.pushScreen(await screen('chat:b', log));
  await settle();
  assert.equal(nav.getTopScreen()?.key, 'chat:b');
  assert.equal(log.includes('dispose:chat:b'), false);
  assert.equal(fake.entries.length, 2, 'the new screen has its own entry after the root');

  fake.traverse(-1);
  await settle();
  assert.equal(nav.getTopScreen()?.key, 'chats', 'Back still closes the new screen');
});

test('a screen closed in the app off the current entry is stepped over by Back', async () => {
  const log: Log = [];
  const nav = await setup(log);
  nav.pushScreen(await screen('chat:a', log));
  nav.pushScreen(await screen('issue:1', log), 'issues');
  nav.selectTab('chats', { popToRoot: false });
  nav.popScreen(); // closes chat:a; the current entry is issue:1's, so history stays
  await settle();
  assert.deepEqual(fake.goCalls, []);

  fake.traverse(-1); // undo issue:1, land on chat:a's dead entry, then keep going
  await settle();
  await settle();
  assert.equal(fake.index, 0, 'Back does not stop on the closed screen');
  nav.selectTab('issues', { popToRoot: false });
  assert.equal(nav.getTopScreen()?.key, 'issues');
});

test('entries from an earlier workspace stay ignored', async () => {
  const log: Log = [];
  const nav = await setup(log);
  nav.pushScreen(await screen('chat:a', log));
  const stale = fake.state;
  nav.resetWorkspaceScreens();
  const fresh = await setup(log);
  fresh.pushScreen(await screen('chat:b', log));
  win.dispatchEvent(new win.PopStateEvent('popstate', { state: stale }));
  await settle();
  assert.equal(fresh.getTopScreen()?.key, 'chat:b');
});
