/**
 * Source Control across several repositories: grouped changes, one message for
 * several commits, the combined pull request list, and the header and rail.
 * Runs the real app shell against a small fake Git server.
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { Window } from 'happy-dom';
import { installHappyDomGlobals, seedMinimalSession } from '../os/dom-helpers.mts';
import { setLocalServerAvailableForTests } from '../../src/tools/config.ts';
import { launchInstance, resetInstancesForTests } from '../../src/os/instances.ts';
import { resetWorkspaceStateForTests, setWorkspaceFromServer } from '../../src/state/workspace.ts';
import { invalidateWorkspaceReposCache } from '../../src/state/workspace-repos.ts';
import { resetAppDialogForTests } from '../../src/ui/app-dialog.ts';
import { resetRepoPicksForTests } from '../../src/ui/scc-repo-switcher.ts';
import { mountSourceControlCenter, openSourceControlCenter, resetSourceControlCenterForTests } from '../../src/ui/source-control-center.ts';

const WEB = '/work/web';
const API = '/code/api';
const SITE = '/work/web/site';

interface FakeRepo {
  branch: string;
  ahead?: number;
  behind?: number;
  staged: string[];
  unstaged: string[];
  /** Fails this op with an error. */
  fail?: { op: string; error: string };
  prs?: { number: number; title: string; updatedAt: string }[];
}
interface Call { op: string; cwd: string; args: Record<string, any> }

let win: Window;
let repos: Record<string, FakeRepo>;
let calls: Call[];
let workspaceReads: number;
let timers: Map<number, () => void>;
let now: number;
const realNow = Date.now;

const area = () => document.getElementById('sourceControlView')!;
const $ = <T extends HTMLElement = HTMLElement>(selector: string) => area().querySelector<T>(selector);
const $$ = <T extends HTMLElement = HTMLElement>(selector: string) => [...area().querySelectorAll<T>(selector)];
const group = (id: string) => $(`.scc-repogroup[data-repo="${id}"]`)!;
const files = (id: string) => [...group(id).querySelectorAll<HTMLElement>('.scc-filerow')].map((row) => `${row.dataset.bucket}:${row.dataset.path}`);
const since = (op: string) => calls.filter((call) => call.op === op).map((call) => call.cwd);
const settle = async () => { for (let i = 0; i < 25; i++) await new Promise((resolve) => setTimeout(resolve, 1)); };
/** For work behind a lazily loaded module, whose time varies. */
const until = async (ready: () => boolean) => { for (let i = 0; i < 200 && !ready(); i++) await settle(); };
const click = async (node: HTMLElement | null | undefined) => { assert.ok(node, 'nothing to click'); node.click(); await settle(); };
const typeMessage = (text: string) => {
  const input = $<HTMLTextAreaElement>('.scc-commit__input')!;
  input.value = text;
  input.dispatchEvent(new win.Event('input') as unknown as Event);
};
const commitButton = () => $<HTMLButtonElement>('.scc-commit .scc-btn--primary')!;
const menuItem = (text: string) => [...document.querySelectorAll<HTMLButtonElement>('.mn-menu__item')].find((row) => row.textContent?.includes(text));

