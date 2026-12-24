/** Which repository each file of a chat is judged by and committed to. */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import type { Chat } from '../../src/types.ts';
import type { FileChangeSummary } from '../../src/usage/code-change-ledger.ts';
import { resetWorkspaceStateForTests, setWorkspaceFromServer } from '../../src/state/workspace.ts';
import { deriveShipState, pendingChangeRows, type ShipGitFacts } from '../../src/ui/code-change-ship-state.ts';
import { groupCommitTargets } from '../../src/ui/code-change-commit-targets.ts';

const row = (path: string, workspacePath?: string): FileChangeSummary => ({ path, workspacePath, additions: 1, deletions: 0, diffChunks: [] });
const repo = (id: string, absPath: string, extra = {}) => ({ id, relPath: id, absPath, isRoot: id === '.', remote: null, ...extra });
const WEB = repo('.', '/work/web');
const API = repo('@api', '/code/api', { folderId: 'api', folderName: 'api' });
const chat = (extra = {}) => ({ id: 'c', history: [], ...extra }) as unknown as Chat;
const facts = (web: string[] | null, api: string[] | null, extra: Partial<ShipGitFacts> = {}): ShipGitFacts => ({
  changedPaths: web && new Set(web), branch: 'main', trunk: 'main', branchAhead: 0, pullRequests: [],
  others: [{ absPath: '/code/api', branch: 'main', changedPaths: api && new Set(api) }], ...extra,
});
const paths = (rows: FileChangeSummary[]) => rows.map((item) => item.path);

beforeEach(() => {
  setWorkspaceFromServer({ path: '/work/web', label: 'web', isDefault: false, folders: [
    { id: '.', name: 'web', path: '/work/web', isMain: true, exists: true },
    ...['api', 'notes'].map((name) => ({ id: name, name, path: `/code/${name}`, isMain: false, exists: true })),
  ] } as never);
});
afterEach(() => resetWorkspaceStateForTests());

test('the same path in two repositories goes to the one it was changed in', () => {
  assert.deepEqual(groupCommitTargets([row('README.md', '/code/api'), row('README.md', '/work/web'), row('src/b.ts', '/code/api')], '/work/web', [WEB, API]), [
    { cwd: '/work/web', label: 'web', stage: [{ cwd: '/work/web', paths: ['README.md'] }] },
    { cwd: '/code/api', label: 'api', stage: [{ cwd: '/code/api', paths: ['README.md', 'src/b.ts'] }] },
  ]);
});

test('absolute paths of a change across folders are made relative to their repository', () => {
  const targets = groupCommitTargets([row('/code/api/src/b.ts', '/work/web'), row('a.ts', '/work/web')], '/work/web', [WEB, API]);
  assert.deepEqual(targets.map((target) => target.stage), [[{ cwd: '/work/web', paths: ['a.ts'] }], [{ cwd: '/code/api', paths: ['src/b.ts'] }]]);
});

test('two folders of one repository are staged separately and committed once', () => {
  const shared = repo('.', '/mono/web', { alsoAt: ['/mono/api'] });
  setWorkspaceFromServer({ path: '/mono/web', label: 'web', isDefault: false } as never);
  assert.deepEqual(groupCommitTargets([row('a.ts', '/mono/web'), row('b.ts', '/mono/api')], '/mono/web', [shared]), [
    { cwd: '/mono/web', label: 'Workspace root', stage: [{ cwd: '/mono/web', paths: ['a.ts'] }, { cwd: '/mono/api', paths: ['b.ts'] }] },
  ]);
});

test('a file in a folder without Git is never staged in the main repository', () => {
  assert.deepEqual(groupCommitTargets([row('todo.md', '/code/notes')], '/work/web', [WEB, API]), []);
});

test('files recorded before the project moved still commit in it', () => {
  assert.deepEqual(groupCommitTargets([row('a.ts', '/old/web')], '/work/web', [])[0]?.stage, [{ cwd: '/work/web', paths: ['a.ts'] }]);
});

test("a thread's own copies are committed, not the live folders", () => {
  const copies = [repo('.', '/trees/one/web'), repo('@api', '/trees/one/api', { folderId: 'api', folderName: 'api' })];
  const targets = groupCommitTargets([row('a.ts', '/trees/one/web'), row('b.ts', '/trees/one/api'), row('c.ts', '/code/api')], '/trees/one/web', copies);
  assert.deepEqual(targets.map((target) => [target.cwd, target.label, target.stage[0]!.paths]), [
    ['/trees/one/web', 'web', ['a.ts']], ['/trees/one/api', 'api', ['b.ts']],
  ]);
});

test('a file left uncommitted in the second repository keeps the card on Commit', () => {
  const rows = [row('src/a.ts', '/work/web'), row('src/b.ts', '/code/api')];
  const state = deriveShipState({ chat: chat({ codeChangeShipHandled: true }), rows, cwd: '/work/web', facts: facts([], ['/code/api/src/b.ts']) });
  assert.equal(state.kind, 'uncommitted');
  assert.deepEqual(state.kind === 'uncommitted' && paths(state.pending), ['src/b.ts']);
  const done = deriveShipState({ chat: chat({ codeChangeShipHandled: true }), rows, cwd: '/work/web', facts: facts([], []) });
  assert.deepEqual(done, { kind: 'committed', branch: 'main', onTrunk: true });
});

test('the committed label names a branch only when every repository is on it', () => {
  const label = (rows: FileChangeSummary[]) => {
    const state = deriveShipState({ chat: chat({ codeChangeShipHandled: true }), rows, cwd: '/work/web',
      facts: facts([], [], { others: [{ absPath: '/code/api', branch: 'feat/rates', changedPaths: new Set() }] }) });
    return state.kind === 'committed' ? state.branch : null;
  };
  assert.equal(label([row('a.ts', '/work/web')]), 'main');
  assert.equal(label([row('b.ts', '/code/api')]), 'feat/rates');
  assert.equal(label([row('a.ts', '/work/web'), row('b.ts', '/code/api')]), '');
});

test('until the second repository is read, its files count as uncommitted', () => {
  const rows = [row('a.ts', '/work/web'), row('b.ts', '/code/api')];
  assert.deepEqual(paths(pendingChangeRows(chat(), rows, '/work/web', facts([], null))), ['b.ts']);
  assert.deepEqual(paths(pendingChangeRows(chat({ codeChangeShipHandled: true }), rows, '/work/web', facts([], null))), []);
  assert.deepEqual(paths(pendingChangeRows(chat(), rows, '/work/web', null)), ['a.ts', 'b.ts']);
});

test('files of another worktree or a folder without Git are left out once a repository is known', () => {
  const rows = [row('a.ts', '/work/web'), row('a.ts', '/trees/old'), row('todo.md', '/code/notes')];
  assert.deepEqual(pendingChangeRows(chat(), rows, '/work/web', facts(['/work/web/a.ts'], [])).map((item) => item.workspacePath), ['/work/web']);
});
