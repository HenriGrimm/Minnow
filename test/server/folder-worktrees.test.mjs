/**
 * Worktree chats in a workspace of several folders: one checkout per repository,
 * merged and removed one at a time.
 */

import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createChatWorktree, enableChatWorktree, refreshChatWorktreeDependencies, removeChatWorktree } from '../../server/worktree/worktree-ops.js';
import { mergeChatWorktree, mergeCheckouts } from '../../server/worktree/merge-chat.js';
import { copyFolder, folderCopiesStatus, removeCheckouts, verifyFolderCopies } from '../../server/worktree/folder-copies.js';
import { describeFolders, planChatFolders, planFolderSet, readSharedChoice, saveSharedChoice } from '../../server/worktree/folder-plan.js';
import { MIRROR_MANIFEST, isSafeMount, parseManifest, readManifestSync } from '../../server/worktree/worktree-manifest.js';
import { handleWorktreeRequest } from '../../server/worktree/middleware.js';
import { getChatWorktreePath } from '../../server/worktree/paths.js';
import { resetMinnowHomeCache } from '../../server/config/home.js';
import { runWithToolContext } from '../../server/runtime/path-access.js';
import { foldersBeside } from '../../server/workspace/checkout-folders.js';
import { addWorkspaceFolder } from '../../server/workspace/folders.js';
import { invalidateWorkspaceRepos } from '../../server/workspace/repos.js';

const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const exists = (target) => fs.access(target).then(() => true, () => false);
const read = async (...parts) => (await fs.readFile(path.join(...parts), 'utf8')).trim();
const branches = (repo) => git(repo, 'branch', '--format=%(refname:short)').split('\n').filter(Boolean);

