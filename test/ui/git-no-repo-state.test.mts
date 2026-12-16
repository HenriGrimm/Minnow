import assert from 'node:assert/strict';
import { afterEach, mock, test } from 'node:test';
import { Window } from 'happy-dom';

const calls: unknown[][] = [];
let result: { ok: boolean; committed?: boolean; error?: string } = { ok: true, committed: true };
let release: (() => void) | null = null;
mock.module('../../src/state/initialize-git.ts', { namedExports: {
  initializeWorkspaceGit: async (root: string) => {
    calls.push(['init', root]);
    if (release === null) await new Promise<void>((resolve) => { release = resolve; });
    return result;
  },
} });
mock.module('../../src/state/workspace.ts', { namedExports: { getWorkspacePath: () => '/repo' } });
mock.module('../../src/ui/toast.ts', { namedExports: { showToast: (message: string, kind?: string) => calls.push(['toast', message, kind]) } });
mock.module('../../src/ui/source-control-center.ts', { namedExports: { refreshSourceControlCenter: () => calls.push(['scc']) } });
mock.module('../../src/ui/git-panel.ts', { namedExports: { refreshGitPanel: async () => { calls.push(['panel']); } } });
const { renderGitNoRepositoryState } = await import('../../src/ui/git-no-repo-state.ts');

let win: Window;
afterEach(async () => { calls.splice(0); release = null; result = { ok: true, committed: true }; await win?.happyDOM.close(); });

function mount(): HTMLButtonElement {
  win = new Window();
  Object.assign(globalThis, { window: win, document: win.document });
  const host = document.createElement('div');
  document.body.append(host);
  renderGitNoRepositoryState(host);
  return host.querySelector<HTMLButtonElement>('.git-no-repo__btn')!;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

test('Set up git runs on the server without a model, once, and refreshes Source Control', async () => {
  const button = mount();
  button.click();
  await settle();
  assert.equal(button.disabled, true);
  assert.equal(button.textContent, 'Setting up…');
  button.click();
  release!();
  await settle();
  assert.deepEqual(calls.filter((call) => call[0] === 'init'), [['init', '/repo']]);
  assert.ok(calls.some((call) => call[0] === 'toast' && call[2] === 'success'));
  assert.ok(calls.some((call) => call[0] === 'scc'));
  assert.ok(calls.some((call) => call[0] === 'panel'));
  assert.equal(button.disabled, false);
});

test('a failed setup says why and lets the user try again', async () => {
  result = { ok: false, error: 'This folder holds several git repositories' };
  release = () => {};
  const button = mount();
  button.click();
  await settle();
  assert.ok(calls.some((call) => call[0] === 'toast' && call[2] === 'error' && /several git repositories/.test(String(call[1]))));
  assert.equal(button.disabled, false);
  assert.equal(button.textContent, 'Set up git');
});
