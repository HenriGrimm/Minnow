/**
 * One commit message, several repositories: a commit in each, with a result for
 * each. A repository that fails never stops the others or hides their result.
 */

import { gitCommit, gitStageAll, type GitOpResult } from '../state/git-api';
import { parseGitError } from '../lib/git-error-parse';
import { pushWithPublishPrompt } from './git-publish-push';
import { createIcon } from './icon';
import { button, el } from './scc-shared';

export interface RepoCommitTarget {
  id: string;
  label: string;
  cwd: string;
  /** Nothing is staged here, so commit every change. */
  all: boolean;
}

export interface RepoCommitResult {
  target: RepoCommitTarget;
  sha?: string;
  committed: boolean;
  /** Left out when no push was asked for. */
  push?: 'done' | 'failed' | 'skipped';
  error?: string;
  code?: string;
}

interface CommitDeps {
  stageAll: typeof gitStageAll;
  commit: typeof gitCommit;
  push: (cwd: string, label: string) => Promise<GitOpResult>;
}

const defaults: CommitDeps = {
  stageAll: gitStageAll,
  commit: gitCommit,
  push: (cwd, label) => pushWithPublishPrompt(cwd, undefined, label),
};

async function attempt(run: () => Promise<GitOpResult>): Promise<GitOpResult> {
  try {
    return await run();
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

async function pushOne(result: RepoCommitResult, deps: CommitDeps): Promise<RepoCommitResult> {
  const { cwd, label } = result.target;
  const pushed = await attempt(() => deps.push(cwd, label));
  if (pushed.ok) return { target: result.target, sha: result.sha, committed: true, push: 'done' };
  if (pushed.error === 'cancelled') return { target: result.target, sha: result.sha, committed: true, push: 'skipped' };
  return { target: result.target, sha: result.sha, committed: true, push: 'failed', error: pushed.error, code: pushed.code };
}

/** Commit `message` to each repository in turn, then push each one that was committed. */
export async function commitRepositories(
  targets: readonly RepoCommitTarget[],
  message: string,
  options: { push?: boolean; onProgress?: (label: string) => void } = {},
  deps: CommitDeps = defaults,
): Promise<RepoCommitResult[]> {
  const results: RepoCommitResult[] = [];
  for (const target of targets) {
    options.onProgress?.(`Committing to ${target.label}…`);
    const staged = target.all ? await attempt(() => deps.stageAll(target.cwd)) : { ok: true };
    // `stagedOnly`: what was shown as staged is all that goes in, even if it was unstaged meanwhile.
    const done: GitOpResult = staged.ok
      ? await attempt(() => deps.commit({ message, cwd: target.cwd, stagedOnly: true })) : staged;
    results.push(done.ok ? { target, committed: true, sha: done.sha }
      : { target, committed: false, error: done.error, code: done.code });
  }
  if (!options.push) return results;
  for (const [index, result] of results.entries()) {
    if (!result.committed) continue;
    options.onProgress?.(`Pushing ${result.target.label}…`);
    results[index] = await pushOne(result, deps);
  }
  return results;
}

/** Push again after a failed push. The commit is already made. */
export function retryPush(result: RepoCommitResult, deps: CommitDeps = defaults): Promise<RepoCommitResult> {
  return pushOne(result, deps);
}

/** `web`, `web and api`, or `3 repositories`. */
export function listRepositories(labels: readonly string[]): string {
  if (labels.length <= 1) return labels[0] ?? '';
  return labels.length === 2 ? `${labels[0]} and ${labels[1]}` : `${labels.length} repositories`;
}

export const isCompleteCommit = (result: RepoCommitResult): boolean => result.committed && result.push !== 'failed';

/** A known Git failure by name, anything else by its first useful line. */
function reason(result: RepoCommitResult): string {
  const parsed = parseGitError(result.error, undefined, result.code);
  return parsed.kind === 'generic' ? parsed.summary : parsed.title;
}

function outcome(result: RepoCommitResult): string {
  const sha = result.sha ? ` ${result.sha.slice(0, 7)}` : '';
  if (!result.committed) return `Not committed: ${reason(result)}`;
  if (result.push === 'done') return `Committed${sha} and pushed`;
  if (result.push === 'skipped') return `Committed${sha}, not pushed`;
  if (result.push === 'failed') return `Committed${sha}, not pushed: ${reason(result)}`;
  return `Committed${sha}`;
}

/** One line per repository, with the raw Git output behind Details for a failure. */
export function renderCommitResults(
  host: HTMLElement,
  results: readonly RepoCommitResult[],
  on: { retryPush: (result: RepoCommitResult) => void; dismiss: () => void },
): void {
  host.replaceChildren();
  host.hidden = results.length === 0;
  if (!results.length) return;
  const list = el('ul', 'scc-commit-results__list');
  list.setAttribute('role', 'list');
  for (const result of results) {
    const ok = isCompleteCommit(result);
    const row = el('li', `scc-commit-results__row${ok ? '' : ' is-failed'}`);
    row.dataset.repo = result.target.id;
    row.append(
      createIcon(ok ? 'statusPass' : 'statusFail', { size: 14, className: 'scc-commit-results__icon' }),
      el('span', 'scc-commit-results__repo', result.target.label),
      el('span', 'scc-commit-results__text', outcome(result)),
    );
    if (result.push === 'failed') {
      row.append(button({ label: 'Push again', variant: 'ghost', title: `Push ${result.target.label} again`, onClick: () => on.retryPush(result) }));
    }
    if (!ok && result.error?.trim()) {
      const details = el('details', 'scc-commit-results__details');
      details.append(el('summary', undefined, 'Details'), el('pre', undefined, result.error.trim()));
      row.append(details);
    }
    list.append(row);
  }
  host.append(list, button({ icon: 'close', title: 'Dismiss commit results', variant: 'ghost', className: 'scc-commit-results__close', onClick: on.dismiss }));
}
