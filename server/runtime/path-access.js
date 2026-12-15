/**
 * Workspace path resolution and per-request filesystem access scope (AsyncLocalStorage).
 * Shared by /api/tools, /api/preview, and future Electron HTTP host.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getMinnowHome } from '../config/home.js';
import { getFilesystemAccessFromConfig } from '../config/tool-security.js';
import { getDefaultWorkspaceRoot } from '../workspace/root.js';
import { expandFolderAlias, folderForPath, getAddedFolders, isInsideFolder, MAIN_FOLDER_ID } from '../workspace/folders.js';
import { workspaceLabel } from '../workspace/root.js';
import { normalizePathForComparison } from '../workspace/safe-path.js';
import { isFloorFilePath } from '../../src/lib/permissions.mjs';

/**
 * Per-request tool context:
 * - allowOutsideWorkspace: full filesystem access when true
 * - workspaceRootOverride: explicit per-call root (a worktree, sandbox, or board
 *   cwd). Highest precedence — set by callers that know exactly where the work runs.
 * - viewWorkspaceRoot: the workspace the requesting view (window/tab) is bound to,
 *   set by the workspace scope middleware from `X-Minnow-Workspace` / `?workspace=`.
 * - workspaceFolders: the added folders this call may use, when they differ from the
 *   workspace record — a worktree chat has its own copies of some of them. Absent
 *   means "look them up for the effective root"; see server/workspace/folders.js.
 * - abortSignal: the turn's stop signal, when the caller has one. Carried here rather
 *   than on every handler's arguments so a tool that spawns a child process can kill
 *   it on stop without changing the shape of the ~100 handlers that never need to.
 *
 * Precedence is override > view > persisted global. The global fallback is what
 * keeps the LAN companion, the headless CLI, and any older client working unchanged.
 */
export const pathAccessStore = new AsyncLocalStorage();

const ALLOW_ALL_PATHS = process.env.TOOLS_ALLOW_ALL_PATHS === '1';

/** Active workspace root for the current tool request (override, view, or global). */
export function getEffectiveWorkspaceRoot() {
  const store = pathAccessStore.getStore();
  if (store?.workspaceRootOverride) {
    return store.workspaceRootOverride;
  }
  if (store?.viewWorkspaceRoot) {
    return store.viewWorkspaceRoot;
  }
  return getDefaultWorkspaceRoot();
}

/**
 * Folders added beside the effective root. The root itself is not listed.
 * @returns {import('../workspace/folders.js').WorkspaceFolder[]}
 */
export function getEffectiveAddedFolders() {
  return pathAccessStore.getStore()?.workspaceFolders ?? getAddedFolders(getEffectiveWorkspaceRoot());
}

/**
 * Every folder the current call covers, the effective root first. Use this for
 * work that spans the workspace; `getEffectiveWorkspaceRoot()` stays right for
 * anything that belongs to the main folder.
 * @returns {import('../workspace/folders.js').WorkspaceFolder[]}
 */
export function getEffectiveWorkspaceFolders() {
  const root = getEffectiveWorkspaceRoot();
  return [{ id: MAIN_FOLDER_ID, name: workspaceLabel(root), path: root, isMain: true }, ...getEffectiveAddedFolders()];
}

/**
 * A path as tool output names it: relative to the main folder, absolute in an
 * added one, so an agent can always pass it straight back.
 * @param {string} absPath
 */
export function toWorkspacePath(absPath) {
  const root = getEffectiveWorkspaceRoot();
  const owner = workspaceFolderOf(absPath);
  if (owner && !owner.isMain) return absPath.replace(/\\/g, '/');
  return path.relative(root, absPath).replace(/\\/g, '/') || '.';
}

/**
 * The folder holding `absPath`, or null outside the workspace.
 * @param {string} absPath
 */
export function workspaceFolderOf(absPath) {
  const added = getEffectiveAddedFolders();
  if (!added.length) {
    const [main] = getEffectiveWorkspaceFolders();
    return isInsideFolder(absPath, main.path) ? main : null;
  }
  return folderForPath(absPath, getEffectiveWorkspaceFolders());
}

/** True when this call may write outside the workspace (Full access, or a person approved it). */
export function isOutsideAccessAllowed() {
  const store = pathAccessStore.getStore();
  return store?.enforceWorkspace === true ? false : ALLOW_ALL_PATHS || store?.allowOutsideWorkspace === true;
}

/**
 * Workspace the requesting view is bound to, ignoring any explicit per-call
 * override. Use this when a request-scoped decision must follow the window the
 * request came from rather than a worktree/sandbox the current tool call targets.
 */
