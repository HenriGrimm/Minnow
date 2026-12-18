/** Making an added folder the main one: what follows the workspace, what stays, what is refused. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { createPage, readPage } from '../../server/brain/store.js';
import { brainWorkspaceKeyFromPath } from '../../server/brain/paths.js';
import { closeCodeDbForTests } from '../../server/brain/code/schema.js';
import { checkoutKey, identity } from '../../server/chats/checkout-identity.js';
import { createChatRepository } from '../../server/chats/repository.js';
import { ensureMinnowLayout, resetMinnowHomeCache } from '../../server/config/home.js';
import { closeSessionsDb, getSessionsDb, readSessionMeta, writeSessionMeta } from '../../server/config/sessions-db.js';
import { readConfigJson, readResource, updateConfigJson, updateIssuesResource, writeConfigJson } from '../../server/config/store.js';
import { normalizeWorkspacePath } from '../../server/config/validators.js';
import { setRequestIngress } from '../../server/network/ingress.js';
import { runProcess } from '../../server/process-runner.js';
import { createJob, deleteJob } from '../../server/scheduler/store.js';
import { runWithViewWorkspace } from '../../server/runtime/path-access.js';
import { addWorkspaceFolder, getAddedFolders, getWorkspaceRecord, removeWorkspaceFolder, renameWorkspace } from '../../server/workspace/folders.js';
import { handleWorkspaceRequest } from '../../server/workspace/middleware.js';
import { swapPanel } from '../../server/workspace/panel-paths.js';
import { makeMainFolder, projectMoveBlocks, recoverProjectMove } from '../../server/workspace/project-move.js';
import { getDefaultWorkspaceRoot, getScratchWorkspacePath, normalizeWorkspacePathKey, setDefaultWorkspaceRoot, touchRecentWorkspacePath } from '../../server/workspace/root.js';

const slashed = (value) => value.split(path.sep).join('/');
const MOVE_KEY = 'pendingProjectMove';
const environment = Object.fromEntries(['MINNOW_HOME', 'TEMP', 'TMP', 'TMPDIR'].map((name) => [name, process.env[name]]));
let base, home, db, number = 0;

before(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-make-main-')));
  home = path.join(base, 'home');
  // Folders under the system's temp directory never become recent projects.
  for (const name of ['TEMP', 'TMP', 'TMPDIR']) process.env[name] = path.join(base, 'tmp');
  process.env.MINNOW_HOME = home;
  await fs.mkdir(path.join(base, 'tmp'));
  resetMinnowHomeCache();
  await ensureMinnowLayout();
  db = getSessionsDb();
});
after(async () => {
  closeSessionsDb();
  closeCodeDbForTests();
  for (const [name, value] of Object.entries(environment)) {
    if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
  resetMinnowHomeCache();
  await fs.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
});

/** A workspace `Web` with `api` and `docs` added. Names keep their case, so keys and paths differ on Windows. */
async function workspace() {
  const parent = path.join(base, `Case${++number}`);
  const [web, api, docs] = ['Web', 'Api', 'docs'].map((name) => path.join(parent, name));
  for (const folder of [web, api, docs]) await fs.mkdir(path.join(folder, 'src'), { recursive: true });
  await addWorkspaceFolder(web, api);
  await addWorkspaceFolder(web, docs);
  await touchRecentWorkspacePath(web);
  return { web, api, docs };
}

function addChat(id, folder, { worktree = '', message = true, group = '', board = null } = {}) {
  db.prepare('INSERT INTO chats(id,name,workspace_path,worktree_root,group_id,board_group_id) VALUES (?,?,?,?,?,?)')
    .run(id, id, normalizeWorkspacePath(folder), worktree, group, board ?? '');
  if (message) db.prepare('INSERT INTO messages(chat_id,seq,payload_json) VALUES (?,1,?)').run(id, '{"role":"user","content":"hi"}');
}
const chatPath = (id) => db.prepare('SELECT workspace_path FROM chats WHERE id=?').get(id).workspace_path;
const refusedWith = (code) => (error) => {
  assert.equal(error.code, code, error.message);
  assert.match(error.message, /^[A-Z].*\.$/);
  return true;
};

