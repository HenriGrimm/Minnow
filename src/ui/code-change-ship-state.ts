/**
 * What the edited-files card and the sidebar say about a chat's changes, read
 * from Git on every sync: still uncommitted, committed (to trunk or a branch),
 * or shipped as a pull request. Nothing here is remembered as a "shipped" flag;
 * the one stored fact is the pull request `gh pr create` printed.
 */

import { normalizeWorkspacePath, relativeWorkspacePath } from '../lib/normalize-workspace-path';
import type { Chat, ToolResultMessage } from '../types';
import type { FileChangeSummary } from '../usage/code-change-ledger';

export interface ShipPullRequest {
  number: number;
  url: string;
  state: 'open' | 'draft' | 'merged' | 'closed' | 'unknown';
}

export type ShipState =
  | { kind: 'none' }
  | { kind: 'uncommitted'; pending: FileChangeSummary[]; pr?: ShipPullRequest }
  | { kind: 'committed'; branch: string; onTrunk: boolean }
  | { kind: 'pr'; pr: ShipPullRequest };

/** Pull requests as the forge lists them (`gh pr list`). */
export interface ShipPullRequestFact {
  number: number;
  url: string;
  state: string;
  draft: boolean;
  headRef: string;
}

/** One repository a chat's files can be in: the chat's checkout, or another repository of its workspace. */
export interface ShipRepository {
  absPath: string;
  /** Other workspace folders inside this same repository. */
  alsoAt?: readonly string[];
}

/** Another repository of the workspace, with what its last Git status said. */
export interface ShipRepositoryFact extends ShipRepository {
  /** As {@link ShipGitFacts.changedPaths}. */
  changedPaths: ReadonlySet<string> | null;
  branch: string | null;
}

export interface ShipGitFacts {
  /** Changed files in the checkout as normalized absolute paths; null when unknown or stale. */
  changedPaths: ReadonlySet<string> | null;
  /** Checked-out branch. */
  branch: string | null;
  trunk: string | null;
  /** Commits on the checked-out branch that trunk (or its upstream) does not have. */
  branchAhead: number;
  pullRequests: readonly ShipPullRequestFact[];
  /** Other workspace folders inside the checkout's repository. */
  alsoAt?: readonly string[];
  /** The workspace's other repositories. */
  others?: readonly ShipRepositoryFact[];
}

/** Normalized absolute path for comparisons; drive letters and Windows paths ignore case. */
export function comparablePath(path: string): string {
  const normalized = normalizeWorkspacePath(path);
  return /^[A-Za-z]:\//.test(normalized) ? normalized.toLowerCase() : normalized;
}

function isAbsolutePath(path: string): boolean {
  return /^(?:[A-Za-z]:[\\/]|[\\/])/.test(path);
}

/** A ledger row's file as an absolute path, as recorded: rows are relative to the checkout they were recorded in. */
function recordedPath(row: FileChangeSummary, fallbackRoot: string): string {
  if (isAbsolutePath(row.path)) return row.path;
  const root = (row.workspacePath || fallbackRoot).replace(/[\\/]+$/, '');
  return root ? `${root}/${row.path}` : row.path;
}

/** {@link recordedPath} in the form Git status paths are compared in. */
export function absoluteChangePath(row: FileChangeSummary, fallbackRoot: string): string {
  return comparablePath(recordedPath(row, fallbackRoot));
}

/** Recorded in this checkout. A row from another worktree, or an added folder, was not. */
function recordedIn(row: FileChangeSummary, cwd: string): boolean {
  return !isAbsolutePath(row.path) && comparablePath(row.workspacePath || cwd) === comparablePath(cwd);
}

export interface RowLocation<T extends ShipRepository> {
  repo: T;
  /** The folder of `repo` that `path` is relative to. */
  base: string;
  path: string;
}

/**
 * The repository a row's file is in, or null when it is in none of them. The
 * chat's own checkout comes first in `repositories`; the same relative path can
 * exist in several, so a row never falls back to one it was not recorded in.
 */