function answer({ op, cwd, args }: Call): object {
  const repo = repos[cwd];
  if (!repo) return { ok: false, error: `fatal: cannot change to '${cwd}': No such file or directory` };
  if (repo.fail?.op === op) return { ok: false, error: repo.fail.error };
  const take = (from: 'staged' | 'unstaged', to: 'staged' | 'unstaged', paths: string[]) => {
    repo[from] = repo[from].filter((path) => !paths.includes(path));
    repo[to] = [...new Set([...repo[to], ...paths])];
  };
  const rows = (paths: string[]) => paths.map((path) => ({ path, status: 'M' }));
  switch (op) {
    case 'status': return {
      ok: true, branch: repo.branch, ahead: repo.ahead ?? 0, behind: repo.behind ?? 0,
      staged: rows(repo.staged), unstaged: rows(repo.unstaged), untracked: [],
    };
    case 'stage': take('unstaged', 'staged', args.paths); return { ok: true };
    case 'unstage': take('staged', 'unstaged', args.paths); return { ok: true };
    case 'stageAll': take('unstaged', 'staged', repo.unstaged); return { ok: true };
    case 'discard': repo.unstaged = repo.unstaged.filter((path) => !args.paths.includes(path)); return { ok: true };
    case 'commit':
      if (!repo.staged.length) return { ok: false, error: 'nothing staged' };
      repo.staged = [];
      repo.ahead = (repo.ahead ?? 0) + 1;
      return { ok: true, sha: `abcdef1${cwd.length}` };
    case 'branchTree': return { ok: true, current: repo.branch, branches: [{ name: repo.branch, upstream: 'origin/' + repo.branch, upstreamBehind: 0, upstreamAhead: repo.ahead ?? 0 }] };
    case 'push': repo.ahead = 0; return { ok: true };
    case 'diff': return { ok: true, patch: `diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+${cwd}\n` };
    case 'branches': return { ok: true, current: repo.branch, local: [repo.branch], remote: [] };
    case 'forgeStatus':
    case 'forgeRefresh': return repo.prs
      ? { ok: true, supported: true, host: 'github', hostname: 'github.com', repo: `acme/${cwd.split('/').at(-1)}`, remoteUrl: 'x', cliInstalled: true, authenticated: true, reason: '' }
      : { ok: true, supported: false, host: 'none', hostname: '', repo: '', remoteUrl: '', cliInstalled: true, authenticated: false, reason: 'This repository has no remote.' };
    case 'prList': return { ok: true, prs: (repo.prs ?? []).map((pr) => fullPr(cwd, pr)) };
    case 'prView': return { ok: true, pr: fullPr(cwd, repo.prs!.find((pr) => pr.number === args.number)!) };
    default: return { ok: true };
  }
}

function fullPr(cwd: string, pr: { number: number; title: string; updatedAt: string }): object {
  return {
    ...pr, state: 'open', draft: false, author: 'sam', headRef: `feat/${pr.number}`, baseRef: 'main', createdAt: pr.updatedAt,
    additions: 1, deletions: 0, changedFiles: 1, url: `https://github.com/acme${cwd}/pull/${pr.number}`, reviewDecision: '', mergeable: 'mergeable',
    labels: [], checks: 'none', checkCount: 0, body: '', mergeStateStatus: 'clean', crossRepository: false, files: [], commits: [], reviews: [], statusChecks: [],
  };
}

const repoRow = (id: string, absPath: string, extra: object = {}) => ({ id, relPath: id, absPath, isRoot: id === '.', remote: null, ...extra });
let discovered: ReturnType<typeof repoRow>[];

function openFolders(added: { id: string; name: string; path: string; exists?: boolean }[]): void {
  setWorkspaceFromServer({ path: WEB, label: 'Shop', isDefault: false, folders: [
    { id: '.', name: 'web', path: WEB, isMain: true, exists: true },
    ...added.map((folder) => ({ exists: true, ...folder, isMain: false })),
  ] } as never);
}

const API_FOLDER = { id: 'api', name: 'api', path: API };
const API_REPO = () => repoRow('@api', API, { folderId: 'api', folderName: 'api' });

beforeEach(() => {
  win = new Window({ url: 'http://localhost/' });
  calls = [];
  workspaceReads = 0;
  repos = {
    [WEB]: { branch: 'main', staged: [], unstaged: ['src/index.ts', 'README.md'] },
    [API]: { branch: 'feat/rates', ahead: 2, staged: [], unstaged: ['src/index.ts'] },
  };
  discovered = [repoRow('.', WEB), API_REPO()];
  const fake = (async (url: string, init?: RequestInit) => {
    const path = String(url);
    if (path.startsWith('/api/workspace/repos')) return Response.json({ repos: discovered });
    if (path === '/api/workspace' || path.startsWith('/api/workspace?')) { workspaceReads += 1; return Response.json({}); }
    const args = JSON.parse(String(init?.body || '{}'));
    if (!args.op) return Response.json({});
    const call = { op: args.op, cwd: args.cwd ?? WEB, args };
    calls.push(call);
    return Response.json(answer(call));
  }) as unknown as typeof fetch;
  installHappyDomGlobals(win, { fetch: fake });
  Object.assign(globalThis, {
    fetch: fake, HTMLInputElement: win.HTMLInputElement, HTMLTextAreaElement: win.HTMLTextAreaElement, HTMLSelectElement: win.HTMLSelectElement, Event: win.Event,
  });
  now = realNow();
  Date.now = () => now;
  timers = new Map();
  win.setInterval = ((callback: () => void, ms: number) => { timers.set(ms, callback); return ms; }) as never;
  win.clearInterval = (() => {}) as never;
  setLocalServerAvailableForTests(true);
  seedMinimalSession('repos-chat');
  document.body.innerHTML = '<main id="sourceControlView"></main>';
  launchInstance('source-control');
});