test('the workspace follows to the new main folder and each folder keeps its own data', async (t) => {
  const { web, api, docs } = await workspace();
  await renameWorkspace(web, 'Shop');
  await setDefaultWorkspaceRoot(web);
  const oldPath = normalizeWorkspacePath(web), newPath = normalizeWorkspacePath(api);
  const repository = createChatRepository({ db });
  db.prepare('INSERT INTO groups(id,name,workspace_path) VALUES (?,?,?)').run('follow-group', 'Folder', oldPath);
  addChat('follow', web, { group: 'follow-group' });
  // Another workspace inside the old main folder is not this workspace's.
  addChat('nested', path.join(web, 'nested'));
  // Opening the folder once left an empty chat there.
  addChat('placeholder', api, { message: false });
  repository.ensureManagedChat('follow', {
    projectId: identity('project', checkoutKey(web)),
    profile: { profileId: 'swap-profile', profileVersion: 1, snapshot: { policy: { workspaceIds: [identity('workspace', checkoutKey(web))], permissionLevel: 'auto' } } },
  });
  writeSessionMeta(db, 'lastActiveChatIdByWorkspace', { [oldPath]: 'follow', [newPath]: 'placeholder' });
  writeSessionMeta(db, 'codeChangeTotalsByWorkspace', { [oldPath]: { additions: 3, deletions: 1 } });
  const revision = Number(readSessionMeta(db, 'revision', 0));

  const keys = { web: normalizeWorkspacePathKey(web), api: normalizeWorkspacePathKey(api) };
  const panel = {
    treeRoot: '.', expandedDirs: ['src', slashed(api), `${slashed(api)}/src`, slashed(docs)], selectedPath: 'src/a.ts',
    openViewerTabs: ['src/a.ts', `${slashed(api)}/src/b.ts`, `${slashed(docs)}/guide.md`, '../outside.ts'], activeViewerTab: `${slashed(api)}/src/b.ts`,
    recentViewerFilesByWorkspace: { [slashed(web)]: [{ path: 'src/a.ts', openedAt: 1 }, { path: `${slashed(api)}/src/b.ts`, openedAt: 2 }] },
  };
  await updateConfigJson('config.json', (meta) => ({
    ...meta,
    workspace: {
      ...meta.workspace, filePanelByPath: { [keys.web]: panel, [keys.api]: { openViewerTabs: ['stale.ts'] } },
      terminalByPath: { [keys.web]: { open: true, tabs: [{ id: 't', boundCwd: web }] } },
      devServersByPath: { [keys.web]: { servers: [{ id: 'web-dev' }] }, [keys.api]: { servers: [{ id: 'api-dev' }] } },
      devServerSettingsByPath: { [keys.api]: { port: 4000 } },
    },
    terminal: { ...meta.terminal, workspaceShellProfiles: { [keys.web]: 'bash' } },
    // Written with the path's own case, unlike the maps above.
    workspaceProfiles: { [oldPath]: 'profile-1' },
  }));
  await updateIssuesResource((state) => ({
    ...state, issues: [...state.issues, { id: 'WEB-1', title: 'Web', workspacePath: oldPath }, { id: 'API-1', title: 'Api', workspacePath: newPath }],
    workspaces: { ...state.workspaces, [oldPath]: { projectKey: 'WEB', nextId: 2 }, [newPath]: { projectKey: 'API', nextId: 2 } },
  }));
  const page = `workspaces/${brainWorkspaceKeyFromPath(web)}/notes.md`;
  await createPage({ relPath: page, body: 'Web notes.', skipVectorSync: true });
  // From before pages recorded their folder: this one is only found through its chat.
  const archive = `workspaces/web/summaries/chat-follow.md`;
  await createPage({ relPath: archive, body: 'Summary.', chatId: 'follow', skipVectorSync: true });

  let auth = { kind: 'mcp' }, ingress = 'loopback';
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    req.minnowAuth = auth;
    setRequestIngress(req, ingress);
    void runWithViewWorkspace(web, () => handleWorkspaceRequest(req, res, url.pathname, url.searchParams));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const swap = () => fetch(`${origin}/api/workspace/main`, { method: 'PUT', body: JSON.stringify({ id: 'API' }) });
  assert.equal((await swap()).status, 403);
  auth = { kind: 'host' }; ingress = 'lan';
  assert.equal((await (await swap()).json()).code, 'host-only');
  ingress = 'loopback';
  const events = (await fetch(`${origin}/api/workspace/events`)).body.getReader();
  await events.read();

  const response = await swap();
  const body = await response.json();
  assert.equal(response.status, 200, body.error);
  assert.equal(body.path, api);
  assert.equal(body.name, 'Shop');
  assert.deepEqual(body.folders.map((folder) => [folder.id, folder.path, folder.isMain]), [['.', api, true], ['web', web, false], ['docs', docs, false]]);
  let heard = '';
  while (!heard.includes('movedTo')) heard += Buffer.from((await events.read()).value).toString();
  assert.deepEqual(JSON.parse(/data: (\{.*movedTo.*\})/.exec(heard)[1]), { workspace: web, movedTo: api });
  await events.cancel();

  assert.equal(getWorkspaceRecord(web), null);
  assert.equal(chatPath('follow'), newPath);
  assert.equal(chatPath('nested'), normalizeWorkspacePath(path.join(web, 'nested')));
  assert.equal(repository.getChatProjectId('follow'), identity('project', checkoutKey(api)));
  assert.deepEqual(repository.getLatestProfile('follow').snapshot.policy, { workspaceIds: [identity('workspace', checkoutKey(api))], permissionLevel: 'auto' });
  assert.equal(db.prepare('SELECT workspace_path FROM groups WHERE id=?').get('follow-group').workspace_path, newPath);
  assert.deepEqual(readSessionMeta(db, 'lastActiveChatIdByWorkspace'), { [newPath]: 'follow' });
  assert.deepEqual(readSessionMeta(db, 'codeChangeTotalsByWorkspace'), { [newPath]: { additions: 3, deletions: 1 } });
  assert.ok(Number(readSessionMeta(db, 'revision')) > revision);
  assert.equal(db.prepare('SELECT revision FROM chat_revisions WHERE chat_id=?').get('follow').revision, readSessionMeta(db, 'revision'));
  assert.equal(readSessionMeta(db, MOVE_KEY), null);
  assert.equal(projectMoveBlocks(api), false);

  const config = await readConfigJson('config.json');
  assert.equal(getDefaultWorkspaceRoot(), api);
  assert.equal(config.workspace.path, api);
  assert.ok(config.workspace.recentPaths.includes(api) && !config.workspace.recentPaths.includes(web));
  assert.deepEqual(Object.keys(config.workspace.filePanelByPath), [keys.api]);
  const moved = config.workspace.filePanelByPath[keys.api];
  assert.deepEqual(moved.openViewerTabs, [`${slashed(web)}/src/a.ts`, 'src/b.ts', `${slashed(docs)}/guide.md`]);
  assert.equal(moved.activeViewerTab, 'src/b.ts');
  assert.equal(moved.selectedPath, `${slashed(web)}/src/a.ts`);
  assert.deepEqual(moved.expandedDirs, [`${slashed(web)}/src`, 'src', slashed(docs), slashed(web)]);
  assert.equal(moved.mainFolderCollapsed, false);
  assert.deepEqual(moved.recentViewerFilesByWorkspace, { [slashed(api)]: [{ path: `${slashed(web)}/src/a.ts`, openedAt: 1 }, { path: 'src/b.ts', openedAt: 2 }] });
  assert.deepEqual(config.workspace.terminalByPath, { [keys.api]: { open: true, tabs: [{ id: 't', boundCwd: web }] } });
  assert.deepEqual(config.terminal.workspaceShellProfiles, { [keys.api]: 'bash' });
  assert.deepEqual(config.workspaceProfiles, { [newPath]: 'profile-1' });

  // Each folder's own data is where it was.
  assert.deepEqual(config.workspace.devServersByPath, { [keys.web]: { servers: [{ id: 'web-dev' }] }, [keys.api]: { servers: [{ id: 'api-dev' }] } });
  assert.deepEqual(config.workspace.devServerSettingsByPath, { [keys.api]: { port: 4000 } });
  const issues = await readResource('issues');
  assert.equal(issues.issues.find((issue) => issue.id === 'WEB-1').workspacePath, oldPath);
  assert.equal(issues.issues.find((issue) => issue.id === 'API-1').workspacePath, newPath);
  assert.equal(issues.workspaces[oldPath].projectKey, 'WEB');
  assert.equal(issues.workspaces[newPath].projectKey, 'API');
  assert.equal((await readPage(page)).meta.assignedWorkspace, undefined);
  assert.equal((await readPage(archive)).meta.assignedWorkspace, brainWorkspaceKeyFromPath(web));

  // Going back gives every folder the id that issues and paths refer to.
  await makeMainFolder(api, 'web');
  assert.deepEqual(getAddedFolders(web).map((folder) => folder.id), ['api', 'docs']);
  assert.equal(chatPath('follow'), oldPath);
  assert.deepEqual((await readConfigJson('config.json')).workspace.filePanelByPath[keys.web].openViewerTabs, panel.openViewerTabs.slice(0, 3));
});

