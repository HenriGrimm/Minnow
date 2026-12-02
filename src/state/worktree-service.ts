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

async function postWorktree(
  op: string,
  args: Record<string, unknown>,
): Promise<WorktreeOpResult> {
  if (!isLocalServerAvailable()) {
    return { ok: false, error: 'server_off' };
  }
  try {
    const res = await fetch('/api/worktree', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ op, ...args }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => null) as { error?: string } | null;
      return { ok: false, error: body?.error || `HTTP ${res.status}` };
    }
    return (await res.json()) as WorktreeOpResult;
  } catch (err) {
    reportBackgroundError('worktree-op', err);
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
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
