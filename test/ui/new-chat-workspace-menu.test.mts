import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Window } from 'happy-dom';
import { installHappyDomGlobals, teardownHappyDomAsync } from '../os/dom-helpers.mts';
import { resetWorkspaceStateForTests, setWorkspaceFromServer } from '../../src/state/workspace.ts';
import { closeContextMenu } from '../../src/ui/context-menu.ts';
import { mountWorkspaceDeck } from '../../src/ui/workspace-deck.ts';
import { createNewChatWorkspaceButton } from '../../src/ui/new-chat-workspace-menu.ts';

const ALPHA = '/work/Alpha', BETA = '/work/Beta', GAMMA = '/work/Gamma', DELTA = '/work/Delta';

test('New chat workspace menu lists open and recent projects and starts the chat in the chosen one', async () => {
  const win = new Window();
  const original = globalThis.fetch;
  const info = { ok: true, path: ALPHA, label: 'Alpha', isDefault: false, recent: [
    { path: ALPHA, label: 'Alpha', exists: true, isCurrent: true },
    { path: GAMMA, label: 'Gamma', exists: true, isCurrent: false },
    { path: DELTA, label: 'Delta', exists: true, isCurrent: false },
    { path: '/work/Gone', label: 'Gone', exists: false, isCurrent: false },
  ] };
  installHappyDomGlobals(win, { fetch: async (_url: unknown, init?: RequestInit) =>
    Response.json(init?.method === 'PUT' ? { ...info, ...JSON.parse(String(init.body)), label: 'Gamma' } : info) });
  const sent: Array<Record<string, unknown>> = [];
  const focused: string[] = [];
  Object.assign(win, { minnow: { viewContext: { workspacePath: ALPHA }, window: {
    workspaceDeck: async (action: Record<string, unknown>) => {
      if (action.kind !== 'list') sent.push(action);
      return { paths: [ALPHA, BETA], active: ALPHA, restore: true };
    },
    switchWorkspace: async () => ({ ok: true }),
    listWorkspaceWindows: async () => [ALPHA, BETA, DELTA].map((workspacePath, windowId) => ({ windowId, workspacePath, visible: true })),
    openWorkspace: async (path: string) => { focused.push(path); return { ok: true, focused: true }; },
  } } });
  const bar = document.createElement('div');
  const root = document.createElement('div');
  root.append(bar);
  document.body.append(root);
  const cleanup = mountWorkspaceDeck(bar);
  setWorkspaceFromServer(info as never);
  const name = document.createElement('span');
  name.textContent = 'Alpha';
  const button = createNewChatWorkspaceButton([name]);
  document.body.append(button);

  const until = async (ready: () => unknown) => {
    for (let i = 0; i < 300 && !ready(); i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(ready());
  };
  const rows = () => [...document.querySelectorAll<HTMLButtonElement>('.mn-menu__item')];
  const open = async () => { button.click(); await until(() => rows().length); };
  const pick = (id: string) => rows().find(row => row.dataset.id === id)!.click();
  try {
    await new Promise(resolve => setTimeout(resolve, 0));
    await open();
    assert.equal(button.getAttribute('aria-expanded'), 'true');
    assert.deepEqual([...document.querySelectorAll('.mn-menu__group')].map(group => [
      group.getAttribute('aria-label'),
      [...group.querySelectorAll('.mn-menu__label')].map(label => label.textContent),
    ]), [['Open', ['Alpha', 'Beta', 'Delta']], ['Recent', ['Gamma']]]);
    assert.deepEqual(rows().filter(row => row.getAttribute('aria-checked') === 'true').map(row => row.dataset.id), [ALPHA]);
    assert.equal(rows().at(-1)?.dataset.id, 'open-workspace');

    // A real press on the trigger closes the menu instead of reopening it.
    button.dispatchEvent(new win.Event('pointerdown', { bubbles: true }) as never);
    button.click();
    assert.equal(rows().length, 0);
    assert.equal(button.getAttribute('aria-expanded'), 'false');

    await open();
    pick(ALPHA);
    assert.deepEqual(sent, [], 'the current project just closes the menu');

    await open();
    pick(BETA);
    await until(() => sent.length === 1);
    assert.deepEqual(sent[0], { kind: 'activate', path: BETA, task: 'chat', app: 'code' });

    await open();
    pick(DELTA);
    await until(() => focused.length === 1);
    assert.deepEqual(focused, [DELTA], 'a project in another window is focused there');

    await open();
    pick(GAMMA);
    await until(() => sent.length === 2);
    assert.deepEqual(sent[1], { kind: 'open', path: GAMMA, task: 'chat', app: 'code' });
  } finally {
    closeContextMenu();
    cleanup();
    resetWorkspaceStateForTests();
    globalThis.fetch = original;
    await teardownHappyDomAsync(win);
  }
});