test('a repository main folder gets the project id its chats are checked against', async () => {
  const { web, api } = await workspace();
  assert.equal((await runProcess('git', ['init'], { cwd: api })).code, 0);
  addChat('git-follow', web);
  createChatRepository({ db }).ensureManagedChat('git-follow', { projectId: identity('project', checkoutKey(web)) });
  await makeMainFolder(web, 'api');
  const { loadChatProjectRegistry } = await import('../../server/chats/context.js');
  const { projectId } = await loadChatProjectRegistry(api, { validateRoot: async () => {} });
  assert.equal(createChatRepository({ db }).getChatProjectId('git-follow'), projectId);
});

describe('panel paths', () => {
  const root = process.platform === 'win32' ? 'C:\\Work' : '/Work';
  const source = path.join(root, 'Web'), destination = path.join(root, 'Api');
  const swap = (row) => swapPanel(row, { source, destination });

  test('an absolute path in another case is still in the folder on Windows', { skip: process.platform !== 'win32' }, () => {
    assert.deepEqual(swap({ openViewerTabs: ['c:/work/api/src/B.ts'] }).openViewerTabs, ['src/B.ts']);
    assert.deepEqual(swap({ expandedDirs: ['c:/work/API'] }).mainFolderCollapsed, false);
  });

  test('every path in a row changes, and one that cannot be named is dropped', () => {
    const api = slashed(destination), web = slashed(source);
    const result = swap({
      mainFolderCollapsed: true, selectedPath: '.', expandedDirs: [], activeViewerTab: '.minnow/attachments/x.png', openViewerTabs: ['a.ts', '.minnow/attachments/x.png'],
      previewSource: { kind: 'workspace', path: 'index.html' }, activePreviewTab: 'p2',
      previewTabs: [{ id: 'p1', source: { kind: 'url', url: 'http://localhost:1' } }, { id: 'p2', source: { kind: 'workspace', path: `${api}/b.html` } },
        { id: 'p3', source: { kind: 'workspace', path: '../x.html' } }, { id: 'p4', source: { kind: 'workspace', path: 'a.html', workspaceRoot: '/elsewhere' } }],
      rightPaneSplit: { enabled: true, primary: { kind: 'viewer', tabPath: 'a.ts' }, secondary: { kind: 'preview', tabId: 'p1' },
        primaryTabs: { viewerPaths: ['a.ts', `${api}/b.ts`], activeViewerPath: `${api}/b.ts`, previewIds: [] }, secondaryTabs: { viewerPaths: [], activeViewerPath: null, previewIds: ['p1'] } },
    });
    assert.equal(result.selectedPath, web);
    assert.equal(result.activeViewerTab, null);
    assert.deepEqual(result.openViewerTabs, [`${web}/a.ts`]);
    assert.deepEqual(result.previewSource, { kind: 'workspace', path: `${web}/index.html` });
    assert.deepEqual(result.previewTabs.map((tab) => tab.source), [{ kind: 'url', url: 'http://localhost:1' }, { kind: 'workspace', path: 'b.html' }, null,
      { kind: 'workspace', path: 'a.html', workspaceRoot: '/elsewhere' }]);
    assert.deepEqual(result.rightPaneSplit.primary, { kind: 'viewer', tabPath: `${web}/a.ts` });
    assert.deepEqual(result.rightPaneSplit.primaryTabs, { viewerPaths: [`${web}/a.ts`, 'b.ts'], activeViewerPath: 'b.ts', previewIds: [] });
    assert.equal(result.mainFolderCollapsed, true);
    assert.deepEqual(result.expandedDirs, []);
  });
});

