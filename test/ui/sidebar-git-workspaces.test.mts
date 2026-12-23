/** The integrated sidebar judges each workspace's rows by that workspace's own checkout. */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Window } from 'happy-dom';
import { installHappyDomGlobals, teardownHappyDomAsync } from '../os/dom-helpers.mts';
import { setLocalServerAvailableForTests } from '../../src/tools/config.ts';
import { resetWorkspaceStateForTests, setWorkspaceFromServer } from '../../src/state/workspace.ts';
import { getWorkspaceGitSummary, initSidebarGitState, resetSidebarGitStateForTests } from '../../src/ui/sidebar-git-state.ts';
import { mountWorkspaceDeck, otherListedWorkspaces, subscribeWorkspacePreferences } from '../../src/ui/workspace-deck.ts';

test('git facts cover the other listed workspaces, but only from the view on screen', async t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const win = new Window({ url: 'http://localhost/' });
  const original = globalThis.fetch;
  const read = new Set<string>();
  installHappyDomGlobals(win, { fetch: async (_url: string, init?: RequestInit) => {
    const { op, cwd } = JSON.parse(String(init?.body || '{}'));
    if (op === 'status') read.add(cwd);
    return Response.json({ ok: true, branch: 'main', current: 'main', trunk: 'main', branches: [], recent: [] });
  } });
  const paths = ['/work/alpha', '/work/beta'];
  let publish!: (state: unknown) => Promise<void>;
  Object.assign(win, { minnow: { viewContext: { workspacePath: paths[0] }, window: {
    workspaceDeck: async () => ({ paths, active: paths[1], restore: true }),
    onWorkspaceDeck: (listener: typeof publish) => { publish = listener; return () => {}; },
  } } });
  const settle = async () => { for (let i = 0; i < 15; i++) await new Promise(resolve => setTimeout(resolve, 1)); };
  setLocalServerAvailableForTests(true);
  setWorkspaceFromServer({ path: paths[0], label: 'alpha', isDefault: false });
  resetSidebarGitStateForTests();
  const bar = document.createElement('div');
  document.body.append(bar);
  const cleanup = mountWorkspaceDeck(bar);
  try {
    initSidebarGitState({ others: otherListedWorkspaces, subscribe: subscribeWorkspacePreferences });
    await settle();
    assert.deepEqual([...read], [paths[0]], 'a view behind another reads only its own checkout');
    await publish({ paths, active: paths[0], restore: true });
    await settle();
    assert.deepEqual([...read].sort(), paths);
    assert.equal(getWorkspaceGitSummary(paths[1])?.changed, 0);
  } finally {
    cleanup();
    resetSidebarGitStateForTests();
    resetWorkspaceStateForTests();
    globalThis.fetch = original;
    await teardownHappyDomAsync(win);
  }
});