export function getRequestWorkspaceRoot() {
  const store = pathAccessStore.getStore();
  if (store?.viewWorkspaceRoot) {
    return store.viewWorkspaceRoot;
  }
  return getDefaultWorkspaceRoot();
}

/** True when the current request carried an explicit view workspace. */
export function hasRequestWorkspaceRoot() {
  return Boolean(pathAccessStore.getStore()?.viewWorkspaceRoot);
}

/**
 * Run `fn` with the requesting view's workspace bound, preserving anything the
 * surrounding store already carries.
 * @template T
 * @param {string} viewWorkspaceRoot
 * @param {() => T} fn
 * @returns {T}
 */
export function runWithViewWorkspace(viewWorkspaceRoot, fn) {
  const parent = pathAccessStore.getStore();
  return pathAccessStore.run({ ...(parent ?? {}), viewWorkspaceRoot }, fn);
}

const realpath = process.platform === 'win32' && typeof fs.realpathSync.native === 'function'
  ? (/** @type {string} */ p) => fs.realpathSync.native(p)
  : (/** @type {string} */ p) => fs.realpathSync(p);

const MAX_LINK_HOPS = 16;

/**
 * Where a path really is on disk: one realpath of the path, or for a path
 * that does not exist yet, of its nearest existing ancestor with the missing
 * names appended. Every symlink and junction on the way is followed, so a link
 * inside the workspace that points outside it is judged by its target. A
 * dangling link is judged by where it points, since a write would follow it.
 * @param {string} absPath
 * @returns {string}
 */
export function realTargetPath(absPath) {
  /** @type {string[]} */
  const missing = [];
  let current = absPath;
  let hops = 0;
  for (;;) {
    try {
      const real = realpath(current);
      return missing.length ? path.join(real, ...missing.reverse()) : real;
    } catch (err) {
      const code = err && typeof err === 'object' && 'code' in err ? err.code : null;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw err;
      if (code === 'ENOENT' && fs.lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) {
        if (++hops > MAX_LINK_HOPS) throw new Error('Too many symlinks for a workspace boundary check');
        current = path.resolve(path.dirname(current), fs.readlinkSync(current));
        continue;
      }
      const parent = path.dirname(current);
      if (parent === current) throw err;
      missing.push(path.basename(current));
      current = parent;
    }
  }
}

/** Real paths of workspace roots, which rarely move: cached briefly so a call costs one realpath. */
const ROOT_CACHE_MS = 5_000;
/** @type {Map<string, { real: string, at: number }>} */
const realRoots = new Map();

/** @param {string} root */
function realRootPath(root) {
  const now = Date.now();
  const cached = realRoots.get(root);
  if (cached && now - cached.at < ROOT_CACHE_MS) return cached.real;
  let real;
  try { real = normalizePathForComparison(realTargetPath(root)); } catch { real = normalizePathForComparison(path.resolve(root)); }
  if (realRoots.size > 64) realRoots.clear();
  realRoots.set(root, { real, at: now });
  return real;
}

/** @param {string} realTarget normalized @param {string} root */
function isUnderRealRoot(realTarget, root) {
  const real = realRootPath(root);
  const a = process.platform === 'win32' ? realTarget.toLowerCase() : realTarget;
  const b = process.platform === 'win32' ? real.toLowerCase() : real;
  return a === b || a.startsWith(b.endsWith('/') ? b : `${b}/`);
}

/**
 * Minnow's key and secret stores, wherever a link makes them appear.
 * @param {string} userPath
 * @param {...(string | null)} candidates
 */
function assertNotFloor(userPath, ...candidates) {
  const homes = { homeDir: os.homedir(), minnowHome: getMinnowHome() };
  let realHome = '';
  try { realHome = realRootPath(homes.minnowHome); } catch { /* no home yet */ }
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (isFloorFilePath(candidate, homes) || (realHome && isFloorFilePath(candidate, { minnowHome: realHome }))) {
      throw new Error(`Path "${userPath}" leads to Minnow's encryption key or secret stores, which agents cannot read or write.`);
    }
  }
}

/** Tests only. */
export function resetPathAccessCachesForTests() {
  realRoots.clear();
}

/**
 * Resolve a user-supplied path under the workspace root unless full access is allowed
 * (TOOLS_ALLOW_ALL_PATHS=1, global Full access, or a per-call admission).
 * Containment follows symlinks (one realpath per call); Minnow's secret
 * stores are refused at every access level, through links too.
 * Returns the absolute path as named (links inside the workspace keep their
 * names), or throws with a message suitable for tool results.
 * @param {string} userPath
 * @param {{ write?: boolean }} [options]
 */