describe('a crash half-way', () => {
  const marker = (web, api) => ({ kind: 'make-main', source: web, destination: api,
    sourceKey: normalizeWorkspacePathKey(web), projectId: identity('project', checkoutKey(api)) });

  for (const [when, done] of [['before the chats moved', []], ['before the settings', ['chats']], ['before the folder list', ['chats', 'config']], ['before the marker was cleared', ['chats', 'config', 'record']]]) {
    test(`${when} is finished at the next start`, async () => {
      const { web, api, docs } = await workspace();
      const id = `crash-${done.length}`;
      addChat(id, web);
      const keys = [web, api].map(normalizeWorkspacePathKey);
      const { configAfterSwap, swapChats } = await import('../../server/workspace/make-main.js');
      const { swapMainFolder, updateRecords } = await import('../../server/workspace/folders.js');
      await updateConfigJson('config.json', (meta) => ({ ...meta, workspace: { ...meta.workspace, filePanelByPath: { [keys[0]]: { openViewerTabs: ['a.ts'] } } } }));
      const swap = marker(web, api);
      writeSessionMeta(db, MOVE_KEY, swap);
      if (done.includes('chats')) swapChats(db, swap);
      if (done.includes('config')) await updateConfigJson('config.json', (meta) => configAfterSwap(meta, swap));
      if (done.includes('record')) await updateRecords((workspaces) => swapMainFolder(workspaces, web, api));
      await recoverProjectMove();
      await recoverProjectMove();
      assert.equal(readSessionMeta(db, MOVE_KEY), null);
      assert.equal(projectMoveBlocks(web), false);
      assert.equal(chatPath(id), normalizeWorkspacePath(api));
      assert.deepEqual((await readConfigJson('config.json')).workspace.filePanelByPath[keys[1]].openViewerTabs, [`${slashed(web)}/a.ts`]);
      assert.deepEqual(getAddedFolders(api).map((folder) => folder.path), [web, docs]);
      assert.equal(getWorkspaceRecord(web), null);
    });
  }
});

