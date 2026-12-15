/**
 * Give a project another main folder path: move it, locate it after it was moved
 * without Minnow, or let an added folder become the main one.
 *
 * A main folder's path is the key for chats, settings, memory and more, spread
 * over sessions.db, config.json, workspaces.json and several files. Each of the
 * three writes a marker first. If Minnow stops half-way, the next start reads
 * the marker and runs the steps again; every step can be repeated.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { checkoutKey, identity } from '../chats/checkout-identity.js';
import { loadChatProjectRegistry } from '../chats/context.js';
import { getMinnowHome } from '../config/home.js';
import { getSessionsDb } from '../config/sessions-db.js';
import { readSessionMeta, writeSessionMeta } from '../config/sessions-schema.js';
import { readConfigJson, readResource, updateConfigJson, updateIssuesResource } from '../config/store.js';
import { normalizeWorkspacePath } from '../config/validators.js';
import { listDevServerStatuses } from '../dev-server/manager.js';
import { actionWorktreeOwner } from '../git/action-run-lock.js';
import { listBoards, readBoardIdentity } from './legacy-board-journals.js';
import { runProcess } from '../process-runner.js';
import { hasJobsForWorkspace } from '../scheduler/store.js';
import { listKnownActiveRuns } from '../terminal-runner.js';
import {
  assertFoldersCanRebind, assertRecordsCanRebase, claimChatPages, inside, overlaps, readMovedFolders, readMovingFolders,
  rebaseRecords, rebasePath, rebindFolders, recordsNaming,
} from './folder-rebind.js';
import {
  getWorkspaceFolders, listWorkspaceRecords, MAIN_FOLDER_ID, readRecordsForChange, updateRecords, WorkspaceFolderError,
} from './folders.js';
import { assertChatsCanSwap, finishSwap, swapChats } from './make-main.js';
import { listOpenWorkspaces } from './open-workspaces.js';
import { rebasePanel } from './panel-paths.js';
import { chatBusy, hasLiveCopy, hasOwnCopy, isBoardRow, keepsNothing, readWorkspaceChats, rebindChats } from './project-chats.js';
import { discoverWorkspaceRepos, invalidateWorkspaceRepos } from './repos.js';
import {
  dedupeRecentPaths, getAppRoot, getScratchWorkspacePath, isEligibleRecentWorkspacePath, isScratchWorkspacePath,
  normalizeWorkspacePathKey, readRecentPathsFromMeta, repointDefaultAfterMove,
} from './root.js';

const MOVE_KEY = 'pendingProjectMove';
const IN_PROGRESS = 'A project move is already in progress. If it did not finish, restart Minnow to recover it.';
const UNREADABLE_REPOSITORY = 'Minnow could not read the Git repository in this folder. Check that Git works there, then try again.';
/** The marker being worked on. Both folders are locked until it is cleared. */
let moving = null;

export function projectMoveBlocks(value) {
  if (!moving || !value) return false;
  const blocks = root => overlaps(moving.source, root) || overlaps(moving.destination, root);
  if (blocks(value)) return true;
  try { return blocks(fs.realpathSync.native(value)); } catch { return false; }
}

function lstat(value) {
  try { return fs.lstatSync(value, { bigint: true }); }
  catch (error) { if (error.code !== 'ENOENT') throw error; return null; }
}

function stamp(stat) {
  return stat?.isDirectory() && stat.ino !== 0n && stat.birthtimeNs !== 0n
    ? [stat.dev, stat.ino, stat.birthtimeNs].join(':') : null;
}

function absolute(value) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0')) {
    throw new Error('Choose an absolute project and destination folder.');
  }
  return path.resolve(value);
}