afterEach(async () => {
  Date.now = realNow;
  resetSourceControlCenterForTests();
  resetInstancesForTests();
  resetWorkspaceStateForTests();
  resetAppDialogForTests();
  resetRepoPicksForTests();
  invalidateWorkspaceReposCache();
  setLocalServerAvailableForTests(false);
  await settle();
  await win.happyDOM.close();
});

async function open(section: 'changes' | 'pulls' | 'history' = 'changes'): Promise<void> {
  await openSourceControlCenter({ section });
  await mountSourceControlCenter();
  await settle();
}

test('the same path in two repositories is two files: staging, opening and discarding never cross over', async () => {
  openFolders([API_FOLDER]);
  await open();
  assert.deepEqual($$('.scc-repogroup').map((node) => node.querySelector('.scc-repogroup__name')!.textContent), ['web', 'api']);
  assert.equal(group('@api').querySelector('.scc-repogroup__branch')!.textContent, 'feat/rates');
  assert.equal(group('.').querySelector('.scc-repogroup__summary')!.textContent, '2');

  await click(group('@api').querySelector<HTMLElement>('[title="Stage src/index.ts"]'));
  assert.deepEqual(since('stage'), [API]);
  assert.deepEqual(files('@api'), ['staged:src/index.ts']);
  assert.deepEqual(files('.'), ['unstaged:src/index.ts', 'unstaged:README.md']);

  await click(group('.').querySelector<HTMLElement>('.scc-filerow__trigger'));
  assert.match($('.scc-changes__diff-body')!.textContent!, /\/work\/web/);
  assert.equal($('.scc-changes__diff-repo')!.textContent, 'web');
  await click(group('@api').querySelector<HTMLElement>('.scc-filerow__trigger'));
  assert.match($('.scc-changes__diff-body')!.textContent!, /\/code\/api/);
  assert.equal($('.scc-changes__diff-repo')!.textContent, 'api');
  assert.deepEqual($$('.scc-filerow.is-diff-current').map((row) => row.dataset.repo), ['@api']);
  assert.equal(group('.').querySelectorAll('.is-selected').length, 0, 'only one repository holds the selection');

  await click(group('.').querySelector<HTMLElement>('[title="Discard changes to src/index.ts"]'));
  await click([...document.querySelectorAll<HTMLButtonElement>('button')].find((node) => node.textContent === 'Discard'));
  assert.deepEqual(since('discard'), [WEB]);
  assert.deepEqual(repos[API]!.staged, ['src/index.ts']);
});

test('one message commits to each repository; a failure keeps the message and only that repository is retried', async () => {
  openFolders([API_FOLDER]);
  repos[WEB]!.fail = { op: 'commit', error: 'husky - pre-commit hook failed\nlint: 2 problems' };
  await open();
  assert.equal(commitButton().disabled, true);
  typeMessage('Show shipping rates');
  assert.equal(commitButton().textContent, 'Commit to web and api');
  await click(commitButton());

  assert.deepEqual(since('commit'), [WEB, API]);
  assert.ok(calls.filter((call) => call.op === 'commit').every((call) => call.args.message === 'Show shipping rates' && call.args.stagedOnly));
  const row = (id: string) => $(`.scc-commit-results__row[data-repo="${id}"]`)!;
  assert.match(row('.').textContent!, /Not committed/);
  assert.match(row('.').querySelector('pre')!.textContent!, /lint: 2 problems/);
  assert.match(row('@api').textContent!, /Committed abcdef1/);
  assert.equal($<HTMLTextAreaElement>('.scc-commit__input')!.value, 'Show shipping rates');
  assert.equal(commitButton().textContent, 'Commit to web');

  // New work in the repository that already has its commit is not swept into the retry.
  repos[API]!.unstaged = ['src/later.ts'];
  await click(group('@api').querySelector<HTMLElement>('.scc-repogroup__toggle'));
  repos[WEB]!.fail = undefined;
  calls.length = 0;
  await click(commitButton());
  assert.deepEqual(since('commit'), [WEB]);
  assert.equal($<HTMLTextAreaElement>('.scc-commit__input')!.value, '');
  assert.equal($('.scc-commit-results')!.hidden, true);
});