export function locateRow<T extends ShipRepository>(row: FileChangeSummary, repositories: readonly [T, ...T[]]): RowLocation<T> | null {
  const [checkout] = repositories;
  const file = recordedPath(row, checkout.absPath);
  const here = recordedIn(row, checkout.absPath);
  let found: RowLocation<T> | null = here ? { repo: checkout, base: checkout.absPath, path: row.path } : null;
  let depth = here ? normalizeWorkspacePath(checkout.absPath).length : -1;
  for (const repo of repositories) {
    for (const base of [...(repo === checkout ? [] : [repo.absPath]), ...(repo.alsoAt ?? [])]) {
      const path = relativeWorkspacePath(base, file);
      const length = normalizeWorkspacePath(base).length;
      if (path === null || path === '.' || length <= depth) continue;
      found = { repo, base, path };
      depth = length;
    }
  }
  return found;
}

type ChangedFacts = Pick<ShipGitFacts, 'changedPaths' | 'alsoAt' | 'others'>;

function locateRows(rows: readonly FileChangeSummary[], cwd: string, facts: ChangedFacts | null | undefined) {
  const checkout: Pick<ShipRepositoryFact, 'absPath' | 'alsoAt' | 'changedPaths'> & { branch?: string | null } = {
    absPath: cwd, changedPaths: facts?.changedPaths ?? null, ...(facts?.alsoAt ? { alsoAt: facts.alsoAt } : {}),
  };
  return rows.map((row) => ({ row, repo: locateRow(row, [checkout, ...(facts?.others ?? [])])?.repo, checkout }));
}

/**
 * Rows whose files Git still shows as changed, each judged by its own
 * repository. A repository without fresh facts counts every recorded file unless
 * the chat committed it with the card; once any repository is known, files that
 * are in none of them (another worktree, a folder without Git) are left out.
 */
export function pendingChangeRows(chat: Chat, rows: readonly FileChangeSummary[], cwd: string, facts: ChangedFacts | null | undefined): FileChangeSummary[] {
  const located = locateRows(rows, cwd, facts);
  if (!located.some(({ repo }) => repo?.changedPaths)) return chat.codeChangeShipHandled ? [] : [...rows];
  return located.filter(({ row, repo }) => (repo?.changedPaths
    ? repo.changedPaths.has(absoluteChangePath(row, cwd))
    : Boolean(repo) && !chat.codeChangeShipHandled)).map(({ row }) => row);
}

/** The branch the rows' repositories are on, or '' when they are on different ones. */
function rowsBranch(rows: readonly FileChangeSummary[], cwd: string, facts: ShipGitFacts | null, own: string): string {
  const branches = new Set(locateRows(rows, cwd, facts).flatMap(({ repo, checkout }) => (!repo ? [] : [repo === checkout ? own : repo.branch ?? ''])));
  return branches.size > 1 ? '' : [...branches][0] ?? own;
}

/** Git status paths are relative to the repository root. */
export function absoluteStatusPaths(root: string, paths: readonly string[]): Set<string> {
  const base = root.replace(/[\\/]+$/, '');
  return new Set(paths.map((path) => comparablePath(`${base}/${path}`)));
}

const PR_URL_RE = /https?:\/\/[^\s/"']+\/[^\s/"']+\/[^\s/"']+\/pull\/(\d+)/;
const GH_PR_CREATE_RE = /\bgh(?:\.exe)?\s+pr\s+create\b/;

function looksFailed(content: string): boolean {
  const head = content.trimStart().toLowerCase();
  if (head.startsWith('error') || head.startsWith('failed')) return true;
  // The process runner's `<command> (exit N)` header, or a background run's JSON.
  const exit = /\(exit (-?\d+)\)|"exitCode"\s*:\s*(-?\d+)/.exec(content);
  return Boolean(exit && Number(exit[1] ?? exit[2]) !== 0);
}