/** An open workspace is in the way when any of its folders is, not only its main one. */
function isOpen(...roots) {
  return listOpenWorkspaces().some(({ path: main }) => getWorkspaceFolders(main).some(folder => {
    let real = folder.path;
    try { real = fs.realpathSync.native(real); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    return roots.some(root => overlaps(real, root));
  }));
}

function assertClosed(source, destination) {
  if (isOpen(source, destination)) throw new Error('Close the project and any open workspace that includes its folder before moving it.');
}

function isReserved(folder) {
  return [getAppRoot(), getScratchWorkspacePath(), path.join(getMinnowHome(), 'worktrees')].some(root => overlaps(folder, root)) ||
    inside(folder, getMinnowHome()) || !isEligibleRecentWorkspacePath(folder);
}

async function assertGitCanMove(source, parent) {
  const repos = await discoverWorkspaceRepos(source, { refresh: true });
  if (lstat(path.join(source, '.git')) && !repos.some(repo => repo.isRoot)) {
    throw new Error('Minnow could not verify the project’s Git repository.');
  }
  for (const repo of repos) {
    const marker = lstat(path.join(repo.absPath, '.git'));
    if (!marker?.isDirectory()) {
      throw new Error('Only standalone Git repositories can be moved, not linked checkouts or folders inside a repository.');
    }
    const gitDir = path.join(repo.absPath, '.git');
    const refs = await fsp.readdir(path.join(gitDir, 'worktrees')).catch(error => {
      if (error.code === 'ENOENT') return [];
      throw error;
    });
    if (refs.length) throw new Error('Remove linked Git worktrees or prune stale registrations before moving this project.');
    if (lstat(path.join(gitDir, 'objects', 'info', 'alternates'))) {
      throw new Error('A repository in this project uses an external Git object store.');
    }
    // A custom worktree path or a relocated .git directory is not portable.
    const worktree = await runProcess('git', ['config', '--local', '--get', 'core.worktree'], { cwd: repo.absPath, timeout: 5000 });
    if (worktree.code !== 1) throw new Error('A repository in this project has a custom Git worktree or unreadable Git configuration.');
    if (actionWorktreeOwner(repo.absPath)) throw new Error('Wait for this project’s running action to finish, or stop it, before moving the project.');
  }
  if (!repos.some(repo => repo.isRoot)) {
    const result = await runProcess('git', ['rev-parse', '--is-inside-work-tree'], { cwd: parent, timeout: 5000 });
    if (result.code === 0) throw new Error('Choose a destination outside existing Git repositories.');
  }
}

async function assertNoBoards(source) {
  for (const id of await listBoards()) {
    const board = await readBoardIdentity(id).catch(error => {
      if (error.code === 'ENOENT' || error.message === 'board has no creation event') return null;
      throw error;
    });
    if (board?.workspacePath && overlaps(source, board.workspacePath)) {
      throw new Error('This project has saved boards. Board relocation is not supported.');
    }
  }
}

async function assertNoAutomations(source, destination) {
  if (await hasJobsForWorkspace(root => overlaps(source, root) || overlaps(destination, root))) {
    throw new Error('Reassign automations that use this project before moving it.');
  }
}

/** A linked checkout keeps its repository's project: `projects` then holds the id, by old workspace path. */
const projectAfter = move => root => move.projects?.[checkoutKey(root)] ?? identity('project', checkoutKey(rebasePath(move, root)));

/** Nothing may be running, and no chat may depend on the old path. */
function assertChatsCanMove(db, move) {
  const located = move.kind === 'locate';
  const { chats, groups } = readWorkspaceChats(db, root => inside(move.source, root));
  const there = readWorkspaceChats(db, root => inside(move.destination, root));
  if (there.groups.length || there.chats.some(row => !located || !keepsNothing(db, row))) {
    throw new Error(located ? 'This folder already has chats of its own, and they can’t be mixed with the project’s. Delete those chats first, or choose another folder.'
      : 'Minnow already has chats at the destination. Choose another folder.');
  }
  if (!located && [...chats, ...groups].some(row => checkoutKey(row.workspace_path) !== checkoutKey(move.source))) {
    throw new Error('This project contains another workspace with saved chats.');
  }
  const busy = chatBusy(db);
  for (const row of chats) {
    if (isBoardRow(row) || (!located && hasOwnCopy(row))) {
      throw new Error('A saved chat has a board or worktree binding. Project relocation does not support those bindings.');
    }
    if (hasLiveCopy(row)) {
      throw new Error(`A chat works in its own copy of this project, and Git ties that copy to the old location. Put the project back at ${move.source} and merge or discard the copy, or delete the chat. Then try again.`);
    }
    const before = [identity('project', checkoutKey(row.workspace_path)), projectAfter(move)(row.workspace_path)];
    if (row.project_id && !before.includes(row.project_id) && checkoutKey(row.project_id) !== checkoutKey(row.workspace_path)) {
      throw new Error('A saved chat belongs to a different Git project.');
    }
    if (busy(row)) throw new Error('Stop chats, resolve pending requests, and pause chat loops before moving the project.');
  }
  if (groups.some(isBoardRow)) throw new Error('This project has saved boards. Board relocation is not supported.');
}

const PATH_MAPS = ['devServerSettingsByPath', 'filePanelByPath', 'terminalByPath', 'devServersByPath', 'devServerByPath'];
/** Opening a folder writes these by itself, so locating a project may replace them. */
const REPLACEABLE = {
  filePanelByPath: () => true, terminalByPath: () => true, devServerByPath: () => true,
  // Servers from the project's own startup guide are found again at any path.
  devServersByPath: row => !row?.servers?.some?.(server => server?.source !== 'startup.md'),
};

/** `check` refuses to replace settings at the destination. Once the folder has moved, the project's own settings win. */
function configAfterMove(meta, move, { check = false } = {}) {
  const rebase = value => rebasePath(move, value);
  // A saved path may be spelled another way than the real one the move works with.
  const follow = value => typeof value === 'string' && path.isAbsolute(value) && normalizeWorkspacePathKey(value) === move.sourceKey
    ? move.destination : rebase(value);
  const moveKeys = (map, field, keyOf = normalizeWorkspacePathKey) => {
    let next = map;
    for (const [key, value] of Object.entries(map ?? {})) {
      const moved = follow(key);
      if (moved === key) continue;
      const target = keyOf(moved);
      if (check && Object.hasOwn(map, target) && !(move.kind === 'locate' && REPLACEABLE[field]?.(map[target]))) {
        throw new Error('Minnow already has project settings at the destination.');
      }
      if (next === map) next = { ...map };
      delete next[key];
      next[target] = value;
    }
    return next;
  };
  const withCheckout = row => row?.worktreeRoot ? { ...row, worktreeRoot: rebase(row.worktreeRoot) } : row;
  const withCwd = row => row?.cwd ? { ...row, cwd: rebase(row.cwd) } : row;
  const ws = { ...meta?.workspace };
  ws.recentPaths = dedupeRecentPaths(readRecentPathsFromMeta(meta).map(follow));
  if (ws.path) ws.path = follow(ws.path);
  // Other workspaces can have a tab, terminal or server in the moved folder too, so every row is read.
  const rows = {
    filePanelByPath: row => rebasePanel(row, move),
    terminalByPath: row => Array.isArray(row.tabs)
      ? { ...row, tabs: row.tabs.map(tab => tab?.boundCwd ? { ...tab, boundCwd: rebase(tab.boundCwd) } : tab) } : row,
    devServersByPath: row => Array.isArray(row.servers) ? { ...row, servers: row.servers.map(server => withCwd(withCheckout(server))) } : row,
    devServerByPath: row => row.servers && typeof row.servers === 'object'
      ? { ...row, servers: Object.fromEntries(Object.entries(row.servers).map(([id, server]) => [id, withCheckout(server)])) } : withCheckout(row),
  };
  for (const field of PATH_MAPS) {
    if (!ws[field]) continue;
    ws[field] = moveKeys(ws[field], field);
    if (rows[field]) {
      ws[field] = Object.fromEntries(Object.entries(ws[field]).map(([key, row]) => [key, row && typeof row === 'object' ? rows[field](row) : row]));
    }
  }
  const next = { ...meta, workspace: ws };
  if (meta?.desktopWorkspace?.path) next.desktopWorkspace = { ...meta.desktopWorkspace, path: follow(meta.desktopWorkspace.path) };
  if (meta?.filePanel) next.filePanel = rebasePanel(meta.filePanel, move);
  // Profiles keep the path's case and use forward slashes, unlike the maps above.
  if (meta?.workspaceProfiles) next.workspaceProfiles = moveKeys(meta.workspaceProfiles, 'workspaceProfiles', normalizeWorkspacePath);
  if (meta?.terminal?.workspaceShellProfiles) {
    next.terminal = { ...meta.terminal, workspaceShellProfiles: moveKeys(meta.terminal.workspaceShellProfiles, 'workspaceShellProfiles') };
  }
  return next;
}

function issuesAfterMove(state, move, { check = false } = {}) {
  const there = value => typeof value === 'string' && path.isAbsolute(value) && inside(move.destination, value);
  if (check && state.issues?.some(issue => there(issue.workspacePath))) throw new Error('Minnow already has issues at the destination.');
  let changed = false;
  const issues = state.issues?.map(issue => {
    const workspacePath = rebasePath(move, issue.workspacePath);
    if (workspacePath === issue.workspacePath) return issue;
    changed = true;
    return {
      ...issue, workspacePath: normalizeWorkspacePath(workspacePath),
      ...(issue.agent?.worktreePath ? { agent: { ...issue.agent, worktreePath: rebasePath(move, issue.agent.worktreePath) } } : {}),
    };
  });
  const workspaces = { ...state.workspaces };
  for (const [key, config] of Object.entries(state.workspaces ?? {})) {
    const moved = rebasePath(move, key);
    if (key === moved) continue;
    const target = normalizeWorkspacePath(moved);
    // Opening a folder names its tracker. One that never had an issue gives way to the project's.
    const unused = move.kind === 'locate' && !(workspaces[target]?.nextId > 1);
    if (check && Object.hasOwn(workspaces, target) && !unused) throw new Error('Minnow already has an issue tracker at the destination.');
    changed = true;
    delete workspaces[key];
    workspaces[target] = config;
  }
  return changed ? { ...state, issues, workspaces } : state;
}

async function assertSettingsCanMove(meta, move) {
  configAfterMove(meta, move, { check: true });
  const issues = await readResource('issues');
  if (issues) issuesAfterMove(issues, move, { check: true });
  assertRecordsCanRebase(await readRecordsForChange(), move);
}

/** Everything after the folder is at its new path. Returns how many chats lost their own copy of the project. */
async function finishMove(db, move) {
  if (move.kind === 'locate') {
    await claimChatPages(move.source, move.folders[0].to.brain);
  } else if (lstat(move.source) || stamp(lstat(move.destination)) !== move.stamp) {
    throw new Error('Cannot verify the moved folder. Restore the project to the move destination before restarting Minnow.');
  }
  const detached = rebindChats(db, root => rebasePath(move, root), projectAfter(move));
  const issues = await readResource('issues');
  if (issues && issuesAfterMove(issues, move) !== issues) {
    await updateIssuesResource(state => issuesAfterMove(state, move));
  }
  const named = recordsNaming(move.source, (await readRecordsForChange()).values());
  if (named.length) {
    await updateRecords(workspaces => rebaseRecords(workspaces, move), named.map(({ main }) => {
      const movedTo = rebasePath(move, main);
      return movedTo === main ? { main } : { main, movedTo };
    }));
  }
  await rebindFolders(move);
  await updateConfigJson('config.json', meta => configAfterMove(meta, move));
  repointDefaultAfterMove(move.source, move.destination);
  invalidateWorkspaceRepos(move.source);
  invalidateWorkspaceRepos(move.destination);
  writeSessionMeta(db, MOVE_KEY, null);
  return detached;
}

/** Finish what a process exit interrupted: a move, a locate or a change of main folder. */
export async function recoverProjectMove() {
  const db = getSessionsDb();
  const move = readSessionMeta(db, MOVE_KEY);
  if (!move) return;
  moving = move;
  if (move.kind === 'make-main') await finishSwap(db, move);
  else if (move.kind === 'locate' || stamp(lstat(move.source)) !== move.stamp) await finishMove(db, move);
  writeSessionMeta(db, MOVE_KEY, null);
  moving = null;
}

export async function moveRecentProject(sourcePath, parentPath) {
  if (moving) throw new Error(IN_PROGRESS);
  const requested = absolute(sourcePath);
  const source = await fsp.realpath(requested);
  const parent = await fsp.realpath(absolute(parentPath));
  const destination = path.join(parent, path.basename(source));
  const sourceKey = normalizeWorkspacePathKey(source);
  const stat = lstat(source);
  const parentStat = lstat(parent);
  const move = { source, destination, sourceKey, stamp: stamp(stat) };
  if (moving) throw new Error(IN_PROGRESS);
  if (!move.stamp || checkoutKey(requested) !== checkoutKey(source) || !stamp(parentStat)) {
    throw new Error('Choose a regular project folder and destination, not a project shortcut.');
  }
  if (isReserved(source) || isReserved(destination)) throw new Error('This project or destination is reserved.');
  if (inside(source, parent)) throw new Error('Choose a destination outside this project.');
  if (lstat(destination)) throw new Error('A file or folder with this project name already exists there.');
  if (stat.dev !== parentStat.dev) throw new Error('Choose a destination on the same drive. Minnow does not copy and delete project folders.');

  const db = getSessionsDb();
  moving = move;
  let renamed = false;
  let reserved = false;
  try {
    assertClosed(source, destination);
    const meta = await readConfigJson('config.json');
    const recent = readRecentPathsFromMeta(meta);
    if (!recent.some(p => checkoutKey(p) === checkoutKey(source))) throw new Error('Only recent projects can be moved.');
    if (recent.some(p => checkoutKey(p) === checkoutKey(destination) ||
        (checkoutKey(p) !== checkoutKey(source) && overlaps(p, source)))) {
      throw new Error('The project overlaps another recent workspace or the destination is already registered.');
    }
    await assertSettingsCanMove(meta, move); // Before touching the filesystem.
    await assertNoAutomations(source, destination);
    await assertNoBoards(source);
    const { servers } = await listDevServerStatuses(source);
    if (servers.some(row => row.runId || ['starting', 'running', 'stopping'].includes(row.status))) {
      throw new Error('Stop this project’s dev servers before moving it.');
    }
    await assertGitCanMove(source, parent);
    if ((await listKnownActiveRuns()).some(run => run.cwd && overlaps(source, run.cwd))) {
      throw new Error('Stop running project commands before moving the project.');
    }
    const folders = await readMovingFolders(source);
    assertClosed(source, destination);
    if (stamp(lstat(source)) !== move.stamp || stamp(lstat(parent)) !== stamp(parentStat)) {
      throw new Error('The project folder or destination changed during setup. Try again.');
    }
    assertChatsCanMove(db, move);
    move.folders = folders;
    writeSessionMeta(db, MOVE_KEY, move);
    // Reserve an empty destination on POSIX where rename could otherwise
    // overwrite an empty directory. Never copy or recursively remove folders.
    if (process.platform !== 'win32') {
      fs.mkdirSync(destination);
      reserved = true;
    } else if (lstat(destination)) {
      throw Object.assign(new Error('A file or folder with this project name already exists there.'), { code: 'EEXIST' });
    }
    fs.renameSync(source, destination);
    renamed = true;
    await finishMove(db, move);
    return destination;
  } catch (error) {
    if (renamed) throw new Error('The folder moved, but Minnow could not finish updating the project. Restart Minnow to recover it.', { cause: error });
    if (reserved) {
      try { fs.rmdirSync(destination); } catch { /* Do not remove anything placed there by another process. */ }
    }
    writeSessionMeta(db, MOVE_KEY, null);
    if (error.code === 'EXDEV') throw new Error('Choose a destination on the same drive. The project was not moved.');
    if (error.code === 'EEXIST') throw new Error('A file or folder with this project name already exists there.');
    throw error;
  } finally {
    if (!renamed || !readSessionMeta(db, MOVE_KEY)) moving = null;
  }
}

/** Project ids at the new path, for every workspace with chats inside the old one. */
async function readMovedProjects(db, move) {
  const projects = {};
  for (const { workspace_path: root } of readWorkspaceChats(db, value => inside(move.source, value)).chats) {
    const key = checkoutKey(root), at = rebasePath(move, root);
    if (Object.hasOwn(projects, key)) continue;
    const project = await loadChatProjectRegistry(at, { validateRoot: async () => {} }).catch(() => null);
    if (!project && lstat(path.join(at, '.git'))) throw new Error(UNREADABLE_REPOSITORY);
    projects[key] = project?.projectId;
  }
  return projects;
}

/** Only "not there" counts: a folder that can't be read right now is not a missing one. */
function assertGone(source) {
  let found;
  try { found = fs.lstatSync(source, { throwIfNoEntry: false }); }
  catch (error) { if (error.code !== 'ENOTDIR') throw new Error(`Minnow can’t tell whether the project is still at ${source}. Try again when that location can be read.`); }
  if (found) throw new Error('This project is still at its old location. Use Move project to move it.');
}

/**
 * Point a project whose main folder is gone at where it is now. Nothing on disk moves.
 * @param {string} sourcePath the recorded main folder
 * @param {string} newPath where the person says it is
 * @returns {Promise<{ path: string, warnings: string[] }>} `warnings` says what could not be carried over
 */
export async function relocateMissingProject(sourcePath, newPath) {
  if (moving) throw new Error(IN_PROGRESS);
  const source = absolute(sourcePath);
  const requested = absolute(newPath);
  assertGone(source);
  const stat = await fsp.stat(requested).catch(() => null);
  if (!stat) throw new Error(`${requested} could not be found.`);
  if (!stat.isDirectory()) throw new Error('Choose a folder, not a file.');
  const destination = await fsp.realpath(requested);
  if (checkoutKey(requested) !== checkoutKey(destination)) throw new Error('Choose the project folder itself, not a shortcut to it.');
  if (path.dirname(destination) === destination || isReserved(destination)) throw new Error('This folder is reserved. Choose the project’s own folder.');
  if (overlaps(source, destination)) throw new Error('Choose the project’s own folder, not the one around it.');
  if (moving) throw new Error(IN_PROGRESS);

  const move = { kind: 'locate', source, destination, sourceKey: normalizeWorkspacePathKey(source) };
  const db = getSessionsDb();
  moving = move;
  let started = false;
  try {
    const meta = await readConfigJson('config.json');
    const known = [...readRecentPathsFromMeta(meta), ...listWorkspaceRecords().map(record => record.main)];
    if (!known.some(folder => checkoutKey(folder) === checkoutKey(source))) throw new Error('Minnow doesn’t know a project at the old location.');
    if (isOpen(destination)) throw new Error('Close the window that has this folder open, then try again.');
    await assertSettingsCanMove(meta, move);
    await assertNoAutomations(source, destination);
    await assertNoBoards(source);
    const hasGit = Boolean(lstat(path.join(destination, '.git')));
    const repos = await discoverWorkspaceRepos(destination, { refresh: true });
    if (hasGit && !repos.some(repo => repo.isRoot)) throw new Error(UNREADABLE_REPOSITORY);
    // Every key is worked out now, so a restart can finish this without reading either folder.
    move.folders = await readMovedFolders(move);
    move.projects = await readMovedProjects(db, move);
    await assertFoldersCanRebind(move.folders);
    const warnings = [];
    if (!move.folders[0].from.memory && !hasGit) {
      warnings.push('Project memories were not carried over. They belong to a Git repository around this folder, and Minnow can’t tell where that was before.');
    }
    assertGone(source);
    assertChatsCanMove(db, move);
    writeSessionMeta(db, MOVE_KEY, move);
    started = true;
    const detached = await finishMove(db, move);
    if (detached) {
      warnings.push(detached === 1 ? 'One chat worked in its own copy of the project, which no longer exists. It now works in the project folder.'
        : `${detached} chats worked in their own copies of the project, which no longer exist. They now work in the project folder.`);
    }
    return { path: destination, warnings };
  } catch (error) {
    if (started) throw new Error('Minnow could not finish updating the project. Restart Minnow to finish it.', { cause: error });
    throw error;
  } finally {
    if (!started || !readSessionMeta(db, MOVE_KEY)) moving = null;
  }
}

/**
 * Make an added folder the main one; the old main folder becomes an added one.
 * Nothing on disk changes. See make-main.js for what follows and what stays.
 * @param {string} main
 * @param {string} folderId
 * @returns {Promise<{ path: string }>} the new main folder
 */
export async function makeMainFolder(main, folderId) {
  const refuse = (code, message, details) => { throw new WorkspaceFolderError(code, message, details); };
  const assertFree = () => { if (moving) refuse('moving', 'A project is being moved. Try again when the move finishes, or restart Minnow if it did not.'); };
  assertFree();
  if (isScratchWorkspacePath(main)) refuse('sandbox', 'The Sandbox always keeps its own main folder. Open a project to change its main folder.');
  const id = String(folderId ?? '').trim().toLowerCase();
  const [from, ...added] = getWorkspaceFolders(main);
  if (id === MAIN_FOLDER_ID) refuse('already-main', `${from.name} is already the main folder.`);
  const to = added.find(folder => folder.id.toLowerCase() === id);
  if (!to) refuse('unknown-folder', 'That folder is no longer in this workspace.', { folderId });
  const details = { folderId: to.id, path: to.path };
  if (!(await fsp.stat(to.path).then(stat => stat.isDirectory(), () => false))) {
    refuse('folder-missing', `${to.name} can't be found at ${to.path}. Locate it first, then make it the main folder.`, details);
  }
  assertFree();

  const swap = { kind: 'make-main', source: from.path, destination: to.path, sourceKey: normalizeWorkspacePathKey(from.path) };
  const db = getSessionsDb();
  moving = swap;
  let started = false;
  try {
    const toKey = normalizeWorkspacePathKey(to.path);
    const records = await readRecordsForChange();
    if (!records.get(swap.sourceKey)?.folders.some(folder => normalizeWorkspacePathKey(folder.path) === toKey)) {
      refuse('unknown-folder', 'That folder is no longer in this workspace.', { folderId });
    }
    const own = records.get(toKey);
    if (own?.name || own?.folders.length) {
      refuse('folder-has-workspace', `${to.name} is already the main folder of another workspace. Remove that workspace's added folders and its custom name first, then try again.`, details);
    }
    if (await hasJobsForWorkspace(root => checkoutKey(root) === checkoutKey(from.path))) {
      refuse('automation', `An automation runs in ${from.name}. Point it at another project or delete it first, then try again.`, details);
    }
    const project = await loadChatProjectRegistry(to.path, { validateRoot: async () => {} }).catch(() => null);
    if (!project) {
      refuse('not-a-project', `Chats can't run in ${to.name}. It is inside a Git repository but isn't its top folder, or Git can't read it. Add the repository's own folder and make that the main folder.`, details);
    }
    swap.projectId = project.projectId;
    await claimChatPages(from.path);
    // The checks, the marker and the chats change together or not at all.
    db.transaction(() => {
      assertChatsCanSwap(db, swap, from.name, to.name);
      writeSessionMeta(db, MOVE_KEY, swap);
      swapChats(db, swap);
    }).immediate();
    started = true;
    await finishSwap(db, swap);
    writeSessionMeta(db, MOVE_KEY, null);
    return { path: to.path };
  } catch (error) {
    if (!started) throw error;
    throw new WorkspaceFolderError('unfinished', `Minnow could not finish making ${to.name} the main folder. Restart Minnow to finish it.`, details);
  } finally {
    if (!started || !readSessionMeta(db, MOVE_KEY)) moving = null;
  }
}