test('staged files decide what is committed, and a tick overrides them', async () => {
  openFolders([API_FOLDER]);
  repos[API] = { branch: 'feat/rates', staged: ['a.ts'], unstaged: ['b.ts'] };
  await open();
  const tick = (id: string) => group(id).querySelector<HTMLInputElement>('.scc-repogroup__include')!;
  assert.deepEqual([tick('.').checked, tick('@api').checked], [false, true]);
  assert.equal(group('@api').querySelector('.scc-repogroup__summary')!.textContent, '1 of 2 staged');
  assert.equal(tick('@api').getAttribute('aria-label'), 'Include api in the commit');
  typeMessage('Rates');
  assert.equal(commitButton().textContent, 'Commit to api');
  tick('.').checked = true;
  tick('.').dispatchEvent(new win.Event('change') as unknown as Event);
  assert.equal(commitButton().textContent, 'Commit to web and api');
  assert.match($('.scc-commit__hint')!.textContent!, /web: all 2 · api: 1 staged/);
  await click(commitButton());
  assert.deepEqual(since('stageAll'), [WEB]);
  assert.deepEqual(repos[API]!.unstaged, ['b.ts'], 'unstaged work stays behind where files were staged');
});

test('a failed push after the commits offers to push that repository again', async () => {
  openFolders([API_FOLDER]);
  repos[API]!.fail = { op: 'push', error: 'remote: Permission to acme/api denied' };
  await open();
  typeMessage('Ship it');
  await click($('.scc-commit [title^="Commit to web and api and push"]'));
  assert.equal($<HTMLTextAreaElement>('.scc-commit__input')!.value, '', 'every commit was made, so there is nothing to retry with it');
  assert.match($('.scc-commit-results__row[data-repo="."]')!.textContent!, /Committed \w+ and pushed/);
  assert.match($('.scc-commit-results__row[data-repo="@api"]')!.textContent!, /not pushed/);
  repos[API]!.fail = undefined;
  calls.length = 0;
  await click($('[title="Push api again"]'));
  assert.deepEqual(since('push'), [API]);
  assert.deepEqual(since('commit'), []);
});

test('a missing folder is listed as not found and the others keep working', async () => {
  openFolders([API_FOLDER, { id: 'mobile', name: 'mobile', path: '/usb/mobile', exists: false }]);
  await open();
  assert.match($('.scc-repomissing__row')!.textContent!, /mobileNot found/);
  assert.equal($$('.scc-repogroup').length, 2);
  const rail = $$<HTMLButtonElement>('.scc-railrepo');
  assert.deepEqual(rail.map((row) => row.querySelector('.scc-repogroup__name')!.textContent), ['All repositories', 'web', 'api', 'mobile']);
  assert.equal(rail[3]!.disabled, true);

  // A repository that fails while open keeps its own error, beside the working one.
  repos[API]!.fail = { op: 'status', error: 'fatal: not a directory' };
  await click($('[title="Switch repository · All repositories"]'));
  assert.equal(menuItem('mobile')!.disabled, true);
  menuItem('mobile')!.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }) as unknown as KeyboardEvent);
  document.dispatchEvent(new win.KeyboardEvent('keydown', { key: 'r', bubbles: true }) as unknown as KeyboardEvent);
  await settle();
  assert.match(group('@api').textContent!, /Could not be read/);
  assert.match(group('@api').querySelector('.scc-error')?.textContent ?? group('@api').textContent!, /not a directory/);
  assert.equal(files('.').length, 2);
  assert.ok(workspaceReads > 0, 'asks again which folders are still there');
});

