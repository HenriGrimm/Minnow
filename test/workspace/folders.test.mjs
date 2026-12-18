/** The workspace folder record: ids, refusals, removal and tolerance. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { resetMinnowHomeCache } from '../../server/config/home.js';
import {
  addWorkspaceFolder, describeWorkspace, expandFolderAlias, folderForPath, folderIdFromName, formatWorkspacePath,
  getAddedFolders, getWorkspaceFolders, getWorkspaceName, onWorkspaceFoldersChanged, relocateWorkspaceFolder,
  removeWorkspaceFolder, renameWorkspace, renameWorkspaceFolder, workspacesUsingFolder, WORKSPACES_FILE,
} from '../../server/workspace/folders.js';

let base, home, web, api;
const previousHome = process.env.MINNOW_HOME;
const dir = async (...parts) => { const full = path.join(base, ...parts); await fs.mkdir(full, { recursive: true }); return full; };
const refusal = (code) => (error) => { assert.equal(error.code, code, error.message); return true; };
const file = () => path.join(home, WORKSPACES_FILE);

before(async () => { base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-folders-'))); });
after(async () => {
  if (previousHome === undefined) delete process.env.MINNOW_HOME; else process.env.MINNOW_HOME = previousHome;
  resetMinnowHomeCache();
  await fs.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
beforeEach(async () => {
  await fs.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  home = await dir('home');
  process.env.MINNOW_HOME = home;
  resetMinnowHomeCache();
  web = await dir('one', 'web');
  api = await dir('two', 'api');
});

describe('workspace folders', () => {
  test('a workspace without a record is one folder and writes nothing', async () => {
    assert.deepEqual(getWorkspaceFolders(web), [{ id: '.', name: 'web', path: web, isMain: true }]);
    assert.equal(getWorkspaceName(web), 'web');
    await assert.rejects(fs.access(file()));
  });

  test('adding, removing and re-adding keeps the id', async () => {
    const added = await addWorkspaceFolder(web, api);
    assert.deepEqual(added, { id: 'api', name: 'api', path: api, isMain: false });
    assert.deepEqual(workspacesUsingFolder(api), [web]);
    await removeWorkspaceFolder(web, 'api');
    assert.deepEqual(getAddedFolders(web), []);
    // Another folder of the same name can't take an id that may still be referenced.
    const other = await dir('three', 'api');
    assert.equal((await addWorkspaceFolder(web, other)).id, 'api-2');
    assert.equal((await addWorkspaceFolder(web, api)).id, 'api');
  });

  test('ids avoid a directory that already owns the alias', async () => {
    await dir('one', 'web', '@api');
    assert.equal((await addWorkspaceFolder(web, api)).id, 'api-2');
  });

  test('ids are safe as directory names', () => {
    assert.equal(folderIdFromName('My App (v2)'), 'my-app-v2');
    assert.equal(folderIdFromName('Café'), 'cafe');
    assert.equal(folderIdFromName('con'), 'folder-con');
    assert.equal(folderIdFromName('日本語'), 'folder');
    assert.equal(folderIdFromName('..'), 'folder');
  });

  test('refuses folders that would overlap or expose Minnow data', async () => {
    await addWorkspaceFolder(web, api);
    const bad = async (target, code) => assert.rejects(addWorkspaceFolder(web, target), refusal(code));
    await bad(web, 'already-added');
    await bad(api, 'already-added');
    await bad(await dir('one', 'web', 'src'), 'inside-folder');
    await bad(await dir('two', 'api', 'src'), 'inside-folder');
    await bad(path.join(base, 'one'), 'contains-main');
    await bad(path.join(base, 'two'), 'contains-folder');
    await bad(path.parse(base).root, 'drive-root');
    await bad(await dir('home', 'secrets'), 'minnow-data');
    await bad(base, 'minnow-data');
    await bad(await dir('four', '.worktrees', 'x'), 'managed-worktree');
    await bad(path.join(base, 'missing'), 'not-found');
    await bad('relative/path', 'invalid-path');
    await fs.writeFile(path.join(base, 'plain.txt'), '');
    await bad(path.join(base, 'plain.txt'), 'not-a-folder');
    assert.equal(getAddedFolders(web).length, 1);
  });

  test('a link to a folder already in the workspace is refused', async () => {
    const link = path.join(base, 'link');
    await fs.symlink(web, link, 'junction');
    await assert.rejects(addWorkspaceFolder(web, link), (error) => ['already-added', 'inside-folder'].includes(error.code));
  });

  test('replace swaps an inner folder for the one around it', async () => {
    await addWorkspaceFolder(web, api);
    const added = await addWorkspaceFolder(web, path.join(base, 'two'), { replace: true });
    assert.deepEqual(getAddedFolders(web).map((row) => row.path), [added.path]);
  });

  test('names are display only', async () => {
    await addWorkspaceFolder(web, api);
    assert.equal(await renameWorkspace(web, '  Field   notes '), 'Field notes');
    assert.equal((await renameWorkspaceFolder(web, 'api', 'Backend')).id, 'api');
    const described = await describeWorkspace(web);
    assert.equal(described.name, 'Field notes');
    assert.deepEqual(described.folders.map((row) => [row.name, row.exists]), [['web', true], ['Backend', true]]);
    assert.equal(await renameWorkspace(web, ''), 'web');
    await assert.rejects(renameWorkspace(web, 'x'.repeat(81)), refusal('invalid-name'));
  });

  test('a missing folder keeps its row and can be relocated', async () => {
    await addWorkspaceFolder(web, api);
    const moved = path.join(base, 'moved-api');
    await fs.rename(api, moved);
    assert.equal((await describeWorkspace(web)).folders[1].exists, false);
    assert.equal(folderForPath(path.join(api, 'a.ts'), getWorkspaceFolders(web))?.id ?? 'api', 'api');
    assert.deepEqual(await relocateWorkspaceFolder(web, 'api', moved), { id: 'api', name: 'moved-api', path: moved, isMain: false });
    await assert.rejects(relocateWorkspaceFolder(web, 'nope', moved), refusal('unknown-folder'));
  });

  test('aliases reach added folders, and a real @name in the main folder wins', async () => {
    await addWorkspaceFolder(web, api);
    const folders = getWorkspaceFolders(web);
    assert.equal(expandFolderAlias('@api/src/a.ts', folders), path.join(api, 'src', 'a.ts'));
    assert.equal(expandFolderAlias('@API\\src', folders), path.join(api, 'src'));
    assert.equal(expandFolderAlias('@api', folders), api);
    assert.equal(expandFolderAlias('@types/node', folders), null);
    await dir('one', 'web', '@api');
    assert.equal(expandFolderAlias('@api/src/a.ts', folders), null);
  });

  test('paths are named for who reads them', async () => {
    await addWorkspaceFolder(web, api);
    const folders = getWorkspaceFolders(web);
    const inApi = path.join(api, 'src', 'a.ts');
    assert.equal(formatWorkspacePath(path.join(web, 'src', 'a.ts'), folders), 'src/a.ts');
    assert.equal(formatWorkspacePath(inApi, folders), inApi.replaceAll('\\', '/'));
    assert.equal(formatWorkspacePath(inApi, folders, 'person'), 'api › src/a.ts');
  });

  test('a damaged row does not hide the others, and a damaged file reads as none', async () => {
    await addWorkspaceFolder(web, api);
    const raw = JSON.parse(await fs.readFile(file(), 'utf8'));
    raw.workspaces.bad = { main: 3 };
    Object.values(raw.workspaces)[0].folders.unshift({ id: '../x', path: api }, { id: 'rel', path: 'a/b' }, null);
    await fs.writeFile(file(), JSON.stringify(raw));
    resetMinnowHomeCache();
    assert.deepEqual(getAddedFolders(web).map((row) => row.id), ['api']);
    await fs.writeFile(file(), '{');
    resetMinnowHomeCache();
    assert.deepEqual(getAddedFolders(web), []);
  });

  test('a record from a newer version is read but never rewritten', async () => {
    await addWorkspaceFolder(web, api);
    const raw = JSON.parse(await fs.readFile(file(), 'utf8'));
    await fs.writeFile(file(), JSON.stringify({ ...raw, version: 2 }));
    resetMinnowHomeCache();
    assert.equal(getAddedFolders(web).length, 1);
    await assert.rejects(renameWorkspace(web, 'X'), refusal('newer-version'));
  });

  test('concurrent changes all land, and listeners hear about them', async () => {
    const seen = [];
    const stop = onWorkspaceFoldersChanged(({ main }) => seen.push(main));
    const more = await Promise.all(['a', 'b', 'c'].map((name) => dir('more', name)));
    await Promise.all(more.map((target) => addWorkspaceFolder(web, target)));
    stop();
    assert.deepEqual(getAddedFolders(web).map((row) => row.id).sort(), ['a', 'b', 'c']);
    assert.deepEqual(seen, [web, web, web]);
  });
});
