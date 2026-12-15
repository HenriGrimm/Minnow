import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import http from 'node:http';
import { after, before, test } from 'node:test';
import { brainWorkspaceKeyFromPath } from '../../server/brain/paths.js';
import { recordCodeActivity, readCodeActivity } from '../../server/activity/store.js';
import { authenticateMcpToken, createMcpConnection } from '../../server/auth/mcp-store.js';
import { closeCodeDbForTests, codeDbPath, getCodeDb, upsertEdge, upsertFileHash, upsertSymbol } from '../../server/brain/code/schema.js';
import { createPage, readPage, updatePage } from '../../server/brain/store.js';
import { resolveMemoryProject } from '../../server/brain/memory/scope.js';
import { createMemory, readMemory } from '../../server/brain/memory/store.js';
import { checkoutKey, identity } from '../../server/chats/checkout-identity.js';
import { loadChatProjectRegistry } from '../../server/chats/context.js';
import { createChatRepository } from '../../server/chats/repository.js';
import { ensureMinnowLayout } from '../../server/config/home.js';
import { closeSessionsDb, getSessionsDb, readSessionMeta, writeSessionMeta } from '../../server/config/sessions-db.js';
import { readConfigJson, readResource, updateConfigJson, updateIssuesResource } from '../../server/config/store.js';
import { normalizeWorkspacePath } from '../../server/config/validators.js';
import { actionSecrets, readActionSecrets } from '../../server/git/action-config.js';
import { localRunList } from '../../server/git/local-action-ops.js';
import { resolveRouterId, routerWorkspaceDigest } from '../../server/model-routers/store.js';
import { runProcess } from '../../server/process-runner.js';
import { getWorkspaceName, getWorkspaceRecord, updateRecords } from '../../server/workspace/folders.js';
import { handleWorkspaceRequest } from '../../server/workspace/middleware.js';
import { closeWorkspace, openWorkspace } from '../../server/workspace/open-workspaces.js';
import { moveRecentProject, recoverProjectMove } from '../../server/workspace/project-move.js';
import { getDefaultWorkspaceRoot, normalizeWorkspacePathKey, setDefaultWorkspaceRoot, touchRecentWorkspacePath } from '../../server/workspace/root.js';
import { httpRequest, rmTestHome, setTestHome } from '../config/test-helpers.js';

let home, projects, db;
before(async () => {
  home = setTestHome(process.env, 'minnow-project-move');
  await ensureMinnowLayout();
  home = await fs.realpath(home);
  projects = path.join(home, 'Projects');
  await fs.mkdir(projects);
  db = getSessionsDb();
});
after(async () => {
  closeSessionsDb();
  closeCodeDbForTests();
  await rmTestHome(home);
});

async function project(name) {
  const root = path.join(home, name);
  await fs.mkdir(root);
  await fs.writeFile(path.join(root, '.local-test'), 'local work\n');
  await touchRecentWorkspacePath(root);
  return root;
}

async function git(cwd, ...args) {
  const result = await runProcess('git', args, { cwd, timeout: 10000 });
  assert.equal(result.code, 0, result.stderr);
  return result.stdout.trim();
}

