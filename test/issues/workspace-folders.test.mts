/**
 * Issues in a workspace with several folders: each issue stays in its own
 * folder, the workspace shows them together, and GitHub never crosses over.
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';

import type { WorkspaceFolder } from '../../src/config/workspace-api.ts';
import { buildIssueContextBlock, issueCodeRefsToLaunch } from '../../src/chat/issues/workflow-seeds.ts';
import { issueInSubWorkspace } from '../../src/issues/repo-scope.ts';
import { sidebarIssues } from '../../src/issues/sidebar-model.ts';
import { issueFilePath, issueFolderLabel, issueRunWorkspacePath, issueWorkspaceMatcher } from '../../src/issues/workspace-scope.ts';
import {
  importGithubIssues, resetIssuesGithubForTests, scopesForIssue, setIssuesGithubMode, syncAllIssuesWithGithub, syncIssueWithGithub,
} from '../../src/state/issues-github.ts';
import {
  addIssue, collectIssueLabelSuggestions, getWorkspaceProjectKey, collectIssues, countOpenIssues, findIssueById, getIssuesSnapshot, listIssues, setIssuesStateForTests,
} from '../../src/state/issues-store.ts';
import { getIssuesTaxonomySync } from '../../src/state/issues-taxonomy-store.ts';
import { invalidateWorkspaceReposCache, type WorkspaceRepo } from '../../src/state/workspace-repos.ts';
import { resetWorkspaceStateForTests, setWorkspaceFromServer } from '../../src/state/workspace.ts';
import { setLocalServerAvailableForTests } from '../../src/tools/config.ts';
import { executeIssueTool } from '../../src/tools/issue-tools.ts';
import { executeIssueV2Tool } from '../../src/tools/issue-tools-v2.ts';
import { issueFolderFilters, issueWorkspaceTargets } from '../../src/ui/issues-workspace-label.ts';
import type { IssueCard } from '../../src/types.ts';

const WEB = '/code/web';
const API = '/code/api';
const originalFetch = globalThis.fetch;
const previousNavigator = Object.getOwnPropertyDescriptor(globalThis, 'navigator');

const remote = (slug: string) => ({ url: '', host: 'github', hostname: 'github.com', slug, owner: slug.split('/')[0], name: slug.split('/')[1] });
const webRepo: WorkspaceRepo = { id: '.', relPath: '.', absPath: WEB, isRoot: true, remote: remote('acme/web') };
const apiRepo: WorkspaceRepo = { id: '.', relPath: '.', absPath: API, isRoot: true, remote: remote('acme/api') };
const apiFromWeb: WorkspaceRepo = { ...apiRepo, id: '@api', relPath: '@api', isRoot: false, folderId: 'api', folderName: 'api' };

/** GitHub issues per repo directory. */
let github: Record<string, number[]>;
let calls: Array<Record<string, unknown>>;
let several = false;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function open(withApi: boolean): void {
  several = withApi;
  const folders: WorkspaceFolder[] = [{ id: '.', name: 'web', path: WEB, isMain: true },
    ...(withApi ? [{ id: 'api', name: 'api', path: API, isMain: false }] : [])];
  setWorkspaceFromServer({ path: WEB, label: 'web', isDefault: false, folders });
  invalidateWorkspaceReposCache();
}

function card(partial: Partial<IssueCard>): IssueCard {
  return {
    id: 'WEB-1', type: 'task', title: 'T', description: '', status: 'todo', priority: 'none',
    labels: [], workspacePath: WEB, createdAt: 1, updatedAt: 10, ...partial,
  } as IssueCard;
}

const store = (issues: IssueCard[]) => setIssuesStateForTests({ version: 2, nextId: 1, issues, workspaces: {
  [WEB]: { projectKey: 'WEB', nextId: 10 }, [API]: { projectKey: 'API', nextId: 20 },
} });
const ids = (issues: readonly IssueCard[]) => issues.map((issue) => issue.id).sort();
const link = (slug: string, number: number) => ({ number, url: `https://github.com/${slug}/issues/${number}`, repo: slug, syncedAt: 1 });