test('the switcher lists branch and changes, narrows to one repository, and carries the message across', async () => {
  openFolders([API_FOLDER]);
  await open();
  typeMessage('Half a thought');
  assert.equal($('.scc-head__repo-switch .scc-btn__label')!.textContent, 'All repositories');
  assert.equal($('.scc-head__branch')!.hidden, true);
  assert.equal($('.scc-head__sync-branch .scc-btn__label')!.textContent, 'Sync all');
  assert.equal($('.scc-head__sync-branch .scc-head__sync-count')!.textContent, '↑2');
  assert.equal($('.scc-rail__item[data-section="changes"] .scc-rail__badge')!.textContent, '3');

  await click($('.scc-head__repo-switch'));
  assert.equal(menuItem('web')!.querySelector('.mn-menu__hint')!.textContent, 'main · 2 changes');
  assert.equal(menuItem('api')!.querySelector('.mn-menu__hint')!.textContent, 'feat/rates · 1 change');
  await click(menuItem('api'));
  assert.equal($$('.scc-repogroup').length, 0);
  assert.equal($('.scc-head__repo-switch .scc-btn__label')!.textContent, 'api');
  assert.equal($('.scc-head__branch .scc-btn__label')!.textContent, 'feat/rates');
  assert.equal($('.scc-head__branch')!.hidden, false);
  assert.equal($('.scc-head__sync-branch .scc-btn__label')!.textContent, 'Sync');
  assert.equal($<HTMLTextAreaElement>('.scc-commit__input')!.value, 'Half a thought');

  await click($('.scc-railrepo[data-repo="*"]'));
  assert.equal($$('.scc-repogroup').length, 2);
  assert.equal($<HTMLTextAreaElement>('.scc-commit__input')!.value, 'Half a thought');
});

test('History still shows one repository and leaves Changes on all of them', async () => {
  openFolders([API_FOLDER]);
  await open('history');
  assert.equal($('.scc-head__repo-switch .scc-btn__label')!.textContent, 'web');
  await click($('.scc-head__repo-switch'));
  assert.equal(menuItem('All repositories') === undefined, true);
  await click(menuItem('api'));
  assert.equal($('.scc-head__repo-switch .scc-btn__label')!.textContent, 'api');
  await click($('.scc-rail__item[data-section="changes"]'));
  assert.equal($$('.scc-repogroup').length, 2);
});

test('sync runs in every repository and one failure is reported beside the rest', async () => {
  openFolders([API_FOLDER]);
  repos[WEB]!.ahead = 1;
  repos[WEB]!.fail = { op: 'push', error: 'remote rejected' };
  await open();
  calls.length = 0;
  await click($('.scc-head__sync-branch'));
  await until(() => /Synced \d of/.test(document.body.textContent!));
  assert.deepEqual(since('push'), [WEB, API]);
  assert.match(document.body.textContent!, /Synced 1 of 2 repositories/);
  assert.match(document.body.textContent!, /remote rejected/);
});

test('only repositories with files on screen are polled at the fast rate', async () => {
  openFolders([API_FOLDER]);
  repos[API] = { branch: 'feat/rates', staged: [], unstaged: [] };
  await open();
  calls.length = 0;
  for (let tick = 0; tick < 2; tick += 1) {
    now += 5_000;
    timers.get(5_000)!();
    await settle();
  }
  assert.deepEqual(since('status'), [WEB, WEB]);
  assert.deepEqual(since('branches'), [], 'the repository behind the header is off screen');
  now += 5_000;
  timers.get(5_000)!();
  await settle();
  assert.deepEqual(since('status').sort(), [API, WEB, WEB, WEB]);
});

test('adding and removing a folder updates the page without a reload', async () => {
  discovered = [repoRow('.', WEB)];
  openFolders([]);
  await open();
  assert.equal($$('.scc-repogroup').length, 0);
  assert.equal($('.scc-rail__repos')!.hidden, true);
  assert.equal($('.scc-head__repo-switch')!.hidden, true);

  discovered = [repoRow('.', WEB), API_REPO()];
  openFolders([API_FOLDER]);
  await settle();
  assert.deepEqual($$('.scc-repogroup').map((node) => node.dataset.repo), ['.', '@api']);

  discovered = [repoRow('.', WEB)];
  openFolders([]);
  await settle();
  assert.equal($$('.scc-repogroup').length, 0);
  assert.equal($('.scc-rail__repos')!.hidden, true);
  assert.equal($('.scc-head__branch')!.hidden, false);
});