export function resolveSafePath(userPath, options = {}) {
  if (!userPath || typeof userPath !== 'string') {
    throw new Error('Path is required');
  }

  const workspaceRoot = getEffectiveWorkspaceRoot();
  const added = getEffectiveAddedFolders();
  // A bare relative path is always in the main folder. Another folder takes an
  // absolute path or its `@id/…` alias, so a same-named file is never guessed at.
  const resolved = path.isAbsolute(userPath)
    ? path.resolve(userPath)
    // Listing the folders names the main one, which costs realpaths: only for an alias.
    : (added.length && userPath.startsWith('@') ? expandFolderAlias(userPath, getEffectiveWorkspaceFolders()) : null)
      ?? path.resolve(workspaceRoot, userPath);

  const store = pathAccessStore.getStore();
  const outsideAllowed = isOutsideAccessAllowed();
  /** @type {string | null} */
  let real = null;
  try {
    real = realTargetPath(resolved);
  } catch (err) {
    // Full access never needed the disk to answer; the workspace check does.
    if (!outsideAllowed) throw err;
  }
  assertNotFloor(userPath, resolved, real);
  if (outsideAllowed || real === null) {
    return resolved;
  }

  const realNorm = normalizePathForComparison(real);
  if (isUnderRealRoot(realNorm, workspaceRoot) || added.some((folder) => isUnderRealRoot(realNorm, folder.path))) {
    return resolved;
  }

  if (/(?:^|[/\\])SKILL\.md$/i.test(userPath)) {
    throw new Error('Skill file resolves outside the workspace directory. Use load_skill if offered to list installed skills and read their references. For browser work, use the available browser tools.');
  }
  if (store?.enforceWorkspace) {
    throw new Error(`Path "${userPath}" resolves outside the workspace directory.`);
  }
  throw new Error(
    `Path "${userPath}" resolves outside the workspace directory. Enable full disk access in Settings → General → Filesystem access (dangerous) or set TOOLS_ALLOW_ALL_PATHS=1 for automation.`,
  );
}

/**
 * Run async work with filesystem access scope from persisted tool security config.
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
export async function runWithPathAccess(fn) {
  const fsAccess = await getFilesystemAccessFromConfig();
  const parent = pathAccessStore.getStore();
  return pathAccessStore.run(
    {
      ...(parent?.viewWorkspaceRoot ? { viewWorkspaceRoot: parent.viewWorkspaceRoot } : {}),
      allowOutsideWorkspace: fsAccess === 'full',
    },
    fn,
  );
}

/**
 * Stop signal for the current tool call, when its caller supplied one.
 * @returns {AbortSignal | undefined}
 */
export function getToolAbortSignal() {
  const signal = pathAccessStore.getStore()?.abortSignal;
  return signal instanceof AbortSignal ? signal : undefined;
}

/**
 * Run tool handlers with optional workspace root override (validated by caller).
 * @template T
 * @param {() => Promise<T>} fn
 * @param {{ allowOutsideWorkspace?: boolean, workspaceRoot?: string, workspaceFolders?: import('../workspace/folders.js').WorkspaceFolder[], abortSignal?: AbortSignal, enforceWorkspace?: boolean, shellSandboxMode?: 'off'|'prefer'|'require' }} [options]
 * @returns {Promise<T>}
 */
export async function runWithToolContext(fn, options = {}) {
  const fsAccess = await getFilesystemAccessFromConfig();
  const allowOutsideWorkspace =
    options.allowOutsideWorkspace ?? fsAccess === 'full';
  const parent = pathAccessStore.getStore();
  const abortSignal = options.abortSignal ?? parent?.abortSignal;
  const store = {
    ...(parent?.viewWorkspaceRoot ? { viewWorkspaceRoot: parent.viewWorkspaceRoot } : {}),
    allowOutsideWorkspace,
    ...(options.workspaceRoot ? { workspaceRootOverride: options.workspaceRoot } : {}),
    // Never inherited: a nested call on another root must not keep the outer one's folders.
    ...(options.workspaceFolders ? { workspaceFolders: options.workspaceFolders } : {}),
    ...(abortSignal ? { abortSignal } : {}),
    ...((options.enforceWorkspace || parent?.enforceWorkspace) ? { enforceWorkspace: true } : {}),
    ...((options.shellSandboxMode ?? parent?.shellSandboxMode) ? { shellSandboxMode: options.shellSandboxMode ?? parent?.shellSandboxMode } : {}),
  };
  return pathAccessStore.run(store, fn);
}