beforeEach(() => {
  Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true });
  github = { [WEB]: [], [API]: [] };
  calls = [];
  resetIssuesGithubForTests();
  setIssuesGithubMode('mirror');
  setLocalServerAvailableForTests(true);
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith('/api/workspace/repos')) {
      const target = new URL(url, 'http://x').searchParams.get('checkout') ?? WEB;
      return json({ ok: true, repos: target === API ? [apiRepo] : several ? [webRepo, apiFromWeb] : [webRepo] });
    }
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    if (!url.startsWith('/api/git')) return json({ ok: false });
    calls.push(body);
    const dir = body.repo === '@api' || body.cwd === API ? API : WEB;
    const slug = dir === API ? 'acme/api' : 'acme/web';
    const row = (number: number) => ({ number, title: `${slug} ${number}`, body: '', state: 'open',
      url: `https://github.com/${slug}/issues/${number}`, labels: [], updatedAt: 5 });
    if (body.op === 'issueList') return json({ ok: true, issues: github[dir].map(row) });
    if (body.op === 'issueBatch') return json({ ok: true, issues: (body.numbers as number[]).map(row) });
    if (body.op === 'issueView') return json({ ok: true, issue: row(body.number as number) });
    if (body.op === 'issueEdit') return json({ ok: true });
    if (body.op === 'issueCreate') return json({ ok: true, number: 77, url: `https://github.com/${slug}/issues/77` });
    return json({ ok: false, error: `unexpected ${String(body.op)}` }, 400);
  };
  open(true);
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (previousNavigator) Object.defineProperty(globalThis, 'navigator', previousNavigator);
  resetIssuesGithubForTests();
  setLocalServerAvailableForTests(false);
  setIssuesStateForTests({ version: 2, nextId: 1, issues: [], workspaces: {} });
  resetWorkspaceStateForTests();
  invalidateWorkspaceReposCache();
});

describe('which issues belong to the workspace', () => {
  const issues = () => [
    card({ id: 'WEB-1', labels: ['ui'] }), card({ id: 'API-1', workspacePath: API, labels: ['db'] }),
    card({ id: 'OPS-1', workspacePath: '/code/ops' }), card({ id: 'WEB-2', workspacePath: `${WEB}/packages/x` }),
  ];

  test('every list and count covers the issues of every folder', () => {
    store(issues());
    assert.deepEqual(ids(collectIssues({ workspacePath: WEB })), ['API-1', 'WEB-1']);
    assert.deepEqual(ids(collectIssues({ workspacePath: WEB, includeSubWorkspaces: true })), ['API-1', 'WEB-1', 'WEB-2']);
    assert.equal(countOpenIssues({ workspacePath: WEB }), 2);
    assert.deepEqual(ids(sidebarIssues(listIssues(), WEB, getIssuesTaxonomySync(), 'all', '')), ['API-1', 'WEB-1', 'WEB-2']);
    assert.deepEqual(collectIssueLabelSuggestions('API-1'), ['db', 'ui']);
  });

  test('an added folder named on its own means only that folder', () => {
    store(issues());
    assert.deepEqual(ids(collectIssues({ workspacePath: API })), ['API-1']);
  });

  test('with one folder the lists are what they always were', () => {
    open(false);
    store(issues());
    assert.deepEqual(ids(collectIssues({ workspacePath: WEB })), ['WEB-1']);
    assert.equal(countOpenIssues({ workspacePath: WEB }), 1);
    assert.deepEqual(collectIssueLabelSuggestions('WEB-1'), ['ui']);
    assert.equal(issueFolderLabel(listIssues()[0]), '');
    assert.deepEqual(issueFolderFilters(), []);
    assert.equal(issueWorkspaceMatcher('')(''), true);
    assert.equal(issueWorkspaceMatcher('')(WEB), false);
  });

  test('looking at issues through a workspace and leaving it changes nothing in the store', async () => {
    open(false);
    store(issues());
    const before = JSON.stringify(getIssuesSnapshot());
    open(true);
    collectIssues({ workspacePath: WEB, includeSubWorkspaces: true });
    await executeIssueTool('issue_get_state', {});
    await scopesForIssue(findIssueById('API-1')!);
    open(false);
    assert.equal(JSON.stringify(getIssuesSnapshot()), before);
  });

  test('a folder filter shows issues stored there and issues that target it', () => {
    const [web, api] = issueFolderFilters();
    const filter = (value: typeof web) => ({ ...value, repoWorkspacePath: WEB, repos: [webRepo, apiFromWeb] });
    const both = card({ repos: ['.', '@api'] });
    assert.equal(issueInSubWorkspace(both, filter(web)), true);
    assert.equal(issueInSubWorkspace(both, filter(api)), true);
    assert.equal(issueInSubWorkspace(card({ repos: ['@api'] }), filter(web)), true);
    assert.equal(issueInSubWorkspace(card({}), filter(api)), false);
    assert.equal(issueInSubWorkspace(card({ workspacePath: API }), filter(api)), true);
    assert.equal(issueInSubWorkspace(card({ workspacePath: API }), filter(web)), false);
  });

  test('rows name the folder, and say when a target has left', () => {
    const context = { workspacePath: WEB, workspaceLabel: 'web', repos: [webRepo, apiFromWeb] };
    const labels = (issue: IssueCard, at = context) => issueWorkspaceTargets(issue, at).map((target) => target.label);
    assert.deepEqual(labels(card({})), ['web']);
    assert.deepEqual(labels(card({ workspacePath: API })), ['api']);
    assert.deepEqual(labels(card({ repos: ['.', '@api'] })), ['web', 'api']);
    assert.deepEqual(labels(card({ repos: ['@gone'] })), ['gone (not in this workspace)']);
  });

  test('work on an added folder’s issue runs here, with paths agents can use', () => {
    const issue = card({ id: 'API-1', workspacePath: API, codeRefs: [{ path: 'src/a.ts', startLine: 3, addedAt: 0 }] as IssueCard['codeRefs'] });
    assert.equal(issueRunWorkspacePath(issue), WEB);
    assert.equal(issueRunWorkspacePath(card({ workspacePath: '/code/ops' })), '/code/ops');
    assert.equal(issueFilePath(issue, 'src/a.ts'), '/code/api/src/a.ts');
    assert.equal(issueFilePath(card({}), 'src/a.ts'), 'src/a.ts');
    assert.equal(issueCodeRefsToLaunch(issue)[0].path, '/code/api/src/a.ts');
    assert.match(buildIssueContextBlock(issue), /Folder: @api \(\/code\/api\)[\s\S]*- \/code\/api\/src\/a\.ts:3/);
    assert.doesNotMatch(buildIssueContextBlock(card({})), /Folder:/);
  });
});

