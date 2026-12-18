/** Pointing a project at its folder after it was moved without Minnow. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import { brainWorkspaceKeyFromPath } from '../../server/brain/paths.js';
import { closeCodeDbForTests } from '../../server/brain/code/schema.js';
import { clearMemoryProjectCache, resolveMemoryProject } from '../../server/brain/memory/scope.js';
import { createMemory, readMemory } from '../../server/brain/memory/store.js';
import { createPage, readPage } from '../../server/brain/store.js';
import { checkoutKey, identity } from '../../server/chats/checkout-identity.js';
import { loadChatProjectRegistry } from '../../server/chats/context.js';
import { createChatRepository } from '../../server/chats/repository.js';
import { ensureMinnowLayout, resetMinnowHomeCache } from '../../server/config/home.js';
import { closeSessionsDb, getSessionsDb, readSessionMeta, writeSessionMeta } from '../../server/config/sessions-db.js';
import { readConfigJson, readResource, updateConfigJson, updateIssuesResource } from '../../server/config/store.js';
import { normalizeWorkspacePath } from '../../server/config/validators.js';
import { actionSecrets, readActionSecrets } from '../../server/git/action-config.js';
import { setRequestIngress } from '../../server/network/ingress.js';
import { runProcess } from '../../server/process-runner.js';
import { createJob, deleteJob } from '../../server/scheduler/store.js';
import { addWorkspaceFolder, getAddedFolders, getWorkspaceRecord } from '../../server/workspace/folders.js';
import { handleWorkspaceRequest } from '../../server/workspace/middleware.js';
import { closeWorkspace, openWorkspace } from '../../server/workspace/open-workspaces.js';
import { projectMoveBlocks, recoverProjectMove, relocateMissingProject } from '../../server/workspace/project-move.js';
import { getScratchWorkspacePath, normalizeWorkspacePathKey, touchRecentWorkspacePath } from '../../server/workspace/root.js';

const MOVE_KEY = 'pendingProjectMove';
const slashed = (value) => value.split(path.sep).join('/');
const environment = Object.fromEntries(['MINNOW_HOME', 'TEMP', 'TMP', 'TMPDIR'].map((name) => [name, process.env[name]]));
let base, home, db, number = 0;

before(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-locate-main-')));
  home = path.join(base, 'home');
  // Folders under the system's temp directory never become recent projects.
  for (const name of ['TEMP', 'TMP', 'TMPDIR']) process.env[name] = path.join(base, 'tmp');
  process.env.MINNOW_HOME = home;
  await fs.mkdir(path.join(base, 'tmp'));
  resetMinnowHomeCache();
  await ensureMinnowLayout();
  db = getSessionsDb();
  await updateConfigJson('config.json', (meta) => ({ ...meta, brain: { ...meta?.brain, embeddings: { enabled: false } } }));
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

async function project(name = 'Shop') {
  const root = path.join(base, `Case${++number}`, name);
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(path.join(root, 'a.ts'), 'export const a = 1;\n');
  await touchRecentWorkspacePath(root);
  return { root, moved: path.join(base, `Elsewhere${number}`, 'Renamed Shop') };
}
async function moveByHand(root, moved) {
  await fs.mkdir(path.dirname(moved), { recursive: true });
  await fs.rename(root, moved);
  clearMemoryProjectCache();
}
async function git(cwd, ...args) {
  const result = await runProcess('git', args, { cwd, timeout: 10_000 });
  assert.equal(result.code, 0, result.stderr);
}
function addChat(id, folder, { worktree = '', message = true } = {}) {
  db.prepare('INSERT INTO chats(id,name,workspace_path,worktree_root) VALUES (?,?,?,?)').run(id, id, normalizeWorkspacePath(folder), worktree);
  if (message) db.prepare('INSERT INTO messages(chat_id,seq,payload_json) VALUES (?,1,?)').run(id, '{"role":"user","content":"hi"}');
}
const chatPath = (id) => db.prepare('SELECT workspace_path FROM chats WHERE id=?').get(id).workspace_path;

test('everything stored under the old path is found at the new one', async (t) => {
  const { root, moved } = await project();
  await git(root, 'init');
  const other = path.join(path.dirname(root), 'other');
  await fs.mkdir(other);
  await addWorkspaceFolder(root, other);
  await addWorkspaceFolder(other, root); // Also an added folder somewhere else.
  const oldPath = normalizeWorkspacePath(root);
  const memory = await createMemory({ project: await resolveMemoryProject(root), title: 'Release day', body: 'Fridays.', kind: 'decision' });
  await actionSecrets({ cwd: root, name: 'TOKEN', value: 'test-value' });
  const page = `workspaces/${brainWorkspaceKeyFromPath(root)}/notes.md`;
  await createPage({ relPath: page, body: 'Notes.', skipVectorSync: true });
  addChat('located', root);
  createChatRepository({ db }).ensureManagedChat('located', { projectId: identity('project', checkoutKey(root)),
    profile: { profileId: 'locate-profile', profileVersion: 1, snapshot: { policy: { workspaceIds: [identity('workspace', checkoutKey(root))] } } } });
  writeSessionMeta(db, 'lastActiveChatIdByWorkspace', { [oldPath]: 'located' });
  await updateIssuesResource((state) => ({ ...state, issues: [...state.issues, { id: 'SHOP-1', title: 'Shop', workspacePath: oldPath }],
    workspaces: { ...state.workspaces, [oldPath]: { projectKey: 'SHOP', nextId: 2 }, [normalizeWorkspacePath(moved)]: { projectKey: 'RS', nextId: 1 } } }));
  const key = normalizeWorkspacePathKey(root);
  await moveByHand(root, moved);
  // The person opened the folder first: an empty chat, a panel and its startup servers are no reason to refuse.
  addChat('looked', moved, { message: false });
  await touchRecentWorkspacePath(moved);
  const newKey = normalizeWorkspacePathKey(moved);
  await updateConfigJson('config.json', (meta) => ({ ...meta, workspace: { ...meta.workspace,
    devServersByPath: { [key]: { servers: [{ id: 'dev', cwd: root }] }, [newKey]: { servers: [{ id: 'primary', source: 'startup.md' }] } },
    filePanelByPath: { [key]: { openViewerTabs: ['a.ts'] }, [newKey]: { openViewerTabs: [] }, [normalizeWorkspacePathKey(other)]: { openViewerTabs: [`${slashed(root)}/a.ts`] } } } }));

  let auth = { kind: 'mcp' }, ingress = 'loopback';
  const server = http.createServer((req, res) => {
    req.minnowAuth = auth;
    setRequestIngress(req, ingress);
    void handleWorkspaceRequest(req, res, new URL(req.url, 'http://x').pathname, new URLSearchParams());
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise((resolve) => server.close(resolve)); });
  const locate = async () => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/workspace/locate`, { method: 'POST', body: JSON.stringify({ path: root, newPath: moved }) });
    return { status: response.status, body: await response.json() };
  };
  assert.equal((await locate()).body.code, 'host-only');
  auth = { kind: 'host' }; ingress = 'lan';
  assert.equal((await locate()).status, 403);
  ingress = 'loopback';
  const { status, body } = await locate();
  assert.equal(status, 200, body.error);
  assert.deepEqual(body, { ok: true, path: moved, warnings: [] });

  const repository = createChatRepository({ db });
  const { projectId, scope } = await loadChatProjectRegistry(moved, { validateRoot: async () => {} });
  assert.equal(chatPath('located'), normalizeWorkspacePath(moved));
  assert.equal(repository.getChatProjectId('located'), projectId);
  assert.deepEqual(repository.getLatestProfile('located').snapshot.policy.workspaceIds, [scope.workspaceId]);
  assert.deepEqual(readSessionMeta(db, 'lastActiveChatIdByWorkspace'), { [normalizeWorkspacePath(moved)]: 'located' });
  assert.equal((await readMemory(memory.meta.id, { project: await resolveMemoryProject(moved) })).body, memory.body);
  assert.deepEqual(await readActionSecrets(moved), { TOKEN: 'test-value' });
  assert.equal((await readPage(page)).meta.assignedWorkspace, brainWorkspaceKeyFromPath(moved));
  const issues = await readResource('issues');
  assert.equal(issues.issues.find((issue) => issue.id === 'SHOP-1').workspacePath, normalizeWorkspacePath(moved));
  assert.deepEqual(issues.workspaces[normalizeWorkspacePath(moved)], { projectKey: 'SHOP', nextId: 2 });
  const { workspace } = await readConfigJson('config.json');
  assert.equal(workspace.recentPaths.filter((folder) => folder === moved).length, 1);
  assert.ok(!workspace.recentPaths.includes(root));
  assert.deepEqual(workspace.devServersByPath, { [newKey]: { servers: [{ id: 'dev', cwd: moved }] } });
  assert.deepEqual(workspace.filePanelByPath[newKey].openViewerTabs, ['a.ts']);
  assert.deepEqual(workspace.filePanelByPath[normalizeWorkspacePathKey(other)].openViewerTabs, [`${slashed(moved)}/a.ts`]);
  assert.equal(getWorkspaceRecord(root), null);
  assert.deepEqual(getAddedFolders(moved).map((folder) => folder.path), [other]);
  assert.deepEqual(getAddedFolders(other).map((folder) => folder.path), [moved]);
});

test('a recorded path in another case is the same project on Windows', { skip: process.platform !== 'win32' }, async () => {
  const { root, moved } = await project('CaseShop');
  addChat('cased', root);
  await moveByHand(root, moved);
  await relocateMissingProject(root.toUpperCase(), moved);
  assert.equal(chatPath('cased'), normalizeWorkspacePath(moved));
});

test('memories of a repository around the folder are left alone, and the result says so', async () => {
  const { root } = await project('part');
  addChat('part-of-repo', root);
  await moveByHand(root, path.join(base, `Mono${number}`, 'part'));
  const moved = path.join(base, `Mono${number}`, 'part');
  await git(path.dirname(moved), 'init');
  const { warnings } = await relocateMissingProject(root, moved);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /memories were not carried over/);
  assert.equal(chatPath('part-of-repo'), normalizeWorkspacePath(moved));
});

test('a linked checkout keeps the project of its repository', async () => {
  const { root, moved } = await project('main-repo');
  await git(root, 'init');
  await git(root, 'add', '.');
  await git(root, '-c', 'user.email=t@example.test', '-c', 'user.name=T', 'commit', '-m', 'initial');
  const linked = path.join(path.dirname(root), 'linked');
  await git(root, 'worktree', 'add', '--detach', linked);
  await touchRecentWorkspacePath(linked);
  addChat('linked-chat', linked);
  const projectId = identity('project', checkoutKey(root));
  createChatRepository({ db }).ensureManagedChat('linked-chat', { projectId });
  await moveByHand(linked, moved);
  await git(root, 'worktree', 'repair', moved);
  assert.deepEqual((await relocateMissingProject(linked, moved)).warnings, []);
  assert.equal(createChatRepository({ db }).getChatProjectId('linked-chat'), projectId);
});

test('a chat whose own copy is gone goes back to the project folder', async () => {
  const { root, moved } = await project();
  const copy = path.join(home, 'worktrees', 'gone', 'chat', 'c');
  addChat('copy-gone', root, { worktree: copy });
  createChatRepository({ db }).ensureManagedChat('copy-gone', { projectId: identity('project', checkoutKey(root)) });
  db.prepare("UPDATE chat_conversation_state SET meta_json=json_set(meta_json,'$.workspacePreparation',json(?),'$.worktreeEnabled',json('true')) WHERE chat_id=?")
    .run(JSON.stringify({ status: 'ready', binding: { path: copy }, intent: { slotPath: copy } }), 'copy-gone');
  await moveByHand(root, moved);
  const { warnings } = await relocateMissingProject(root, moved);
  assert.match(warnings.join(' '), /One chat worked in its own copy/);
  const chat = createChatRepository({ db }).getChat('copy-gone');
  assert.equal(chat.worktreeRoot ?? '', '');
  assert.ok(!chat.worktreeEnabled && !chat.workspacePreparation);
});

test('a crash half-way is finished at the next start, even with the new drive gone again', async () => {
  const { root, moved } = await project();
  addChat('crashed', root);
  const memory = await createMemory({ project: await resolveMemoryProject(root), title: 'Keep me', body: 'Kept.', kind: 'decision' });
  await updateIssuesResource((state) => ({ ...state, issues: [...state.issues, { id: 'CR-1', title: 'x', workspacePath: normalizeWorkspacePath(root) }] }));
  await moveByHand(root, moved);
  const target = normalizeWorkspacePath(moved);
  const { rebindChats } = await import('../../server/workspace/project-chats.js');
  const { readMovedFolders, rebasePath } = await import('../../server/workspace/folder-rebind.js');
  const marker = { kind: 'locate', source: root, destination: moved, sourceKey: normalizeWorkspacePathKey(root) };
  marker.folders = await readMovedFolders(marker);
  // Stopped after the chats moved and before anything else did.
  writeSessionMeta(db, MOVE_KEY, marker);
  rebindChats(db, (value) => rebasePath(marker, value), () => identity('project', checkoutKey(moved)));

  const away = `${moved}-away`;
  await fs.rename(moved, away);
  await recoverProjectMove();
  await recoverProjectMove();
  await fs.rename(away, moved);
  assert.equal(readSessionMeta(db, MOVE_KEY), null);
  assert.equal(projectMoveBlocks(moved), false);
  assert.equal(chatPath('crashed'), target);
  assert.equal((await readResource('issues')).issues.find((issue) => issue.id === 'CR-1').workspacePath, target);
  clearMemoryProjectCache();
  assert.equal((await readMemory(memory.meta.id, { project: await resolveMemoryProject(moved) })).body, memory.body);
  assert.ok((await readConfigJson('config.json')).workspace.recentPaths.includes(moved));
});

describe('refusals change nothing', () => {
  let root, moved;
  beforeEach(async () => {
    ({ root, moved } = await project());
    addChat(`kept-${number}`, root);
    await moveByHand(root, moved);
  });
  const refuse = async (pattern, to = moved, from = root) => {
    await assert.rejects(relocateMissingProject(from, to), pattern);
    assert.equal(chatPath(`kept-${number}`), normalizeWorkspacePath(root));
    assert.equal(readSessionMeta(db, MOVE_KEY), null);
    assert.equal(projectMoveBlocks(moved), false);
  };
  const setting = (change) => updateConfigJson('config.json', (meta) => ({ ...meta, ...change(meta) }));

  test('the project is still there', async () => {
    await fs.mkdir(root);
    await refuse(/still at its old location/);
  });
  test('the new place is missing, a file, reserved, or around the old one', async () => {
    await refuse(/could not be found/, path.join(base, 'nowhere'));
    await refuse(/not a file/, path.join(moved, 'a.ts'));
    await refuse(/reserved/, getScratchWorkspacePath());
    await refuse(/not the one around it/, path.dirname(root));
    await refuse(/absolute/, 'relative');
  });
  test('a project Minnow never had', async () => {
    await refuse(/doesn’t know a project/, moved, path.join(base, 'never-opened'));
  });
  test('the new place is open in a window', async () => {
    openWorkspace(moved);
    try { await refuse(/Close the window/); } finally { closeWorkspace(moved); }
  });
  test('the new place has its own chats', async () => {
    addChat(`theirs-${number}`, moved);
    await refuse(/already has chats of its own/);
  });
  test('the new place has its own settings', async () => {
    const key = normalizeWorkspacePathKey(moved);
    await setting((meta) => ({ workspaceProfiles: { [normalizeWorkspacePath(root)]: 'one', [normalizeWorkspacePath(moved)]: 'two' }, workspace: meta.workspace }));
    await refuse(/settings at the destination/);
    await setting((meta) => ({ workspaceProfiles: {}, workspace: { ...meta.workspace,
      devServersByPath: { [normalizeWorkspacePathKey(root)]: { servers: [] }, [key]: { servers: [{ id: 'mine', source: 'user' }] } } } }));
    await refuse(/settings at the destination/);
    await setting((meta) => ({ workspace: { ...meta.workspace, devServersByPath: {} } }));
  });
  test('the new place has its own issues', async () => {
    await updateIssuesResource((state) => ({ ...state, issues: [...state.issues, { id: 'THEIRS-1', title: 'x', workspacePath: normalizeWorkspacePath(moved) }] }));
    await refuse(/issues at the destination/);
  });
  test('the new place is its own workspace', async () => {
    const extra = path.join(base, `extra-${number}`);
    await fs.mkdir(extra);
    await addWorkspaceFolder(moved, extra);
    await refuse(/already registered at the new location/);
  });
  test('the new place is inside another folder of the workspace', async () => {
    const around = path.dirname(moved);
    await addWorkspaceFolder(root, around);
    await refuse(/overlaps another folder/);
  });
  test('a chat still works in its own copy', async () => {
    const copy = path.join(home, 'worktrees', 'live', 'chat', `c${number}`);
    await fs.mkdir(copy, { recursive: true });
    db.prepare('UPDATE chats SET worktree_root=? WHERE id=?').run(copy, `kept-${number}`);
    await refuse(/works in its own copy/);
  });
  test('a chat is still running', async () => {
    db.prepare("INSERT INTO chat_executions(execution_id,chat_id,status,created_at,updated_at) VALUES (?,?,'running',0,0)").run(`run-${number}`, `kept-${number}`);
    await refuse(/Stop chats/);
  });
  test('an automation uses the project', async () => {
    const job = await createJob({ label: 'Nightly', prompt: 'Check', schedule: { kind: 'interval', value: '1h' }, workspacePath: moved, providerId: 'p', modelId: 'm' });
    await refuse(/automations/);
    await deleteJob(job.id);
  });
  test('the repository there is broken', async () => {
    await fs.writeFile(path.join(moved, '.git'), 'gitdir: /nowhere\n');
    await refuse(/could not read the Git repository/);
  });
});