test('one folder looks and asks for exactly what it did', async () => {
  discovered = [repoRow('.', WEB)];
  openFolders([]);
  await open();
  assert.equal($$('.scc-repogroup, .scc-railrepo, .scc-repomissing').length, 0);
  assert.equal($('.scc-head__repo')!.textContent, 'web');
  assert.equal($('.scc-head__sync-branch .scc-btn__label')!.textContent, 'Sync');
  assert.equal($('.scc-head__sync')!.hasAttribute('data-multi-repo'), false);
  calls.length = 0;
  timers.get(5_000)!();
  await settle();
  assert.deepEqual([...new Set(calls.map((call) => call.cwd))], [WEB]);
  assert.equal(since('status').length, 2, 'the header and the page, as before');
  assert.equal(since('forgeStatus').length, 0);
});

test('one folder of several repositories opens on one of them and offers all', async () => {
  discovered = [repoRow('.', WEB), repoRow('site', SITE)];
  repos[SITE] = { branch: 'docs', staged: [], unstaged: ['index.md'] };
  openFolders([]);
  await open();
  assert.equal($$('.scc-repogroup').length, 0);
  assert.equal($('.scc-rail__repos')!.hidden, true);
  calls.length = 0;
  timers.get(5_000)!();
  await settle();
  assert.deepEqual([...new Set(calls.map((call) => call.cwd))], [WEB], 'no polling of the repository that is not shown');
  await click($('.scc-head__repo-switch'));
  await click(menuItem('All repositories'));
  assert.deepEqual($$('.scc-repogroup').map((node) => node.querySelector('.scc-repogroup__name')!.textContent), ['Workspace root', 'site']);
});

test('pull requests of every repository share one list, newest first, and open in their own repository', async () => {
  openFolders([API_FOLDER, { id: 'notes', name: 'notes', path: '/notes' }]);
  repos[WEB]!.prs = [{ number: 12, title: 'Show rates', updatedAt: '2026-12-01T00:00:00Z' }];
  repos[API]!.prs = [{ number: 12, title: 'Rates endpoint', updatedAt: '2026-12-02T00:00:00Z' }];
  repos['/notes'] = { branch: 'main', staged: [], unstaged: [] };
  discovered.push(repoRow('@notes', '/notes', { folderId: 'notes', folderName: 'notes' }));
  await open('pulls');
  const rows = () => $$('.scc-prrow');
  assert.deepEqual(rows().map((row) => [row.dataset.repo, row.querySelector('.scc-prrow__title')!.textContent]), [['@api', 'Rates endpoint'], ['.', 'Show rates']]);
  assert.deepEqual(rows().map((row) => row.querySelector('.scc-prrow__repo')!.textContent), ['api', 'web']);
  assert.equal($('.scc-prdetail__title')!.textContent, 'Rates endpoint');
  assert.match($('.scc-pulls__note')!.textContent!, /No pull requests from notes/);

  await click(rows()[1]);
  assert.equal($('.scc-prdetail__title')!.textContent, 'Show rates');
  assert.deepEqual(calls.filter((call) => call.op === 'prView').at(-1)!.cwd, WEB);
  assert.deepEqual(rows().map((row) => row.getAttribute('aria-pressed')), ['false', 'true']);

  await click($('[title="New pull request"]'));
  assert.equal(menuItem('notes') === undefined, true);
  await click(menuItem('api'));
  assert.match($('.scc-prform__title')!.textContent!, /New pull request in api/);

  repos[WEB]!.fail = { op: 'prList', error: 'gh: rate limited' };
  await click($('[data-value="all"]'));
  assert.match($('.scc-pulls__notes')!.textContent!, /web: gh: rate limited/);
  assert.deepEqual(rows().map((row) => row.dataset.repo), ['@api']);
});