describe('issue tools across folders', () => {
  beforeEach(() => store([card({ id: 'WEB-1' }), card({ id: 'API-1', workspacePath: API })]));

  test('issue_add files in the main folder unless one is named', async () => {
    const main = JSON.parse(await executeIssueTool('issue_add', { title: 'A' }));
    assert.equal(main.id, 'WEB-10');
    assert.equal(main.workspacePath, WEB);
    const api = JSON.parse(await executeIssueTool('issue_add', { title: 'B', folder: '@api', repos: ['@api'] }));
    assert.equal(api.id, 'API-20');
    assert.equal(api.workspacePath, API);
    assert.deepEqual(api.repos, ['.'], 'ids are stored relative to the issue’s folder');
    assert.match(await executeIssueTool('issue_add', { title: 'C', folder: 'ops' }), /^Error: unknown folder "ops"; this workspace has: web, @api$/);
  });

  test('@api is a valid target for a main-folder issue, and a lost target can stay', async () => {
    const created = JSON.parse(await executeIssueTool('issue_add', { title: 'A', repos: ['.', '@api'] }));
    assert.deepEqual(created.repos, ['.', '@api']);
    assert.match(await executeIssueTool('issue_add', { title: 'B', repos: ['@ops'] }), /unknown repo "@ops"; this workspace has: \., @api/);
    open(false);
    const kept = JSON.parse(await executeIssueTool('issue_update', { issue_id: created.id, repos: ['@api'] }));
    assert.deepEqual(kept.repos, ['@api']);
    assert.match(await executeIssueTool('issue_update', { issue_id: 'WEB-1', repos: ['@api'] }), /unknown repo/);
  });

  test('search rows say which folder, and a repo filter respects it', async () => {
    const all = JSON.parse(await executeIssueV2Tool('issue_search', {}));
    assert.deepEqual(all.issues.map((row: { id: string; folder: string }) => [row.id, row.folder]).sort(), [['API-1', '@api'], ['WEB-1', 'web']]);
    const api = JSON.parse(await executeIssueV2Tool('issue_search', { repo: '@api' }));
    assert.deepEqual(api.issues.map((row: { id: string }) => row.id), ['API-1']);
    open(false);
    const one = JSON.parse(await executeIssueV2Tool('issue_search', {}));
    assert.deepEqual(one.issues.map((row: object) => Object.keys(row).includes('folder')), [false]);
  });
});

