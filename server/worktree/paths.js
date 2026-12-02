/**
 * Worktree storage paths under MINNOW_HOME (~/.minnow/worktrees).
 * Kept outside the project so Git does not scan managed checkouts as nested repos.
 */

import crypto from 'node:crypto';
import path from 'node:path';
import { getMinnowHome } from '../config/home.js';
import { normalizeWorkspacePathKey } from '../workspace/root.js';
import { isResolvedPathUnderRoot } from '../workspace/safe-path.js';
import { sanitizePathSegment } from '../../src/lib/sanitize-path-segment.mjs';
import { getEffectiveWorkspaceRoot } from '../runtime/path-access.js';

const WORKTREES_DIR_NAME = 'worktrees';

/** Sanitize an id into a safe single path segment (shared with the client helpers). */
const seg = sanitizePathSegment;

/** Absolute root for Minnow-managed worktrees. */
export function getWorktreesRoot() {
  return path.join(getMinnowHome(), WORKTREES_DIR_NAME);
}

/** Stable per-repo key (basename + short hash of the resolved path). */
export function repoKeyForWorkspace(workspaceRoot = getEffectiveWorkspaceRoot()) {
  const resolved = path.resolve(workspaceRoot);
  const base = seg(path.basename(resolved)) || 'repo';
  const hash = crypto
    .createHash('sha1')
    .update(normalizeWorkspacePathKey(resolved))
    .digest('hex')
    .slice(0, 8);
  return `${base}-${hash}`;
}

/** Per-repo worktrees directory. */
export function getRepoWorktreesDir(workspaceRoot = getEffectiveWorkspaceRoot()) {
  return path.join(getWorktreesRoot(), repoKeyForWorkspace(workspaceRoot));
}

/** Per-repo chat worktrees directory (MIN-276 regular-chat isolation). */
export function getChatWorktreesDir(workspaceRoot = getEffectiveWorkspaceRoot()) {
  return path.join(getRepoWorktreesDir(workspaceRoot), 'chat');
}

/** Absolute path for one chat's managed worktree slot. */
export function getChatWorktreePath(chatId, workspaceRoot = getEffectiveWorkspaceRoot()) {
  return path.join(getChatWorktreesDir(workspaceRoot), seg(chatId));
}

/** True when an absolute path lives under the worktrees root (allowlist guard). */
export function isPathUnderWorktreesRoot(absPath) {
  if (!absPath || typeof absPath !== 'string') return false;
  return isResolvedPathUnderRoot(path.resolve(absPath), getWorktreesRoot());
}
