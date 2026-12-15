/** Client wrappers for the chat worktree operations. */

import { isLocalServerAvailable } from '../tools/config.ts';
import { reportBackgroundError } from '../boot/report-background-error.ts';
import { parseWorktreeListPorcelain } from '../lib/worktree-list-parse.ts';
import { noteRegisteredWorktreePaths } from '../lib/worktree-allowlist-client.ts';

/** One git worktree entry parsed from `git worktree list --porcelain`. */
export interface WorktreeListEntry {
  path: string;
  head: string;
  branch?: string;
  detached: boolean;
  bare?: boolean;
}

export interface WorktreeOpResult {
  ok: boolean;
  path?: string;
  branch?: string;
  /** Parsed worktrees when `op` is `list`. */
  worktrees?: WorktreeListEntry[];
  /** `list`: registered worktrees whose folder no longer exists. */
  missing?: string[];
  created?: boolean;
  removed?: boolean;
  retainedWorktrees?: Array<{ path: string; reason: string }>;
  output?: string;
  error?: string;
  multiRepo?: boolean;
  baseBranches?: Record<string, string>;
}

// ── Transport ────────────────────────────────────────────────────────────────

async function postWorktree<T extends { ok: boolean; error?: string } = WorktreeOpResult>(
  op: string,
  args: Record<string, unknown>,
): Promise<T> {
  if (!isLocalServerAvailable()) {
    return { ok: false, error: 'server_off' } as T;
  }
  try {
    const res = await fetch('/api/worktree', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ op, ...args }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => null) as { error?: string } | null;
      return { ok: false, error: body?.error || `HTTP ${res.status}` } as T;
    }
    return (await res.json()) as T;
  } catch (err) {
    reportBackgroundError('worktree-op', err);
    return { ok: false, error: err instanceof Error ? err.message : String(err) } as T;
  }
}

/** List all git worktrees for the active repo (`git worktree list --porcelain`). */
export async function listWorktrees(cwd?: string): Promise<WorktreeOpResult> {
  const result = await postWorktree('list', cwd ? { cwd } : {});
  if (result.ok) {
    const paths =
      result.worktrees?.map((wt) => wt.path) ??
      (result.output ? parseWorktreeListPorcelain(result.output).map((wt) => wt.path) : []);
    if (paths.length) noteRegisteredWorktreePaths(paths);
  }
  return result;
}

export function enableChatWorktree(input: { chatId: string; cwd: string; title: string }): Promise<WorktreeOpResult> {
  return postWorktree('enable_chat', input);
}

/** Create a managed per-chat worktree (MIN-276). */
export function createChatWorktree(input: {
  chatId: string;
  cwd?: string;
  branch: string;
  baseRef?: string;
  checkoutExisting?: boolean;
}): Promise<WorktreeOpResult> {
  return postWorktree('create_chat', input);
}

/** Remove a managed per-chat worktree slot. */
export function removeChatWorktree(input: { chatId: string }): Promise<WorktreeOpResult> {
  return postWorktree('remove_chat', input);
}

// ── A chat's own copies of the workspace's folders ───────────────────────────
// `cwd` is always the workspace's main folder, `checkout` the chat's worktree.

interface OpResult { ok: boolean; error?: string }

/** A folder a new worktree chat can copy, and whether it will. */
export interface OwnCopyFolder {
  id: string;
  name: string;
  branch: string;
  canCopy: boolean;
  copy: boolean;
  /** Why it stays shared, as a short label. */
  reason?: string;
}

export interface ChatCheckoutRepo {
  id: string;
  /** Null for the main folder's repositories. */
  folderId: string | null;
  name: string;
  path: string;
  /** The branch its work goes back to. */
  target: string;
  state: 'ready' | 'missing' | 'damaged';
  branch: string;
  changes: number;
  ahead: number;
  merged: boolean;
}

export interface ChatFolder {
  id: string;
  name: string;
  path: string;
  shared: boolean;
  canCopy: boolean;
  reason?: string;
}

export interface ChatFoldersStatus extends OpResult {
  repos?: ChatCheckoutRepo[];
  folders?: ChatFolder[];
  damaged?: boolean;
  /** The copies are gone and only the note that they existed is left. */
  canReset?: boolean;
}

export interface MergeCopiesResult extends OpResult {
  repos?: Array<{ repo: string; name: string; target: string; ok: boolean; unchanged?: boolean; conflict?: boolean; error?: string }>;
}

export interface RemoveCopiesResult extends OpResult {
  removed?: boolean;
  code?: 'dirty' | 'damaged';
  /** Branches that still hold commits their target does not have. */
  kept?: Array<{ name: string; branch: string; commits: number }>;
  /** Directories left in place because they hold files Minnow did not make. */
  leftover?: string[];
}

/** The folders a new worktree chat copies, and the choice it starts with. Empty in a one-folder workspace. */
export function readOwnCopies(input: { cwd: string; chatId: string }): Promise<OpResult & { main?: { branch: string; git?: boolean }; folders?: OwnCopyFolder[] }> {
  return postWorktree('own_copies', input);
}

/** Remember which folders stay shared, for this chat and as the workspace's next default. */
export function saveOwnCopies(input: { cwd: string; chatId: string; shared: string[] }): Promise<OpResult> {
  return postWorktree('set_own_copies', input);
}

export function readChatFolders(input: { cwd: string; checkout: string }): Promise<ChatFoldersStatus> {
  return postWorktree('folder_copies', input);
}

/** "Give this chat its own copy" of one folder it shares. */
export function copyChatFolder(input: { cwd: string; checkout: string; folderId: string }): Promise<OpResult & { path?: string; warning?: string }> {
  return postWorktree('copy_folder', input);
}

/** Merge each repository into the branch it came from. Every worktree is kept. */
export function mergeChatCheckouts(input: { cwd: string; checkout: string; repos?: string[] }): Promise<MergeCopiesResult> {
  return postWorktree('merge_copies', input);
}

/** Remove the given folders' copies, or every checkout. Uncommitted work stops it unless `discard`. */
export function removeChatCheckouts(input: { cwd: string; checkout: string; folders?: string[]; discard?: boolean }): Promise<RemoveCopiesResult> {
  return postWorktree('remove_copies', input);
}