describe('GitHub across folders', () => {
  test('issues already imported in api are not imported again', async () => {
    store([card({ id: 'API-1', workspacePath: API, github: link('acme/api', 5) })]);
    github = { [WEB]: [5], [API]: [5, 6] };
    const result = await importGithubIssues({ userInitiated: true });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.imported, 2);
    assert.equal(result.skipped, 1);
    const added = listIssues().filter((issue) => issue.id !== 'API-1');
    assert.deepEqual(added.map((issue) => [issue.workspacePath, issue.github?.url]).sort(), [
      [API, 'https://github.com/acme/api/issues/6'], [WEB, 'https://github.com/acme/web/issues/5'],
    ], 'api keeps its own tracker, and web#5 is a different issue');
    assert.equal((await importGithubIssues({ userInitiated: true })).imported, 0);
  });

  test('a repo with no linked issues goes to the main folder, and only once', async () => {
    store([card({ id: 'API-1', workspacePath: API })]);
    github = { [WEB]: [], [API]: [6] };
    assert.equal((await importGithubIssues({ userInitiated: true })).imported, 1);
    const issue = listIssues().find((row) => row.github)!;
    assert.equal(issue.workspacePath, WEB);
    assert.deepEqual(issue.repos, ['@api']);
    assert.equal((await importGithubIssues({ userInitiated: true })).imported, 0);
    assert.deepEqual((await scopesForIssue(issue)).map(({ cwd, repo }) => ({ cwd, repo })), [{ cwd: WEB, repo: '@api' }]);
  });

  test('a link saved under the repo’s old owner is still the same issue', async () => {
    store([card({ id: 'WEB-1', github: link('old-acme/web', 5) })]);
    github = { [WEB]: [5], [API]: [] };
    assert.equal((await importGithubIssues({ userInitiated: true })).imported, 0);
  });

  test('syncing all workspaces imports an added folder once', async () => {
    store([card({ id: 'API-1', workspacePath: API, github: { ...link('acme/api', 5), localUpdatedAt: 10, remoteUpdatedAt: 5 } as IssueCard['github'] })]);
    github = { [WEB]: [], [API]: [5, 6] };
    const result = await syncAllIssuesWithGithub({ scope: 'all' });
    assert.deepEqual(result.errors, []);
    assert.equal(result.imported, 1);
    assert.equal(calls.filter((call) => call.op === 'issueList').length, 2, 'one list per repo');
  });

  test('a new issue is published to its own folder’s repo', async () => {
    store([card({ id: 'WEB-1' }), card({ id: 'API-1', workspacePath: API })]);
    assert.equal((await syncIssueWithGithub('WEB-1')).ok, true);
    assert.equal((await syncIssueWithGithub('API-1')).ok, true);
    assert.deepEqual(calls.filter((call) => call.op === 'issueCreate').map((call) => [call.cwd, call.repo]), [[WEB, undefined], [API, undefined]]);
  });

  test('when the target folder leaves, the target stays and sync pauses without touching GitHub', async () => {
    store([card({ id: 'WEB-1', repos: ['@api'], github: link('acme/api', 5) }), card({ id: 'WEB-2', repos: ['@api'] })]);
    open(false);
    for (const id of ['WEB-1', 'WEB-2']) {
      const outcome = await syncIssueWithGithub(id);
      assert.equal(outcome.paused, true);
      assert.match(outcome.error ?? '', /not in this workspace\. Sync is paused/);
    }
    const all = await syncAllIssuesWithGithub();
    assert.deepEqual(all.errors, []);
    assert.deepEqual(calls.filter((call) => call.op !== 'issueList'), []);
    assert.deepEqual(findIssueById('WEB-1')?.repos, ['@api']);
    assert.equal(findIssueById('WEB-1')?.github?.number, 5);
    open(true);
    assert.equal((await scopesForIssue(findIssueById('WEB-1')!))[0].repo, '@api');
  });

  test('web#5 is imported even when a main-folder issue is linked to api#5', async () => {
    store([card({ id: 'WEB-1', repos: ['@api'], github: link('acme/api', 5) })]);
    github = { [WEB]: [5], [API]: [5] };
    assert.equal((await importGithubIssues({ userInitiated: true })).imported, 1);
    open(false);
    assert.equal((await importGithubIssues({ userInitiated: true })).imported, 0);
  });

  test('an unreadable repository list never falls back to the main repo', async () => {
    store([card({ id: 'WEB-1', github: link('acme/api', 5) })]);
    const working = globalThis.fetch;
    globalThis.fetch = async (input, init) => String(input).startsWith('/api/workspace/repos') ? json({ ok: false }, 500) : working(input, init);
    const outcome = await syncIssueWithGithub('WEB-1');
    assert.equal(outcome.ok, false);
    assert.equal(outcome.paused, undefined);
    assert.deepEqual(calls, []);
  });
});

test('new issues without a folder go to the main one', () => {
  store([]);
  assert.equal(addIssue({ title: 'x' }).workspacePath, WEB);
});

test("a named workspace's main folder still numbers its issues after the folder", () => {
  store([]);
  const folders: WorkspaceFolder[] = [{ id: '.', name: 'web', path: WEB, isMain: true }, { id: 'api', name: 'api', path: API, isMain: false }];
  setWorkspaceFromServer({ path: WEB, label: 'Shop', isDefault: false, folders });
  assert.equal(getWorkspaceProjectKey(WEB), 'WEB');
  assert.equal(getWorkspaceProjectKey(API), 'API');
  open(true);
});
