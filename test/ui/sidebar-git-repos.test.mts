/** Sidebar branch facts and the checkout picker in a workspace of several repositories. */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { Window } from 'happy-dom';
import { installHappyDomGlobals } from '../os/dom-helpers.mts';
import { setLocalServerAvailableForTests } from '../../src/tools/config.ts';
import { resetWorkspaceStateForTests, setWorkspaceFromServer } from '../../src/state/workspace.ts';
import { fetchWorkspaceRepos, invalidateWorkspaceReposCache, peekWorkspaceRepos } from '../../src/state/workspace-repos.ts';
import { clearRepoStatuses } from '../../src/ui/scc-repo-status.ts';
import { getWorkspaceGitSummary, refreshSidebarGitFacts, resetSidebarGitStateForTests, workspaceBranchLabel } from '../../src/ui/sidebar-git-state.ts';
import { createGitCheckoutPicker } from '../../src/ui/git-checkout-picker.ts';

const originalFetch = globalThis.fetch;
let win: Window;
let requests: string[];
let broken: Set<string>;

const REPOS = [
  { id: '.', relPath: '.', absPath: '/work/web', isRoot: true, remote: null },
  { id: '@api', relPath: '', absPath: '/code/api', isRoot: false, remote: null, folderId: 'api', folderName: 'api' },
  { id: '@docs', relPath: '', absPath: '/code/docs', isRoot: false, remote: null, folderId: 'docs', folderName: 'docs' },
];
const CHANGES: Record<string, { branch: string; files: string[] }> = {
  '/work/web': { branch: 'main', files: [] },
  '/code/api': { branch: 'feat/rates', files: ['a.ts', 'b.ts'] },
  '/code/docs': { branch: 'main', files: [] },
};

function openWorkspace(folders: string[]): void {
  setWorkspaceFromServer({ path: '/work/web', label: 'web', isDefault: false, folders: [
    { id: '.', name: 'web', path: '/work/web', isMain: true, exists: true },
    ...folders.map((name) => ({ id: name, name, path: `/code/${name}`, isMain: false, exists: true })),
  ] } as never);
}
const settle = async () => { for (let i = 0; i < 15; i++) await new Promise((resolve) => setTimeout(resolve, 1)); };

beforeEach(() => {
  win = new Window({ url: 'http://localhost/' });
  installHappyDomGlobals(win);
  requests = [];
  broken = new Set();
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (String(url).startsWith('/api/workspace/repos')) { requests.push('repos'); return Response.json({ repos: REPOS }); }
    const { op, cwd } = JSON.parse(String(init?.body || '{}'));
    requests.push(`${op} ${cwd}`);
    if (broken.has(cwd)) return Response.json({ ok: false, error: 'fatal: not a git repository' });
    const { branch, files } = CHANGES[cwd] ?? { branch: 'main', files: [] };
    return Response.json({ ok: true, branch, current: branch, trunk: 'main', branches: [], unstaged: files.map((path) => ({ path, status: 'M' })) });
  }) as unknown as typeof fetch;
  setLocalServerAvailableForTests(true);
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  resetSidebarGitStateForTests();
  resetWorkspaceStateForTests();
  invalidateWorkspaceReposCache();
  clearRepoStatuses();
  setLocalServerAvailableForTests(false);
  await win.happyDOM.close();
});

test('one folder reads one repository and reports it as before', async () => {
  openWorkspace([]);
  refreshSidebarGitFacts('/work/web', true);
  await settle();
  assert.deepEqual(requests.sort(), ['branchTree /work/web', 'prList /work/web', 'status /work/web']);
  assert.deepEqual(getWorkspaceGitSummary('/work/web'), { branch: 'main', ahead: null, behind: null, changed: 0 });
});

test('several folders keep the main branch, add the rest, and count every change', async () => {
  openWorkspace(['api', 'docs']);
  refreshSidebarGitFacts('/work/web', true);
  await settle();
  const summary = getWorkspaceGitSummary('/work/web')!;
  assert.equal(summary.branch, 'main');
  assert.equal(summary.changed, 2);
  assert.deepEqual(summary.others?.map((repo) => [repo.label, repo.branch, repo.changed]), [['api', 'feat/rates', 2], ['docs', 'main', 0]]);
  assert.deepEqual(workspaceBranchLabel(summary), { text: 'main +2', title: 'main\napi: feat/rates · 2 changes\ndocs: main · No changes' });
  assert.equal(requests.filter((entry) => entry.startsWith('prList')).length, 1, 'pull requests stay with the main repository');
});

test('a repository that cannot be read, or a main folder without one, leaves the others', async () => {
  broken = new Set(['/work/web', '/code/docs']);
  openWorkspace(['api', 'docs']);
  refreshSidebarGitFacts('/work/web', true);
  await settle();
  const summary = getWorkspaceGitSummary('/work/web')!;
  assert.equal(summary.branch, '');
  assert.deepEqual(summary.others?.map((repo) => repo.label), ['api']);
  assert.equal(workspaceBranchLabel(summary).text, 'feat/rates');
});

test('changing the folders forgets the repositories found before', async () => {
  openWorkspace(['api']);
  await fetchWorkspaceRepos();
  await fetchWorkspaceRepos();
  assert.equal(requests.length, 1);
  assert.equal(peekWorkspaceRepos().length, 3);
  openWorkspace(['api', 'docs']);
  assert.equal(peekWorkspaceRepos().length, 0);
  await fetchWorkspaceRepos();
  assert.equal(requests.length, 2);
});

test('the checkout picker says how many more repositories there are and where each one is', () => {
  const picker = createGitCheckoutPicker({
    onSwitch: async () => ({ ok: true }), onRestore: async () => ({ ok: true }), onRepository: () => {},
    onWorktree: () => {}, onNewBranch: () => {}, onNewWorktree: () => {}, onDeleteBranch: () => {}, onRemoveWorktree: () => {},
  });
  document.body.append(picker.root);
  const state = { cwd: '/work/web', workspace: '/work/web', branch: 'main', branches: ['main'], worktrees: [], savedChanges: [], repoId: '.' };
  picker.update({ ...state, repositories: [{ id: '.', label: 'web' }] });
  assert.equal(picker.root.querySelector('.git-checkout__more') === null, true);
  assert.equal(picker.root.querySelector<HTMLElement>('.git-checkout__trigger')!.title, '');

  picker.update({ ...state, repositories: [
    { id: '.', label: 'web', branch: 'main', changed: 0 }, { id: '@api', label: 'api', branch: 'feat/rates', changed: 2 }, { id: '@docs', label: 'docs', branch: '', changed: 0 },
  ] });
  const trigger = picker.root.querySelector<HTMLButtonElement>('.git-checkout__trigger')!;
  assert.equal(picker.root.querySelector('.git-checkout__more')!.textContent, '+2');
  assert.equal(trigger.title, 'api: feat/rates, 2 changes\ndocs: detached HEAD');
  assert.match(trigger.getAttribute('aria-label')!, /and 2 more repositories/);
  trigger.click();
  assert.deepEqual([...picker.root.querySelectorAll('option')].map((option) => option.textContent), ['web (main)', 'api (feat/rates, 2 changes)', 'docs (detached HEAD)']);
  picker.dispose();
});