/**
 * The pull request this chat opened, read from the output of a successful
 * `gh pr create`. Output of `gh pr view` or a URL the model merely wrote
 * never counts: those do not mean this chat created anything.
 */
export function findCreatedPullRequest(history: readonly Chat['history'][number][]): { url: string; number: number } | undefined {
  const commands = new Map<string, string>();
  for (const msg of history) {
    if (msg.role === 'assistant' && 'tool_calls' in msg && Array.isArray(msg.tool_calls)) {
      for (const call of msg.tool_calls) {
        const name = call.function?.name;
        if (name !== 'execute_command' && name !== 'start_background_command') continue;
        try {
          const args = JSON.parse(call.function.arguments || '{}') as { command?: unknown };
          if (typeof args.command === 'string') commands.set(call.id, args.command);
        } catch { /* Malformed arguments never ran a command. */ }
      }
    }
  }
  let found: { url: string; number: number } | undefined;
  for (const msg of history) {
    if (msg.role !== 'tool') continue;
    const tool = msg as ToolResultMessage;
    const command = commands.get(tool.tool_call_id);
    if (!command || !GH_PR_CREATE_RE.test(command)) continue;
    const content = typeof tool.content === 'string' ? tool.content : '';
    if (looksFailed(content)) continue;
    // Read the URL from what gh printed, not from the echoed command line.
    const stdout = content.indexOf('\n\nstdout:\n');
    const match = PR_URL_RE.exec(stdout >= 0 ? content.slice(stdout) : content);
    if (match) found = { url: match[0], number: Number(match[1]) };
  }
  return found;
}

function prState(fact: ShipPullRequestFact | undefined): ShipPullRequest['state'] {
  if (!fact) return 'unknown';
  const state = fact.state.toLowerCase();
  if (state === 'merged') return 'merged';
  if (state === 'closed') return 'closed';
  return fact.draft ? 'draft' : 'open';
}

export interface ShipStateInput {
  chat: Chat;
  /** The chat's changed files (temporary files already left out). */
  rows: readonly FileChangeSummary[];
  /** Checkout the chat works in. */
  cwd: string;
  facts: ShipGitFacts | null;
}

/** Derive the card's state; see the module comment. */
export function deriveShipState({ chat, rows, cwd, facts }: ShipStateInput): ShipState {
  if (!rows.length) return { kind: 'none' };
  const branch = facts?.branch ?? (chat.gitBranch?.trim() || null);
  const onTrunk = !branch || branch === facts?.trunk;

  const stored = chat.codeChangePullRequest;
  let pr: ShipPullRequest | undefined;
  if (stored) {
    const fact = facts?.pullRequests.find((item) => item.number === stored.number);
    pr = { number: stored.number, url: fact?.url || stored.url, state: prState(fact) };
  } else if (!onTrunk) {
    const fact = facts?.pullRequests.filter((item) => item.headRef === branch).sort((a, b) => b.number - a.number)[0];
    if (fact) pr = { number: fact.number, url: fact.url, state: prState(fact) };
  }

  const pending = pendingChangeRows(chat, rows, cwd, facts);
  if (pending.length) return { kind: 'uncommitted', pending, ...(pr ? { pr } : {}) };
  if (pr) return { kind: 'pr', pr };

  const committedHere = Boolean(chat.codeChangeShipHandled) || (chat.historyLoaded !== false
    && chat.history.some((msg) => msg.role === 'tool' && (msg as ToolResultMessage).codeChange?.source === 'git-commit'));
  if (committedHere || (!onTrunk && (facts?.branchAhead ?? 0) > 0)) {
    return { kind: 'committed', branch: rowsBranch(rows, cwd, facts, branch ?? facts?.trunk ?? ''), onTrunk };
  }
  return { kind: 'none' };
}

export function describePullRequestState(state: ShipPullRequest['state']): string {
  return state === 'unknown' ? '' : state === 'draft' ? 'Draft' : state[0]!.toUpperCase() + state.slice(1);
}
