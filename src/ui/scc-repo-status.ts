/**
 * Branch, change and sync counts for the repositories of a workspace.
 *
 * One small cache feeds the repo switcher, the "All repositories" page, the
 * sidebar and the checkout picker, so a repository is read once for all of them.
 * Callers say how old an answer may be: only what is on screen asks for a fresh
 * one on every tick.
 */

import { gitStatus, type GitOpResult } from '../state/git-api';
import { loadWorkspaceFromServer } from '../state/workspace';
import { hasSeveralFolders } from '../state/workspace-folders';
import { absoluteStatusPaths } from './code-change-ship-state';

export interface RepoStatus {
  ok: boolean;
  error?: string;
  /** Checked-out branch, '' when detached or unknown. */
  branch: string;
  /** The branch has no commits yet. */
  unborn?: boolean;
  ahead: number;
  behind: number;
  /** Distinct paths with staged, unstaged or untracked changes. */
  changed: number;
  /** Distinct paths with staged changes. */
  staged: number;
  /** The changed paths, absolute and comparable (`comparablePath`); null when status gave no root. */
  changedPaths: ReadonlySet<string> | null;
  at: number;
  /** When the read began. The counts describe the files as they were then. */
  startedAt: number;
}

type RepoAt = { absPath: string };

/** Parallel `git status` reads, so a workspace of many repositories stays responsive. */
const READS_AT_ONCE = 4;
/** Repositories nobody is looking at. */
export const BACKGROUND_REPO_STATUS_MS = 30_000;

const statuses = new Map<string, RepoStatus>();
const reads = new Map<string, Promise<GitOpResult>>();
const listeners = new Set<() => void>();
let version = 0;

const keyOf = (path: string) => path.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

/** Called when any repository's branch or counts changed. */
export function subscribeRepoStatuses(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getRepoStatus(repo: RepoAt): RepoStatus | undefined {
  return statuses.get(keyOf(repo.absPath));
}

function toStatus(result: GitOpResult, startedAt: number): RepoStatus {
  const staged = new Set((result.staged ?? []).map((file) => file.path));
  const changed = new Set([...staged, ...[...result.unstaged ?? [], ...result.untracked ?? []].map((file) => file.path)]);
  return {
    ok: result.ok, error: result.error, at: Date.now(),
    branch: result.branch === 'HEAD' ? '' : result.branch ?? '',
    ...(result.unborn ? { unborn: true } : {}),
    ahead: result.ahead ?? 0, behind: result.behind ?? 0, changed: changed.size, staged: staged.size,
    changedPaths: result.ok && result.root?.trim() ? absoluteStatusPaths(result.root.trim(), [...changed]) : null,
    startedAt,
  };
}

/** What listeners show. Which files changed, and when it was read, are not part of it. */
const countsKey = ({ at, startedAt, changedPaths, ...counts }: RepoStatus): string => JSON.stringify(counts);

/** Keep a status that another view has just read. */
export function recordRepoStatus(repo: RepoAt, result: GitOpResult, startedAt = Date.now()): void {
  const key = keyOf(repo.absPath);
  const next = toStatus(result, startedAt);
  const previous = statuses.get(key);
  // A slow read that began before the one already kept has nothing newer to say.
  if (previous && previous.startedAt > startedAt) return;
  // A failed read keeps the branch, so a row still says what it was about.
  if (!next.ok && previous) next.branch = previous.branch;
  statuses.set(key, next);
  // Likely an unplugged drive or a deleted folder: ask which folders are still there.
  if (previous?.ok && !next.ok && hasSeveralFolders()) void loadWorkspaceFromServer();
  if (previous && countsKey(previous) === countsKey(next)) return;
  for (const listener of [...listeners]) listener();
}

/** Read one repository and record its counts. */
export async function readRepoStatus(repo: RepoAt, options?: { lineStats?: boolean }): Promise<GitOpResult> {
  const started = version;
  const startedAt = Date.now();
  const result = await (options?.lineStats ? gitStatus(repo.absPath, undefined, options) : gitStatus(repo.absPath));
  if (started === version) recordRepoStatus(repo, result, startedAt);
  return result;
}

/** Bring repositories up to date, leaving alone any read within `maxAgeMs`. */
export async function refreshRepoStatuses(repos: readonly RepoAt[], maxAgeMs = 0): Promise<void> {
  const due = repos.filter((repo) => {
    const known = getRepoStatus(repo);
    return !known || maxAgeMs <= 0 || Date.now() - known.at >= maxAgeMs;
  });
  await eachLimited(due, async (repo) => {
    const key = keyOf(repo.absPath);
    let read = reads.get(key);
    if (!read) {
      read = readRepoStatus(repo).finally(() => { if (reads.get(key) === read) reads.delete(key); });
      reads.set(key, read);
    }
    await read;
  });
}

/** Run `work` over `items`, a few at a time. One failure does not stop the rest. */
export async function eachLimited<T>(items: readonly T[], work: (item: T) => Promise<unknown>, limit = READS_AT_ONCE): Promise<void> {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await work(item).catch(() => undefined);
  }));
}

/** Forget everything, e.g. when the workspace or its folders change. */
export function clearRepoStatuses(): void {
  version += 1;
  statuses.clear();
  reads.clear();
}

export function changeCountLabel(count: number): string {
  return count ? `${count} ${count === 1 ? 'change' : 'changes'}` : 'No changes';
}

/** `feat/rates · 3 changes` (`main · No commits yet · 3 changes` in a new repository), or why there is nothing to say. */
export function describeRepoStatus(status: RepoStatus | undefined): string {
  if (!status) return '';
  if (!status.ok) return 'Could not be read';
  const branch = status.branch || 'detached HEAD';
  return `${status.unborn ? `${branch} · No commits yet` : branch} · ${changeCountLabel(status.changed)}`;
}