test('host move preserves a Git folder, local files, managed chats, groups and recent/default registration', async t => {
  const source = await project('move-this');
  const destination = path.join(projects, path.basename(source));
  await git(source, 'init');
  await git(source, 'add', '.local-test');
  await git(source, '-c', 'user.email=move@example.test', '-c', 'user.name=Move Test', 'commit', '-m', 'initial');
  const head = await git(source, 'rev-parse', 'HEAD');
  await fs.writeFile(path.join(source, '.gitignore'), '.env\n');
  await fs.writeFile(path.join(source, '.env'), 'ignored test fixture');
  await setDefaultWorkspaceRoot(source);
  const oldKey = normalizeWorkspacePathKey(source);
  const oldPath = normalizeWorkspacePath(source);
  const brainPath = `workspaces/${brainWorkspaceKeyFromPath(source)}/notes.md`;
  await createPage({ relPath: brainPath, body: 'Keep these notes.', skipVectorSync: true });
  await updateConfigJson('config.json', meta => ({ ...meta, brain: { ...meta.brain, embeddings: { enabled: false } } }));
  const memory = await createMemory({ project: await resolveMemoryProject(source),
    title: 'Move preserves release cadence', body: 'Release on Fridays.', kind: 'decision' });
  await updateIssuesResource(state => ({
    ...state,
    issues: [...state.issues, { id: 'MOV-8', title: 'Keep this issue', workspacePath: oldPath }],
    workspaces: { ...state.workspaces, [oldPath]: { projectKey: 'MOV', nextId: 9 } },
  }));
  const oldProject = identity('project', checkoutKey(source));
  const oldWorkspace = identity('workspace', checkoutKey(source));
  const repository = createChatRepository({ db });
  db.prepare('INSERT INTO groups(id, name, workspace_path) VALUES (?,?,?)').run('group', 'Folder', oldPath);
  db.prepare('INSERT INTO chats(id, name, workspace_path, group_id) VALUES (?,?,?,?)').run('chat', 'Keep history', oldPath, 'group');
  writeSessionMeta(db, 'lastActiveChatIdByWorkspace', { [oldPath]: 'chat' });
  db.prepare('INSERT INTO messages(chat_id,seq,payload_json) VALUES (?,?,?)').run('chat', 1, '{"role":"user","content":"Keep this"}');
  repository.ensureManagedChat('chat', {
    projectId: oldProject,
    profile: { profileId: 'move-profile', profileVersion: 1, snapshot: { policy: { workspaceIds: [oldWorkspace], permissionLevel: 'manual' } } },
  });
  await updateConfigJson('config.json', meta => ({
    ...meta, workspace: { ...meta.workspace, devServerSettingsByPath: { [oldKey]: { port: 16500 } } },
  }));
  const server = http.createServer((req, res) => {
    // Simulate the authentication middleware's principal.
    if (req.url.includes('host=1')) req.minnowAuth = { kind: 'host' };
    const url = new URL(req.url, 'http://127.0.0.1');
    void handleWorkspaceRequest(req, res, url.pathname, url.searchParams);
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  const body = { path: source, parentPath: projects };
  assert.equal((await httpRequest(url, 'POST', '/api/workspace/move', body)).status, 403);
  const result = await httpRequest(url, 'POST', '/api/workspace/move?host=1', body);
  assert.equal(result.status, 200, result.text);
  assert.equal(result.json.path, destination);
  await assert.rejects(fs.stat(source), { code: 'ENOENT' });
  assert.equal(await git(destination, 'rev-parse', 'HEAD'), head);
  assert.equal(await fs.readFile(path.join(destination, '.env'), 'utf8'), 'ignored test fixture');
  const info = await httpRequest(url, 'GET', '/api/workspace');
  assert.ok(info.json.recent.some(row => row.path === destination && row.exists));
  assert.ok(!info.json.recent.some(row => row.path === source));
  assert.equal(getDefaultWorkspaceRoot(), destination);
  const config = await readConfigJson('config.json');
  assert.equal(config.workspace.path, destination);
  assert.deepEqual(config.workspace.devServerSettingsByPath, { [normalizeWorkspacePathKey(destination)]: { port: 16500 } });
  const issueState = await readResource('issues');
  assert.equal(issueState.issues.find(issue => issue.id === 'MOV-8').workspacePath, normalizeWorkspacePath(destination));
  assert.equal(issueState.workspaces[normalizeWorkspacePath(destination)].projectKey, 'MOV');
  assert.equal(issueState.workspaces[oldPath], undefined);
  const page = await readPage(brainPath);
  assert.equal(page.meta.assignedWorkspace, brainWorkspaceKeyFromPath(destination));
  assert.equal(page.body.trim(), 'Keep these notes.');
  const movedMemory = await readMemory(memory.meta.id, { project: await resolveMemoryProject(destination) });
  assert.equal(movedMemory.body, memory.body);
  assert.notEqual(movedMemory.meta.projectKey, memory.meta.projectKey);
  const { projectId, scope } = await loadChatProjectRegistry(destination);
  assert.equal(repository.getChatProjectId('chat'), projectId);
  assert.deepEqual(repository.getLatestProfile('chat').snapshot.policy, { workspaceIds: [scope.workspaceId], permissionLevel: 'manual' });
  assert.deepEqual(repository.getProfile('move-profile', 1).snapshot.policy.workspaceIds, [oldWorkspace]);
  assert.equal(repository.getChat('chat').workspacePath, normalizeWorkspacePath(destination));
  assert.deepEqual(readSessionMeta(db, 'lastActiveChatIdByWorkspace'), { [normalizeWorkspacePath(destination)]: 'chat' });
  assert.equal(db.prepare('SELECT workspace_path FROM groups WHERE id=?').get('group').workspace_path, normalizeWorkspacePath(destination));
  assert.equal(db.prepare('SELECT payload_json FROM messages WHERE chat_id=?').get('chat').payload_json, '{"role":"user","content":"Keep this"}');
});

test('rejects collisions, nested destinations, open projects and unregistered sources without changing files', async () => {
  const source = await project('reject-this');
  const destination = path.join(projects, path.basename(source));
  await fs.mkdir(destination);
  await fs.writeFile(path.join(destination, 'existing'), 'do not overwrite');
  await assert.rejects(moveRecentProject(source, projects), /already exists/);
  assert.equal(await fs.readFile(path.join(destination, 'existing'), 'utf8'), 'do not overwrite');
  await fs.mkdir(path.join(source, 'child'));
  await assert.rejects(moveRecentProject(source, path.join(source, 'child')), /outside this project/);
  const other = path.join(home, 'target');
  await fs.mkdir(other);
  openWorkspace(source);
  try {
    await assert.rejects(moveRecentProject(source, other), /Close the project/);
  } finally {
    closeWorkspace(source);
  }
  const unregistered = path.join(home, 'unregistered');
  await fs.mkdir(unregistered);
  await assert.rejects(moveRecentProject(unregistered, other), /Only recent projects/);
  assert.equal(await fs.readFile(path.join(source, '.local-test'), 'utf8'), 'local work\n');
  assert.equal(readSessionMeta(db, 'pendingProjectMove'), null);
});

test('refuses to move a project with linked Git worktrees', async () => {
  const source = await project('with-worktree');
  await git(source, 'init');
  await git(source, 'add', '.local-test');
  await git(source, '-c', 'user.email=move@example.test', '-c', 'user.name=Move Test', 'commit', '-m', 'initial');
  const worktree = path.join(home, 'linked');
  await git(source, 'worktree', 'add', '--detach', worktree);
  await assert.rejects(moveRecentProject(source, projects), /linked Git worktrees/);
  assert.equal(await git(worktree, 'rev-parse', 'HEAD'), await git(source, 'rev-parse', 'HEAD'));
});

test('refuses to move a project with unfinished conversation work', async () => {
  const source = await project('chat-is-running');
  const id = 'in-progress-chat';
  db.prepare('INSERT INTO chats(id,workspace_path) VALUES (?,?)').run(id, normalizeWorkspacePath(source));
  db.prepare("INSERT INTO chat_executions(execution_id,chat_id,status,created_at,updated_at) VALUES (?,?,'running',0,0)")
    .run('in-progress-run', id);
  await assert.rejects(moveRecentProject(source, projects), /Stop chats/);
  assert.equal(await fs.readFile(path.join(source, '.local-test'), 'utf8'), 'local work\n');
  assert.equal(readSessionMeta(db, 'pendingProjectMove'), null);
});

test('retired board ownership still prevents relocating its project', async () => {
  const source = await project('retired-board-project');
  const boardId = 'legacy-board';
  const journal = path.join(home, 'boards', boardId, 'journal.jsonl');
  await fs.mkdir(path.dirname(journal), { recursive: true });
  const original = '\n' + JSON.stringify({ type: 'board.created', boardId, workspacePath: source }) + '\n{broken tail\n';
  await fs.writeFile(journal, original);
  await assert.rejects(moveRecentProject(source, projects), /saved boards/);
  assert.equal(await fs.readFile(journal, 'utf8'), original);
  assert.equal(await fs.readFile(path.join(source, '.local-test'), 'utf8'), 'local work\n');
});

test('restart completes a recorded rename, without repeating the rename or losing chats', async () => {
  const source = await project('resume-this');
  const destination = path.join(projects, path.basename(source));
  const stat = await fs.stat(source, { bigint: true });
  writeSessionMeta(db, 'pendingProjectMove', {
    source, destination, sourceKey: normalizeWorkspacePathKey(source), stamp: [stat.dev, stat.ino, stat.birthtimeNs].join(':'),
  });
  db.prepare('INSERT INTO chats(id,workspace_path) VALUES (?,?)').run('recovery-chat', normalizeWorkspacePath(source));
  await fs.rename(source, destination);
  await recoverProjectMove();
  await recoverProjectMove();
  assert.equal(readSessionMeta(db, 'pendingProjectMove'), null);
  assert.equal((await readConfigJson('config.json')).workspace.recentPaths[0], destination);
  assert.equal(createChatRepository({ db }).getChat('recovery-chat').workspacePath, normalizeWorkspacePath(destination));
});

const slashed = value => value.split(path.sep).join('/');

test('a move carries everything stored under the old path, in every workspace that names the folder', async () => {
  // Capital letters: some stores fold the case of a path on Windows and some do not.
  const source = await project('Everything');
  const destination = path.join(projects, 'Everything');
  const nested = path.join(source, 'packages', 'Lib');
  await fs.mkdir(nested, { recursive: true });
  await git(source, 'init');
  await fs.writeFile(path.join(source, '.gitignore'), 'packages/\n');
  await git(source, '-c', 'user.email=move@example.test', '-c', 'user.name=Move Test', 'commit', '--allow-empty', '-m', 'initial');
  const [oldKey, newKey] = [source, destination].map(normalizeWorkspacePathKey);
  const [oldPath, newPath] = [source, destination].map(normalizeWorkspacePath);
  const outside = path.join(home, 'outside');
  await updateRecords(workspaces => {
    workspaces.set(oldKey, { main: source, name: 'All', folders: [{ id: 'outside', path: outside }], removed: [{ id: 'old', path: path.join(source, 'old') }] });
    workspaces.set(normalizeWorkspacePathKey(outside), { main: outside, folders: [{ id: 'everything', path: source }], removed: [{ id: 'lib', path: nested }] });
  });
  await updateConfigJson('config.json', meta => ({
    ...meta, workspaceProfiles: { [oldPath]: 'profile-1' }, terminal: { ...meta.terminal, workspaceShellProfiles: { [oldKey]: 'bash' } },
    workspace: { ...meta.workspace,
      filePanelByPath: {
        [oldKey]: { openViewerTabs: ['a.ts'], recentViewerFilesByWorkspace: { [slashed(source)]: [{ path: 'a.ts', openedAt: 1 }] } },
        [normalizeWorkspacePathKey(outside)]: { openViewerTabs: ['mine.ts', `${slashed(source)}/a.ts`], expandedDirs: [slashed(source)] },
      },
      devServersByPath: { [oldKey]: { servers: [{ id: 'dev', cwd: path.join(source, 'web') }] }, [normalizeWorkspacePathKey(nested)]: { servers: [{ id: 'lib-dev' }] } },
      terminalByPath: { [normalizeWorkspacePathKey(outside)]: { tabs: [{ id: 't', boundCwd: source }] } },
    },
  }));
  writeSessionMeta(db, 'codeChangeTotalsByWorkspace', { [oldPath]: { additions: 5, deletions: 2 } });
  await actionSecrets({ cwd: source, name: 'TOKEN', value: 'test-value' });
  recordCodeActivity(source, { id: 'edit', additions: 4, deletions: 1, source: 'agent', paths: ['a.ts'] });
  const { token } = createMcpConnection({ name: 'Editor', workspace: source, access: 'read' });
  const runFile = path.join(home, 'runs', 'actions', 'local-00000000-0000-4000-8000-000000000000.json');
  await fs.mkdir(path.dirname(runFile), { recursive: true });
  await fs.writeFile(runFile, JSON.stringify({ id: 'local-00000000-0000-4000-8000-000000000000', cwd: source, status: 'completed', startedAt: new Date().toISOString(), finishedAt: new Date().toISOString() }));
  const routers = path.join(home, 'model-routers', 'global-v2.json');
  await fs.mkdir(path.dirname(routers), { recursive: true });
  await fs.writeFile(routers, JSON.stringify({ version: 2, routers: [], revision: 0, aliases: { [`${routerWorkspaceDigest(source)}:old-pool`]: 'pool-1', 'other:old-pool': 'pool-2' }, legacyDefaults: {} }));

  const [fromBrain, outsideBrain] = [source, outside].map(brainWorkspaceKeyFromPath);
  const symbol = `${fromBrain}:a.ts#run`, index = getCodeDb(fromBrain);
  upsertSymbol(index, { id: symbol, repo: fromBrain, kind: 'function', name: 'run', file: 'a.ts', line_start: 1, line_end: 2, signature: 'run()', doc: '', content_hash: 'h1', pagerank: 0, usage_count: 0 });
  upsertSymbol(index, { id: `${fromBrain}:a.ts#stop`, repo: fromBrain, kind: 'function', name: 'stop', file: 'a.ts', line_start: 3, line_end: 4, signature: '', doc: '', content_hash: 'h2', pagerank: 0, usage_count: 0 });
  upsertEdge(index, symbol, `${fromBrain}:a.ts#stop`, 'calls');
  upsertFileHash(index, fromBrain, 'a.ts', 'sha', 1);
  const page = `workspaces/${outsideBrain}/how-it-runs.md`;
  const { meta: { id: pageId } } = await createPage({ relPath: page, body: 'See run.', skipVectorSync: true });
  await updatePage(page, { anchors: [symbol], skipAnchorSync: true });
  for (const key of [fromBrain, outsideBrain]) {
    getCodeDb(key).prepare('INSERT INTO anchors VALUES (?,?,?,?)').run(pageId, symbol, fromBrain, 'h1');
  }

  assert.equal(await moveRecentProject(source, projects), destination);

  assert.equal(getWorkspaceRecord(source), null);
  assert.equal(getWorkspaceName(destination), 'All');
  assert.deepEqual(getWorkspaceRecord(destination).removed.map(row => row.path), [path.join(destination, 'old')]);
  assert.deepEqual(getWorkspaceRecord(outside).folders.map(row => [row.id, row.path]), [['everything', destination]]);
  assert.deepEqual(getWorkspaceRecord(outside).removed.map(row => row.path), [path.join(destination, 'packages', 'Lib')]);
  const config = await readConfigJson('config.json');
  assert.deepEqual(config.workspaceProfiles, { [newPath]: 'profile-1' });
  assert.deepEqual(config.terminal.workspaceShellProfiles, { [newKey]: 'bash' });
  assert.deepEqual(config.workspace.filePanelByPath[newKey], { openViewerTabs: ['a.ts'], recentViewerFilesByWorkspace: { [slashed(destination)]: [{ path: 'a.ts', openedAt: 1 }] } });
  assert.deepEqual(config.workspace.filePanelByPath[normalizeWorkspacePathKey(outside)], { openViewerTabs: ['mine.ts', `${slashed(destination)}/a.ts`], expandedDirs: [slashed(destination)] });
  assert.deepEqual(config.workspace.devServersByPath, { [newKey]: { servers: [{ id: 'dev', cwd: path.join(destination, 'web') }] },
    [normalizeWorkspacePathKey(path.join(destination, 'packages', 'Lib'))]: { servers: [{ id: 'lib-dev' }] } });
  assert.equal(config.workspace.terminalByPath[normalizeWorkspacePathKey(outside)].tabs[0].boundCwd, destination);
  assert.deepEqual(readSessionMeta(db, 'codeChangeTotalsByWorkspace'), { [newPath]: { additions: 5, deletions: 2 } });
  assert.deepEqual(await readActionSecrets(destination), { TOKEN: 'test-value' });
  assert.deepEqual(readCodeActivity(destination).days.map(day => day.additions), [4]);
  assert.equal(authenticateMcpToken(token, destination)?.kind, 'mcp');
  assert.deepEqual((await localRunList({ cwd: destination })).runs.map(run => run.cwd), [destination]);
  assert.equal(await resolveRouterId('old-pool', destination), 'pool-1');

  const toBrain = brainWorkspaceKeyFromPath(destination), moved = getCodeDb(toBrain), id = `${toBrain}:a.ts#run`;
  assert.deepEqual(moved.prepare('SELECT id, repo FROM symbols WHERE name = ?').get('run'), { id, repo: toBrain });
  assert.deepEqual(moved.prepare('SELECT src_symbol, dst_symbol FROM edges').all(), [{ src_symbol: id, dst_symbol: `${toBrain}:a.ts#stop` }]);
  assert.equal(moved.prepare("SELECT s.name FROM symbols_fts f JOIN symbols s ON s.rowid = f.rowid WHERE symbols_fts MATCH 'run'").get().name, 'run');
  assert.equal(moved.prepare('SELECT repo FROM file_hashes').get().repo, toBrain);
  for (const key of [toBrain, outsideBrain]) {
    assert.deepEqual(getCodeDb(key).prepare('SELECT symbol_id, repo, symbol_hash_at_synth AS hash FROM anchors').all(), [{ symbol_id: id, repo: toBrain, hash: 'h1' }]);
  }
  await assert.rejects(fs.stat(codeDbPath(fromBrain)), { code: 'ENOENT' });
  assert.deepEqual((await readPage(page)).meta.anchors, [id]);
});

test('refuses while the folder is an added folder of an open workspace, or would land inside another one', async () => {
  const source = await project('shared-folder');
  const opened = path.join(home, 'opened'), around = path.join(home, 'around');
  await fs.mkdir(opened);
  await fs.mkdir(around);
  await updateRecords(workspaces => {
    workspaces.set(normalizeWorkspacePathKey(opened), { main: opened, folders: [{ id: 'shared-folder', path: source }], removed: [] });
  });
  openWorkspace(opened);
  try {
    await assert.rejects(moveRecentProject(source, projects), /any open workspace that includes its folder/);
  } finally {
    closeWorkspace(opened);
  }
  await assert.rejects(moveRecentProject(source, opened), /overlaps another folder of the opened workspace/);
  await updateRecords(workspaces => {
    const main = path.join(around, 'shared-folder');
    workspaces.set(normalizeWorkspacePathKey(main), { main, name: 'Taken', folders: [], removed: [] });
  });
  await assert.rejects(moveRecentProject(source, around), /already registered at the new location/);
  assert.equal(await fs.readFile(path.join(source, '.local-test'), 'utf8'), 'local work\n');
  assert.equal(readSessionMeta(db, 'pendingProjectMove'), null);
});

test('refuses settings already saved for the destination, however their path is spelled', async () => {
  const source = await project('Profiled');
  const profiles = Object.fromEntries([source, path.join(projects, 'Profiled')].map(root => [normalizeWorkspacePath(root), 'p']));
  await updateConfigJson('config.json', meta => ({ ...meta, workspaceProfiles: profiles }));
  await assert.rejects(moveRecentProject(source, projects), /settings at the destination/);
  await updateConfigJson('config.json', meta => ({ ...meta, workspaceProfiles: {} }));
});

test('restart finishes a move that stopped between any two updates', async () => {
  const source = await project('Resume-steps');
  const destination = path.join(projects, 'Resume-steps');
  await git(source, 'init');
  const memory = await createMemory({ project: await resolveMemoryProject(source), title: 'Resume cadence', body: 'Still here.', kind: 'decision' });
  await actionSecrets({ cwd: source, name: 'TOKEN', value: 'test-value' });
  db.prepare('INSERT INTO chats(id,workspace_path) VALUES (?,?)').run('steps-chat', normalizeWorkspacePath(source));
  await updateRecords(workspaces => { workspaces.set(normalizeWorkspacePathKey(source), { main: source, name: 'Resume', folders: [], removed: [] }); });
  const { readMovingFolders, rebaseRecords, rebasePath, rebindFolders } = await import('../../server/workspace/folder-rebind.js');
  const { rebindChats } = await import('../../server/workspace/project-chats.js');
  const stat = await fs.stat(source, { bigint: true });
  const move = { source, destination, sourceKey: normalizeWorkspacePathKey(source), stamp: [stat.dev, stat.ino, stat.birthtimeNs].join(':'), folders: await readMovingFolders(source) };
  const marker = structuredClone(move);
  writeSessionMeta(db, 'pendingProjectMove', marker);
  await fs.rename(source, destination);
  const steps = [
    () => rebindChats(db, root => rebasePath(move, root), root => identity('project', checkoutKey(rebasePath(move, root)))),
    () => updateRecords(workspaces => rebaseRecords(workspaces, move)),
    () => rebindFolders(move),
  ];
  for (let done = 0; done <= steps.length; done += 1) {
    if (done) await steps[done - 1]();
    writeSessionMeta(db, 'pendingProjectMove', marker);
    await recoverProjectMove();
    assert.equal(readSessionMeta(db, 'pendingProjectMove'), null);
    assert.equal(db.prepare('SELECT workspace_path FROM chats WHERE id=?').get('steps-chat').workspace_path, normalizeWorkspacePath(destination));
    assert.equal(getWorkspaceName(destination), 'Resume');
    assert.deepEqual(await readActionSecrets(destination), { TOKEN: 'test-value' });
    assert.equal((await readMemory(memory.meta.id, { project: await resolveMemoryProject(destination) })).body, memory.body);
  }
});