async function makeRepo(dir, files = { 'file.txt': 'one\n' }, branch = 'main') {
  await fs.mkdir(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', branch);
  git(dir, 'config', 'user.name', 'Test');
  git(dir, 'config', 'user.email', 'test@example.com');
  for (const [file, body] of Object.entries(files)) {
    await fs.mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await fs.writeFile(path.join(dir, file), body);
  }
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'initial');
}
async function commit(dir, file, body, message) {
  await fs.writeFile(path.join(dir, file), body);
  git(dir, 'add', '.');
  git(dir, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', message);
}

describe('worktree chats across workspace folders', () => {
  let tmp, web, api, assets, oldHome, count = 0;
  const inWeb = (fn) => runWithToolContext(fn, { workspaceRoot: web });
  const enable = (chatId, extra = {}) => inWeb(() => enableChatWorktree({ chatId, title: 'Rate limits', ...extra }));

  before(() => { oldHome = process.env.MINNOW_HOME; });
  // A workspace of its own per test: web is the main folder, api its neighbour, assets has no Git.
  beforeEach(async () => {
    if (tmp) await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
    tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), `mn-folders-${++count}-`)));
    process.env.MINNOW_HOME = path.join(tmp, 'home');
    resetMinnowHomeCache();
    web = path.join(tmp, 'code', 'web');
    api = path.join(tmp, 'code', 'api');
    assets = path.join(tmp, 'design assets');
    await fs.mkdir(process.env.MINNOW_HOME, { recursive: true });
    await makeRepo(web);
    await makeRepo(api, { 'file.txt': 'one\n' }, 'develop');
    await fs.mkdir(assets);
    for (const folder of [api, assets]) await addWorkspaceFolder(web, folder);
    invalidateWorkspaceRepos();
  });
  after(async () => {
    if (oldHome === undefined) delete process.env.MINNOW_HOME;
    else process.env.MINNOW_HOME = oldHome;
    resetMinnowHomeCache();
    await fs.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  });

  test('every Git folder gets its own copy side by side; the rest stays shared', async () => {
    const result = await enable('c1');
    assert.equal(result.ok, true, result.error);
    const slot = getChatWorktreePath('c1', web);
    // The relative layout survives, so `file:../api` still finds the copy.
    assert.equal(result.path, path.join(slot, 'web'));
    assert.equal(path.resolve(result.path, '../api'), path.join(slot, 'api'));
    for (const name of ['web', 'api']) assert.equal(git(path.join(slot, name), 'symbolic-ref', '--short', 'HEAD'), result.branch);
    const beside = foldersBeside(web, result.path);
    assert.deepEqual(beside.map((row) => [row.id, row.path, row.shared]),
      [['api', path.join(slot, 'api'), false], ['design-assets', assets, true]]);
    const { manifest } = readManifestSync(slot);
    assert.equal(manifest.version, 2);
    assert.deepEqual(manifest.repos.map((row) => [row.id, row.mount, row.baseBranch]), [['.', 'web', 'main'], ['@api', 'api', 'develop']]);
    await verifyFolderCopies(web, result.path);
    // Asking again finds the same checkouts.
    const again = await enable('c1');
    assert.deepEqual([again.path, again.branch], [result.path, result.branch]);
    assert.deepEqual((await refreshChatWorktreeDependencies(slot)).failed, []);
  });

  test('a single-folder choice, or workspace, keeps the plain checkout', async () => {
    await saveSharedChoice(web, 'c1', ['api']);
    const result = await enable('c1');
    assert.equal(result.path, getChatWorktreePath('c1', web));
    assert.match(result.branch, /^minnow\/rate-limits-\d{6}$/);
    assert.equal(foldersBeside(web, result.path).every((row) => row.shared), true);
    // Remembered for the next chat in this workspace, but never over a chat's own choice.
    assert.deepEqual(await readSharedChoice(web, 'other'), ['api']);
    await saveSharedChoice(web, 'other', []);
    assert.deepEqual(await readSharedChoice(web, 'c1'), ['api']);
    assert.equal(await planChatFolders(api, 'x'), null);
  });

  test('folders that are far apart are mounted by id', async () => {
    const far = path.join(tmp, 'a', 'b', 'c', 'd', 'api');
    await makeRepo(far);
    const folder = await addWorkspaceFolder(web, far);
    const result = await enable('c1');
    assert.equal(result.ok, true, result.error);
    const { manifest } = readManifestSync(getChatWorktreePath('c1', web));
    assert.equal(folder.id, 'api-2');
    assert.deepEqual(manifest.folders.map((row) => [row.id, row.mount]), [['api', 'api'], ['api-2', 'api-2']]);
    const facts = await describeFolders(web, [folder]);
    const plan = planFolderSet(web, facts);
    assert.deepEqual([plan.base, plan.main, plan.folders[0].mount], [null, 'web', 'api-2']);
  });

  test('a folder inside a repo, and one that holds several', async () => {
    const mono = path.join(tmp, 'mono'), group = path.join(tmp, 'services');
    await makeRepo(mono, { 'packages/core/index.js': 'one\n', 'root.txt': 'root\n' });
    await makeRepo(path.join(group, 'auth'));
    await makeRepo(path.join(group, 'mail'));
    await addWorkspaceFolder(web, path.join(mono, 'packages', 'core'));
    await addWorkspaceFolder(web, group);
    invalidateWorkspaceRepos();
    const result = await enable('c1');
    assert.equal(result.ok, true, result.error);
    const slot = getChatWorktreePath('c1', web);
    const at = Object.fromEntries(foldersBeside(web, result.path).map((row) => [row.id, row]));
    assert.equal(await read(at.core.path, 'index.js'), 'one');
    assert.equal(git(at.core.path, 'rev-parse', '--show-prefix'), 'packages/core/');
    assert.equal(at.services.shared, false);
    for (const name of ['auth', 'mail']) assert.equal(git(path.join(at.services.path, name), 'symbolic-ref', '--short', 'HEAD'), result.branch);
    const tops = readManifestSync(slot).manifest.repos.map((row) => row.mount);
    assert.equal(tops.some((a) => tops.some((b) => a !== b && b.startsWith(`${a}/`))), false, 'no checkout inside another');
    const status = await folderCopiesStatus(web, result.path);
    assert.deepEqual(status.repos.map((row) => row.name), ['web', 'api', 'core', 'services/auth', 'services/mail']);
  });

  test('a main folder of repos keeps its mirror inside the container', async () => {
    const group = path.join(tmp, 'code', 'apps');
    await makeRepo(path.join(group, 'one'));
    await makeRepo(path.join(group, 'two'));
    await addWorkspaceFolder(group, api);
    invalidateWorkspaceRepos();
    const run = (fn) => runWithToolContext(fn, { workspaceRoot: group });
    const result = await run(() => enableChatWorktree({ chatId: 'c1', title: 'Both' }));
    assert.equal(result.ok, true, result.error);
    const slot = getChatWorktreePath('c1', group);
    assert.equal(result.path, path.join(slot, 'apps'));
    assert.equal(readManifestSync(result.path).manifest.version, 1);
    assert.deepEqual(readManifestSync(slot).manifest.repos.map((row) => row.mount), ['apps/one', 'apps/two', 'api']);
    await commit(path.join(result.path, 'one'), 'file.txt', 'two\n', 'one change');
    await commit(path.join(slot, 'api'), 'file.txt', 'two\n', 'api change');
    const merged = await run(() => mergeChatWorktree({ chatId: 'c1', branch: result.branch, targetBranch: 'main' }));
    assert.equal(merged.ok, true, merged.error);
    assert.equal(merged.removed, true, merged.cleanupError);
    assert.equal(await read(group, 'one', 'file.txt'), 'two');
    assert.equal(await read(api, 'file.txt'), 'two');
    assert.equal(await exists(slot), false);
  });

  test('one repo merges while another conflicts, and only the rest is retried', async () => {
    const { path: checkout, branch } = await enable('c1');
    const apiCopy = foldersBeside(web, checkout)[0].path;
    await commit(checkout, 'file.txt', 'agent web\n', 'web change');
    await commit(apiCopy, 'file.txt', 'agent api\n', 'api change');
    await commit(api, 'file.txt', 'user api\n', 'user change');
    const apiHead = git(api, 'rev-parse', 'HEAD');
    // Nothing the chat did has reached a live folder yet.
    assert.equal(await read(web, 'file.txt'), 'one');
    assert.equal(await read(api, 'file.txt'), 'user api');

    const first = await inWeb(() => mergeChatWorktree({ chatId: 'c1', branch, targetBranch: 'main' }));
    assert.equal(first.ok, false);
    assert.equal(first.conflict, true);
    assert.match(first.error, /^api: /);
    assert.deepEqual(first.repos.map((row) => [row.repo, row.ok, row.target]), [['.', true, 'main'], ['@api', false, 'develop']]);
    assert.equal(await read(web, 'file.txt'), 'agent web');
    assert.equal(git(api, 'rev-parse', 'HEAD'), apiHead);
    assert.equal(git(api, 'status', '--porcelain'), '');
    assert.equal(await read(apiCopy, 'file.txt'), 'agent api');

    // The agent resolves it in its own copy; web has nothing left to merge.
    assert.throws(() => git(apiCopy, '-c', 'user.name=Test', '-c', 'user.email=t@e.st', 'merge', 'develop'));
    await commit(apiCopy, 'file.txt', 'both\n', 'resolve');
    const webHead = git(web, 'rev-parse', 'main');
    const second = await mergeCheckouts({ main: web, checkout, keepWorktree: true });
    assert.equal(second.ok, true, second.error);
    assert.deepEqual(second.repos.map((row) => Boolean(row.unchanged)), [true, false]);
    assert.equal(await read(api, 'file.txt'), 'both');
    assert.equal(git(web, 'rev-parse', 'main'), webHead);
    assert.equal(await exists(checkout), true);
  });

  test('merging asks for uncommitted work first, per chosen repository', async () => {
    const { path: checkout } = await enable('c1');
    const apiCopy = foldersBeside(web, checkout)[0].path;
    await commit(checkout, 'file.txt', 'agent web\n', 'web change');
    await fs.writeFile(path.join(apiCopy, 'file.txt'), 'half done\n');
    const all = await mergeCheckouts({ main: web, checkout });
    assert.match(all.error, /Commit the changes in api/);
    assert.equal(await read(web, 'file.txt'), 'one');
    const one = await mergeCheckouts({ main: web, checkout, repos: ['.'] });
    assert.equal(one.ok, true, one.error);
    assert.equal(one.removed, false);
    assert.equal(await read(apiCopy, 'file.txt'), 'half done');
  });

  test('a failure in one repo takes back every worktree and branch', async () => {
    const slot = getChatWorktreePath('c1', web);
    const before = [branches(web), branches(api)];
    // Git can't create `taken/x` in api while a branch called `taken` exists.
    git(api, 'branch', 'taken');
    const failed = await inWeb(() => createChatWorktree({ chatId: 'c1', branch: 'taken/x', requireNewBranch: true, prepareDependencies: false }));
    assert.equal(failed.ok, false);
    assert.match(failed.error, /@api/);
    assert.equal(await exists(slot), false);
    assert.deepEqual(branches(web), before[0]);
    assert.deepEqual(branches(api), [...before[1], 'taken'].sort());
    for (const repo of [web, api]) assert.equal(git(repo, 'worktree', 'list').split('\n').length, 1);

    // A directory that is already there is never adopted or removed.
    await fs.mkdir(slot, { recursive: true });
    await fs.writeFile(path.join(slot, 'mine.txt'), 'keep');
    const plan = await planChatFolders(web, 'c1');
    const occupied = await inWeb(() => createChatWorktree({ chatId: 'c1', branch: 'other', folderSet: plan, requireNewBranch: true, prepareDependencies: false }));
    assert.equal(occupied.ok, false);
    assert.equal(await read(slot, 'mine.txt'), 'keep');
  });

  test('a folder added later is shared until the chat gets its own copy', async () => {
    await saveSharedChoice(web, 'plain', ['api']);
    for (const chatId of ['plain', 'set']) {
      const { path: checkout, branch } = await enable(chatId);
      const extra = path.join(tmp, 'code', `docs-${chatId}`);
      await makeRepo(extra);
      const folder = await addWorkspaceFolder(web, extra);
      const beside = () => foldersBeside(web, checkout).find((row) => row.id === folder.id);
      assert.deepEqual([beside().path, beside().shared], [extra, true]);
      const copied = await copyFolder({ main: web, checkout, folderId: folder.id });
      assert.equal(copied.ok, true, copied.error);
      assert.equal(copied.warning, undefined);
      assert.deepEqual([beside().path, beside().shared], [copied.path, false]);
      assert.equal(git(copied.path, 'symbolic-ref', '--short', 'HEAD'), branch);
      // The main checkout never moves, and the copy keeps the layout where there is one to keep.
      assert.equal(git(checkout, 'rev-parse', '--is-inside-work-tree'), 'true');
      if (chatId === 'set') assert.equal(copied.path, path.resolve(checkout, `../docs-${chatId}`));
      await verifyFolderCopies(web, checkout);
      assert.equal((await copyFolder({ main: web, checkout, folderId: folder.id })).ok, false);
      assert.equal((await copyFolder({ main: web, checkout, folderId: 'design-assets' })).ok, false);
      // Back to the shared folder.
      const removed = await removeCheckouts({ main: web, checkout, folders: [folder.id] });
      assert.equal(removed.ok, true, removed.error);
      assert.deepEqual([beside().path, beside().shared], [extra, true]);
      assert.equal(await exists(checkout), true);
      await verifyFolderCopies(web, checkout);
    }
    await assert.rejects(copyFolder({ main: web, checkout: web, folderId: 'api' }), /shared folders/);
  });

  test('a missing or replaced copy is an error, never the live folder', async () => {
    const { path: checkout } = await enable('c1');
    const copy = () => foldersBeside(web, checkout)[0];
    const at = copy().path;
    await fs.rename(at, `${at}-moved`);
    await assert.rejects(verifyFolderCopies(web, checkout), /own copy of api is missing/);
    assert.equal(copy().path, at);
    // An unrelated repository in its place is not the copy.
    await makeRepo(at);
    await assert.rejects(verifyFolderCopies(web, checkout), /own copy of api/);
    await fs.rm(at, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    const dropped = await removeCheckouts({ main: web, checkout, folders: ['api'] });
    assert.equal(dropped.ok, true, dropped.error);
    assert.equal(copy().shared, true);
    await verifyFolderCopies(web, checkout);
  });

  test('deleting the folder that holds later copies does not expose the live ones', async () => {
    await saveSharedChoice(web, 'c1', ['api']);
    const { path: checkout } = await enable('c1');
    const { path: copy } = await copyFolder({ main: web, checkout, folderId: 'api' });
    await fs.rm(path.dirname(copy), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    assert.deepEqual(foldersBeside(web, checkout), []);
    await assert.rejects(verifyFolderCopies(web, checkout), /missing or damaged/);
    const status = await folderCopiesStatus(web, checkout);
    assert.deepEqual([status.damaged, status.canReset], [true, true]);
    assert.equal((await removeCheckouts({ main: web, checkout, folders: ['api'] })).ok, true);
    assert.equal(foldersBeside(web, checkout)[0].path, api);
  });

  test('removal never drops uncommitted work, and names unmerged commits', async () => {
    const { path: checkout, branch } = await enable('c1');
    const slot = path.dirname(checkout), apiCopy = path.join(slot, 'api');
    // A dependency link into the live folder must not be followed.
    await fs.mkdir(path.join(api, 'deps'));
    await fs.writeFile(path.join(api, 'deps', 'keep.txt'), 'live');
    await fs.writeFile(path.join(git(apiCopy, 'rev-parse', '--path-format=absolute', '--git-common-dir'), 'info', 'exclude'), 'deps\n');
    await fs.symlink(path.join(api, 'deps'), path.join(apiCopy, 'deps'), 'junction');
    await fs.writeFile(path.join(apiCopy, 'new.txt'), 'not committed');
    const refused = await inWeb(() => removeChatWorktree({ chatId: 'c1' }));
    assert.deepEqual([refused.ok, refused.code, refused.names], [false, 'dirty', ['api']]);
    assert.equal(await read(apiCopy, 'new.txt'), 'not committed');

    await commit(apiCopy, 'new.txt', 'committed', 'api work');
    const removed = await inWeb(() => removeChatWorktree({ chatId: 'c1' }));
    assert.equal(removed.ok, true, removed.error);
    assert.deepEqual(removed.kept, [{ name: 'api', branch, commits: 1 }]);
    assert.equal(await exists(slot), false);
    assert.equal(git(api, 'log', '-1', '--format=%s', branch), 'api work');
    assert.equal(await read(api, 'deps', 'keep.txt'), 'live');
    assert.equal(git(api, 'worktree', 'list').split('\n').length, 1);
  });

  test('discarding is explicit, and files beside the checkouts are left alone', async () => {
    const { path: checkout } = await enable('c1');
    const slot = path.dirname(checkout);
    await fs.writeFile(path.join(checkout, 'file.txt'), 'draft\n');
    await fs.writeFile(path.join(slot, 'notes.txt'), 'mine');
    const removed = await removeCheckouts({ main: web, checkout, discard: true });
    assert.equal(removed.ok, true, removed.error);
    assert.deepEqual(removed.leftover, [slot]);
    assert.deepEqual(await fs.readdir(slot), ['notes.txt']);
    assert.equal(await read(web, 'file.txt'), 'one');
  });

  test('a locked copy keeps its registration, record and files; the other copy is removed (#1473)', async () => {
    const { path: checkout } = await enable('c1');
    const slot = path.dirname(checkout), apiCopy = path.join(slot, 'api');
    await fs.writeFile(path.join(apiCopy, 'untracked.txt'), 'keep these bytes');
    git(api, 'worktree', 'lock', '--reason', 'in use', apiCopy);
    const removed = await removeCheckouts({ main: web, checkout, discard: true });
    assert.equal(removed.ok, false);
    assert.equal(removed.removed, false);
    assert.match(removed.error, /api is locked in Git, so it was kept/);
    assert.equal(await read(apiCopy, 'untracked.txt'), 'keep these bytes');
    assert.match(git(api, 'worktree', 'list', '--porcelain'), /locked in use/);
    assert.equal(await exists(path.join(slot, MIRROR_MANIFEST)) || await exists(path.join(checkout, MIRROR_MANIFEST)), true);
    assert.equal(git(web, 'worktree', 'list').split('\n').length, 1);

    git(api, 'worktree', 'unlock', apiCopy);
    const again = await removeCheckouts({ main: web, checkout, discard: true });
    assert.equal(again.ok, true, again.error);
    assert.equal(await exists(apiCopy), false);
  });

  test('a link in place of a copy is never removed through', async () => {
    const { path: checkout } = await enable('c1');
    const copy = path.join(path.dirname(checkout), 'api');
    git(api, 'worktree', 'remove', '--force', copy);
    await fs.symlink(api, copy, 'junction');
    await assert.rejects(verifyFolderCopies(web, checkout), /own copy of api/);
    const removed = await removeCheckouts({ main: web, checkout, discard: true });
    assert.equal(removed.ok, false);
    assert.equal(await read(api, 'file.txt'), 'one');
    assert.equal(git(api, 'status', '--porcelain'), '');
  });

  test('a changed manifest is refused', async () => {
    const { path: checkout } = await enable('c1');
    const slot = path.dirname(checkout), file = path.join(slot, MIRROR_MANIFEST);
    const original = JSON.parse(await fs.readFile(file, 'utf8'));
    const edits = {
      'mount outside': (m) => { m.repos[1].mount = '../../api'; },
      'absolute mount': (m) => { m.repos[1].mount = 'C:/code/api'; },
      'folder outside': (m) => { m.folders[0].mount = '..'; },
      'nested checkouts': (m) => { m.repos[1].mount = 'web/api'; },
      'another workspace': (m) => { m.workspace = api; },
      'main moved': (m) => { m.main = 'api2'; m.repos[0].mount = 'api2'; },
      'newer version': (m) => { m.version = 3; },
      'not a manifest': () => 'nope',
    };
    for (const [name, edit] of Object.entries(edits)) {
      const copy = structuredClone(original);
      await fs.writeFile(file, edit(copy) ?? JSON.stringify(copy));
      assert.deepEqual(foldersBeside(web, checkout), [], name);
      await assert.rejects(verifyFolderCopies(web, checkout), /missing or damaged/, name);
      await assert.rejects(removeCheckouts({ main: web, checkout, discard: true }), /missing or damaged/, name);
    }
    await fs.rm(file);
    assert.deepEqual(foldersBeside(web, checkout), [], 'deleted');
    await fs.writeFile(file, JSON.stringify(original));
    assert.equal(foldersBeside(web, checkout)[0].shared, false);
    for (const mount of ['', '.', '..', 'a//b', 'a/../b', '/a', 'a\\b', 'C:', 'con', 'a.', MIRROR_MANIFEST]) assert.equal(isSafeMount(mount), false, mount);
    for (const mount of ['api', 'apps/web', '.config']) assert.equal(isSafeMount(mount), true, mount);
    // Version 1 rows keep their own paths.
    const v1 = { version: 1, kind: 'multi-repo', workspaceRoot: web, branch: 'b', repos: [{ id: 'x', relPath: 'x', worktreePath: path.join(slot, 'x') }] };
    assert.equal(parseManifest(v1, slot).repos[0].mount, 'x');
    assert.equal(parseManifest({ ...v1, repos: [{ ...v1.repos[0], worktreePath: api }] }, slot), null);
  });

  test('why a folder stays shared', async () => {
    const bare = path.join(tmp, 'fresh'), twin = path.join(tmp, 'web-two');
    await fs.mkdir(bare);
    git(bare, 'init', '-q');
    git(web, 'worktree', 'add', '-q', '-b', 'two', twin);
    await fs.mkdir(path.join(tmp, 'big'), { recursive: true });
    await makeRepo(path.join(tmp, 'big'));
    await fs.mkdir(path.join(tmp, 'big', 'new'));
    const gone = path.join(tmp, 'gone');
    await fs.mkdir(gone);
    for (const folder of [bare, twin, path.join(tmp, 'big', 'new'), gone]) await addWorkspaceFolder(web, folder);
    await fs.rmdir(gone);
    const { folders } = await describeFolders(web);
    assert.deepEqual(folders.map((row) => [row.id, row.canCopy, row.reason ?? row.branch]), [
      ['api', true, 'develop'], ['design-assets', false, 'Shared, no Git'], ['fresh', false, 'Shared, no commits yet'],
      ['web-two', false, 'Shared, same repository as web'], ['new', false, 'Shared, not committed yet'], ['gone', false, 'Folder not found'],
    ]);
  });

  test('the API lists, remembers, copies, merges and removes', async () => {
    const call = async (body) => {
      const req = { method: 'POST', on(event, fn) { if (event === 'data') fn(Buffer.from(JSON.stringify({ ...body }))); if (event === 'end') fn(); } };
      let sent;
      await handleWorktreeRequest(req, { setHeader() {}, end(value) { sent = JSON.parse(value); } }, '/api/worktree');
      return sent;
    };
    const run = (fn) => runWithToolContext(fn, { workspaceRoot: web });
    const listed = await run(() => call({ op: 'own_copies', chatId: 'c1' }));
    assert.deepEqual(listed.folders.map((row) => [row.id, row.canCopy, row.copy]), [['api', true, true], ['design-assets', false, false]]);
    assert.equal(listed.main.branch, 'main');
    await run(() => call({ op: 'set_own_copies', chatId: 'c1', shared: ['api'] }));
    const { path: checkout } = await enable('c1');
    assert.equal((await run(() => call({ op: 'copy_folder', checkout, folderId: 'api' }))).ok, true);
    const status = await run(() => call({ op: 'folder_copies', checkout }));
    assert.deepEqual(status.repos.map((row) => [row.id, row.state, row.changes, row.ahead]), [['.', 'ready', 0, 0], ['@api', 'ready', 0, 0]]);
    assert.deepEqual(status.folders.map((row) => [row.id, row.shared]), [['api', false], ['design-assets', true]]);
    assert.equal((await run(() => call({ op: 'merge_copies', checkout }))).ok, true);
    assert.equal((await run(() => call({ op: 'remove_copies', checkout }))).removed, true);
    assert.match((await run(() => call({ op: 'copy_folder', checkout: 'relative', folderId: 'api' }))).error, /checkout is required/);
  });
});