describe('refusals change nothing', () => {
  let folders;
  beforeEach(async () => { folders = await workspace(); });
  const unchanged = () => {
    assert.deepEqual(getAddedFolders(folders.web).map((folder) => folder.id), ['api', 'docs']);
    assert.equal(readSessionMeta(db, MOVE_KEY), null);
    assert.equal(projectMoveBlocks(folders.web), false);
  };
  const refuse = async (code, id = 'api') => {
    await assert.rejects(makeMainFolder(folders.web, id), refusedWith(code));
    unchanged();
  };

  test('a folder that is not in the workspace, or already the main one', async () => {
    await refuse('unknown-folder', 'nope');
    await refuse('already-main', '.');
  });
  test('the folder is missing', async () => {
    await fs.rm(folders.api, { recursive: true });
    await refuse('folder-missing');
  });
  test('the folder has its own chats or chat folders', async () => {
    addChat('own-chat', folders.api);
    await refuse('folder-has-chats');
    db.prepare('DELETE FROM chats WHERE id=?').run('own-chat');
    db.prepare('INSERT INTO groups(id,name,workspace_path) VALUES (?,?,?)').run('own-group', 'Mine', normalizeWorkspacePath(folders.api));
    await refuse('folder-has-chats');
  });
  test('an empty chat with a draft counts as a chat', async () => {
    addChat('own-draft', folders.api, { message: false });
    db.prepare('UPDATE chats SET meta_json=? WHERE id=?').run('{"composerDraft":"remember this"}', 'own-draft');
    await refuse('folder-has-chats');
  });
  test('the folder is its own workspace; a list that only remembers removed folders is not', async () => {
    const other = path.join(path.dirname(folders.api), 'other');
    await fs.mkdir(other);
    await addWorkspaceFolder(folders.api, other);
    await refuse('folder-has-workspace');
    await removeWorkspaceFolder(folders.api, 'other');
    await renameWorkspace(folders.api, 'Backend');
    await refuse('folder-has-workspace');
    await renameWorkspace(folders.api, '');
    await makeMainFolder(folders.web, 'api');
    assert.ok(getWorkspaceRecord(folders.api).removed.some((row) => row.id === 'other'));
  });
  test('chats are running, waiting or looping', async () => {
    addChat('busy', folders.web);
    db.prepare("INSERT INTO chat_executions(execution_id,chat_id,status,created_at,updated_at) VALUES ('busy-run','busy','running',0,0)").run();
    await refuse('chats-busy');
    db.prepare("UPDATE chat_executions SET status='completed' WHERE execution_id='busy-run'").run();
    db.prepare("INSERT INTO chat_loops(chat_id,loop_id,paused) VALUES ('busy',1,0)").run();
    await refuse('chats-busy');
  });
  test('a chat works in its own copy; one whose copy is gone goes back to the folder', async () => {
    const copy = path.join(home, 'worktrees', 'r', 'chat', 'bound');
    await fs.mkdir(copy, { recursive: true });
    addChat('bound', folders.web, { worktree: copy });
    await refuse('chat-worktree');
    await fs.rm(copy, { recursive: true });
    await makeMainFolder(folders.web, 'api');
    assert.equal(db.prepare('SELECT worktree_root FROM chats WHERE id=?').get('bound').worktree_root, '');
  });
  test('a board', async () => {
    addChat('board-chat', folders.web, { board: 'board' });
    await refuse('board');
  });
  test('an automation', async () => {
    const job = await createJob({ label: 'Nightly', prompt: 'Check', schedule: { kind: 'interval', value: '1h' }, workspacePath: folders.web, providerId: 'p', modelId: 'm' });
    await refuse('automation');
    await deleteJob(job.id);
  });
  test('a directory inside a repository, where chats cannot run', async () => {
    assert.equal((await runProcess('git', ['init'], { cwd: path.dirname(folders.api) })).code, 0);
    await refuse('not-a-project');
  });
  test('the Sandbox', async () => {
    await assert.rejects(makeMainFolder(getScratchWorkspacePath(), 'api'), refusedWith('sandbox'));
  });
  test('folder lists saved by a newer version', async () => {
    const saved = await readConfigJson('workspaces.json');
    await writeConfigJson('workspaces.json', { ...saved, version: 99 });
    await assert.rejects(makeMainFolder(folders.web, 'api'), refusedWith('newer-version'));
    await writeConfigJson('workspaces.json', saved);
    unchanged();
  });
});
