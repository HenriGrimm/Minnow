/**
 * Git state on sidebar rows: the worktree marker, then the furthest stage the
 * chat's work reached (uncommitted → committed → pull request → merged / closed),
 * plus PR checks. Branch facts come from `gitBranchTree`, PR facts from `prList`
 * (gh). Both are cached per workspace and refreshed in the background, so a
 * render only ever reads what is already known.
 */
import type { Chat } from '../types';
import { summarizeChatChanges, type FileChangeSummary } from '../usage/code-change-ledger';
import { gitBranchTree, gitStatus, type GitBranchTreeEntry } from '../state/git-api';
import { prList, type CheckState, type PullRequestSummary } from '../state/forge-api';
import { getWorkspacePath, subscribeWorkspace } from '../state/workspace';
import { hasSeveralFolders, subscribeWorkspaceFolders } from '../state/workspace-folders';
import { fetchWorkspaceRepos, peekWorkspaceRepos, type WorkspaceRepo } from '../state/workspace-repos';
import { worktreePathsEqual } from '../lib/worktree-list-parse';
import { GIT_CHECKOUT_CHANGED_EVENT } from '../state/git-checkout-events';
import { createIcon, type IconName } from './icon';
import { describeRepoStatus, getRepoStatus, refreshRepoStatuses } from './scc-repo-status';
import { repoLabels } from './scc-repo-switcher';
import { absoluteChangePath, absoluteStatusPaths, comparablePath, locateRow, pendingChangeRows, type ShipGitFacts, type ShipRepository, type ShipRepositoryFact } from './code-change-ship-state';

export type ChatGitStage = 'uncommitted' | 'committed' | 'pr-draft' | 'pr-open' | 'merged' | 'closed';

export interface ChatGitState {
  worktree: boolean;
  stage: ChatGitStage | null;
  additions: number;
  deletions: number;
  /** Commits on the branch not yet on its upstream (or not pushed at all). */
  unpushed: number;
  checks: CheckState;
  prNumber?: number;
}

interface WorkspaceGitFacts {
  current: string | null;
  trunk: string | null;
  branches: Map<string, GitBranchTreeEntry>;
  prs: Map<string, PullRequestSummary>;
  /** Checked-out branch against its upstream; null without one. */
  ahead: number | null;
  behind: number | null;
  /** Distinct paths with staged, unstaged or untracked changes. */
  changed: number;
  /** The same paths, absolute and comparable (`comparablePath`); null when status gave no root. */
  changedPaths: Set<string> | null;
  /** Every repository of a workspace with several folders, this one included. */
  repos: WorkspaceRepo[];
  fetchedAt: number;
  prsFetchedAt: number;
}

/** What the sidebar header shows for the workspace checkout. */
export interface WorkspaceGitSummary {
  branch: string;
  ahead: number | null;
  behind: number | null;
  /** Changed files, in every repository of the workspace. */
  changed: number;
  /** The workspace's other repositories. Left out when there are none. */
  others?: WorkspaceRepoSummary[];
}

export interface WorkspaceRepoSummary {
  id: string;
  label: string;
  /** `feat/rates · 3 changes` */
  detail: string;
  branch: string;
  changed: number;
}

/** Branch and working-tree facts are cheap git calls; PRs go through gh and refresh slower. */
const STALE_MS = 30_000;
const PR_STALE_MS = 120_000;
const facts = new Map<string, WorkspaceGitFacts>();
const inflight = new Set<string>();
const listeners = new Set<() => void>();
let initialized = false;

/** Re-render hook for when fresh facts land. */
export function subscribeSidebarGitState(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Fetch branch and PR facts for a workspace unless they are still fresh. `withPrs`
 * false re-reads only the cheap git facts, for a chat that just changed files.
 */
export function refreshSidebarGitFacts(cwd: string, force = false, withPrs = force): void {
  if (!cwd || inflight.has(cwd)) return;
  const known = facts.get(cwd);
  if (!force && known && Date.now() - known.fetchedAt < STALE_MS) return;
  inflight.add(cwd);
  // Facts describe the tree as it was when the read started.
  const startedAt = Date.now();
  void (async () => {
    try {
      const refreshPrs = withPrs || !known || Date.now() - known.prsFetchedAt >= PR_STALE_MS;
      // The header sums up the workspace itself. A thread's worktree has its own copies of
      // the folders, which `chatShipFacts` finds by asking for them here.
      const several = hasSeveralFolders();
      const spans = several && worktreePathsEqual(cwd, getWorkspacePath());
      const [tree, status, pulls, found] = await Promise.all([
        gitBranchTree(cwd).catch(() => null),
        gitStatus(cwd).catch(() => null),
        refreshPrs ? prList({ cwd, state: 'all', limit: 100 }).catch(() => null) : Promise.resolve(null),
        several ? fetchWorkspaceRepos({ checkoutPath: cwd }).catch(() => []) : Promise.resolve([]),
      ]);
      const repos = spans ? found : [];
      const branches = new Map((tree?.ok ? tree.branches ?? [] : []).map(entry => [entry.name, entry] as const));
      // A branch can carry several PRs over time; the newest one is its state.
      let prs = known?.prs ?? new Map<string, PullRequestSummary>();
      if (refreshPrs) {
        prs = new Map();
        for (const pr of pulls?.ok ? pulls.prs ?? [] : []) {
          const prior = prs.get(pr.headRef);
          if (!prior || pr.number > prior.number) prs.set(pr.headRef, pr);
        }
      }
      const changedPaths = new Set(status?.ok ? [...status.staged ?? [], ...status.unstaged ?? [], ...status.untracked ?? []].map(file => file.path) : []);
      const root = status?.ok ? status.root?.trim() : undefined;
      const current = tree?.ok ? tree.current ?? null : null;
      const upstream = current ? branches.get(current)?.upstream : null;
      facts.set(cwd, {
        current: current ?? (status?.ok ? status.branch ?? null : null),
        trunk: tree?.ok ? tree.trunk ?? null : null,
        branches,
        prs,
        ahead: status?.ok && upstream ? status.ahead ?? 0 : null,
        behind: status?.ok && upstream ? status.behind ?? 0 : null,
        changed: changedPaths.size,
        changedPaths: root ? absoluteStatusPaths(root, [...changedPaths]) : null,
        repos,
        fetchedAt: startedAt,
        prsFetchedAt: refreshPrs ? Date.now() : known?.prsFetchedAt ?? 0,
      });
      for (const listener of listeners) listener();
      // A slow repository must not hold back the facts above.
      const others = repos.filter((repo) => !worktreePathsEqual(repo.absPath, cwd));
      if (!others.length) return;
      await refreshRepoStatuses(others, force && withPrs ? 0 : STALE_MS);
      for (const listener of listeners) listener();
    } finally {
      inflight.delete(cwd);
    }
  })();
}

/** App-level wiring: refresh on start, workspace change, window focus and every 30 seconds (PRs every two minutes). */
export function initSidebarGitState(listed?: { others: () => string[]; subscribe: (listener: () => void) => unknown }): void {
  if (initialized) return;
  initialized = true;
  const refresh = (force = false) => {
    refreshSidebarGitFacts(getWorkspacePath(), force);
    // Rows of the window's other workspaces are judged by their own checkouts.
    for (const path of listed?.others() ?? []) refreshSidebarGitFacts(path);
  };
  refresh();
  listed?.subscribe(() => refresh());
  subscribeWorkspace(() => refresh());
  let several = hasSeveralFolders();
  subscribeWorkspaceFolders(() => {
    // With one folder this is a plain workspace change, which is already followed above.
    if (several || hasSeveralFolders()) refresh(true);
    several = hasSeveralFolders();
  });
  window.addEventListener('focus', () => refresh());
  // Any in-app switch re-reads the workspace HEAD at once instead of on the next poll.
  window.addEventListener(GIT_CHECKOUT_CHANGED_EVENT, () => refresh(true));
  setInterval(() => { if (document.visibilityState === 'visible') refresh(); }, STALE_MS);
}

/** The checkout the header shows, once known. */
export function getWorkspaceGitSummary(cwd: string): WorkspaceGitSummary | null {
  const known = facts.get(cwd);
  if (!known) return null;
  const labels = repoLabels(known.repos);
  const others = known.repos.flatMap((repo): WorkspaceRepoSummary[] => {
    const status = getRepoStatus(repo);
    if (!status?.ok || worktreePathsEqual(repo.absPath, cwd)) return [];
    return [{ id: repo.id, label: labels.get(repo.id)!, detail: describeRepoStatus(status), branch: status.branch, changed: status.changed }];
  });
  // The main folder may hold no repository while an added one does.
  if (!known.current && !others.length) return null;
  return {
    branch: known.current ?? '', ahead: known.ahead, behind: known.behind,
    changed: others.reduce((sum, repo) => sum + repo.changed, known.changed),
    ...(others.length ? { others } : {}),
  };
}

/** Text and tooltip for a branch chip: `main +2`, with the other repositories in the tooltip. */
export function workspaceBranchLabel(summary: WorkspaceGitSummary): { text: string; title: string } {
  const { others = [], branch } = summary;
  if (!others.length) return { text: branch, title: branch };
  const rest = branch ? others : others.slice(1);
  const lead = branch || others[0]!.branch || 'detached HEAD';
  return {
    text: rest.length ? `${lead} +${rest.length}` : lead,
    title: [...(branch ? [branch] : []), ...others.map((repo) => `${repo.label}: ${repo.detail}`)].join('\n'),
  };
}

/**
 * The branch actually checked out at `cwd`, once read. Every surface labels a
 * checkout from this rather than a chat's saved `gitBranch`, which only records
 * the branch the chat last saw.
 */
export function getLiveCheckoutBranch(cwd: string | undefined): string | null {
  return cwd ? facts.get(cwd)?.current ?? null : null;
}

export function resetSidebarGitStateForTests(next?: { cwd: string; current?: string; trunk?: string; branches?: GitBranchTreeEntry[]; prs?: PullRequestSummary[]; ahead?: number | null; behind?: number | null; changed?: number; changedPaths?: string[]; repos?: WorkspaceRepo[] }): void {
  facts.clear();
  inflight.clear();
  changeSeen.clear();
  rowRepoReads.clear();
  if (next) {
    facts.set(next.cwd, {
      current: next.current ?? null,
      trunk: next.trunk ?? 'main',
      branches: new Map((next.branches ?? []).map(entry => [entry.name, entry] as const)),
      prs: new Map((next.prs ?? []).map(pr => [pr.headRef, pr] as const)),
      ahead: next.ahead ?? null,
      behind: next.behind ?? null,
      changed: next.changed ?? next.changedPaths?.length ?? 0,
      changedPaths: next.changedPaths ? new Set(next.changedPaths.map(comparablePath)) : null,
      repos: next.repos ?? [],
      // Test facts never go stale, so reads do not start real git calls.
      fetchedAt: Number.MAX_SAFE_INTEGER,
      prsFetchedAt: Date.now(),
    });
  }
}

/** When each chat's recorded files last changed, so facts read before that are not trusted. */
const changeSeen = new Map<string, { signature: string; at: number }>();

/**
 * Git facts to judge one chat's files by. `changedPaths` is null until a status
 * read that started after the chat's latest recorded change lands. With
 * `refresh`, that read is requested here (cheap git only, no gh); sidebar
 * renders leave it to the background refresh.
 */
export function chatShipFacts(chat: Chat, cwd: string, rows: readonly FileChangeSummary[], refresh = false): ShipGitFacts | null {
  const signature = rows.map((row) => `${absoluteChangePath(row, cwd)}\0${row.additions}\0${row.deletions}`).join('\n');
  let seen = changeSeen.get(chat.id);
  if (!seen || seen.signature !== signature) {
    seen = { signature, at: Date.now() };
    changeSeen.set(chat.id, seen);
    if (changeSeen.size > 500) changeSeen.delete(changeSeen.keys().next().value!);
  }
  const known = facts.get(cwd);
  if (!known) {
    if (refresh) refreshSidebarGitFacts(cwd);
    return null;
  }
  const fresh = known.fetchedAt >= seen.at;
  if (!fresh && refresh) refreshSidebarGitFacts(cwd, true, false);
  const branch = known.current;
  const entry = branch ? known.branches.get(branch) : undefined;
  const [checkout, ...otherRepos] = shipRepositories(cwd, known.repos.length ? known.repos : peekWorkspaceRepos(cwd));
  const others = otherRepos.map((repo): ShipRepositoryFact => {
    const status = getRepoStatus(repo);
    return {
      ...repo, branch: status?.branch || null,
      changedPaths: status && status.startedAt >= seen.at ? status.changedPaths : null,
    };
  });
  if (refresh) refreshRowRepos(rows, checkout, others, seen.at);
  return {
    changedPaths: fresh ? known.changedPaths : null,
    branch,
    trunk: known.trunk,
    branchAhead: entry?.ahead ?? 0,
    pullRequests: [...known.prs.values()],
    ...(checkout.alsoAt ? { alsoAt: checkout.alsoAt } : {}),
    ...(others.length ? { others } : {}),
  };
}

/** Repositories being re-read for the edited-files card, so repaints meanwhile do not ask again. */
const rowRepoReads = new Set<string>();

/** Re-read the other repositories these rows are in, unless a read began after the rows' last change. */
function refreshRowRepos(rows: readonly FileChangeSummary[], checkout: ShipRepository, others: readonly ShipRepository[], since: number): void {
  const current = (repo: ShipRepository) => (getRepoStatus(repo)?.startedAt ?? -1) >= since;
  const due = others.filter((repo) => !current(repo) && !rowRepoReads.has(repo.absPath)
    && rows.some((row) => locateRow(row, [checkout, ...others])?.repo === repo));
  if (!due.length) return;
  for (const repo of due) rowRepoReads.add(repo.absPath);
  void refreshRepoStatuses(due).finally(() => {
    for (const repo of due) rowRepoReads.delete(repo.absPath);
    // Without an answer a repaint would only ask again at once.
    if (due.some(current)) for (const listener of listeners) listener();
  });
}

/** The repositories the files of a chat working in `cwd` can be in, `cwd` itself first. `repos` are that checkout's. */
export function shipRepositories(cwd: string, repos: readonly WorkspaceRepo[]): [ShipRepository, ...ShipRepository[]] {
  const own = repos.find((repo) => worktreePathsEqual(repo.absPath, cwd));
  return [
    { absPath: cwd, ...(own?.alsoAt ? { alsoAt: own.alsoAt } : {}) },
    ...repos.filter((repo) => repo !== own).map(({ absPath, alsoAt }) => ({ absPath, ...(alsoAt ? { alsoAt } : {}) })),
  ];
}

/**
 * Derive one chat's state. A PR outranks everything; unshipped line edits outrank
 * commits (that is the work in front of you); a branch tip already on trunk only
 * counts as merged once the chat shipped, so a fresh branch never reads as done.
 */
export function chatGitState(chat: Chat, cwd: string): ChatGitState {
  const { rows, totals: { additions, deletions } } = summarizeChatChanges(chat);
  const state: ChatGitState = { worktree: Boolean(chat.worktreeRoot), stage: null, additions, deletions, unpushed: 0, checks: 'none' };
  const repo = facts.get(cwd);
  const branch = chat.gitBranch?.trim();
  const onTrunk = !branch || branch === repo?.trunk;
  const pr = !onTrunk ? repo?.prs.get(branch!) : undefined;
  if (pr) {
    state.prNumber = pr.number;
    state.stage = pr.state === 'merged' ? 'merged' : pr.state === 'closed' ? 'closed' : pr.draft ? 'pr-draft' : 'pr-open';
    if (state.stage === 'pr-open' || state.stage === 'pr-draft') state.checks = pr.checks;
    return state;
  }
  const entry = !onTrunk ? repo?.branches.get(branch!) : undefined;
  if (hasUncommittedChatFiles(chat, cwd, rows, additions + deletions > 0)) {
    state.stage = 'uncommitted';
    return state;
  }
  if (entry?.merged && chat.codeChangeShipHandled) {
    state.stage = 'merged';
    return state;
  }
  if (entry && entry.ahead > 0) {
    state.stage = 'committed';
    state.unpushed = entry.upstream ? entry.upstreamAhead : entry.ahead;
  } else if (chat.codeChangeShipHandled) {
    state.stage = 'committed';
  }
  return state;
}

/**
 * The edited-files card's rule: a file this chat changed still shows as changed
 * in Git. Without fresh facts (or history), the chat's own record decides, and a
 * clean checkout still rules it out.
 */
function hasUncommittedChatFiles(chat: Chat, cwd: string, rows: readonly FileChangeSummary[], recorded: boolean): boolean {
  const known = facts.get(cwd);
  // A worktree chat's files are in its own checkout, which this workspace's status does not cover.
  const judged = chatShipFacts(chat, cwd, rows);
  const checkouts = judged ? [{ absPath: cwd, changedPaths: judged.changedPaths, alsoAt: judged.alsoAt }, ...judged.others ?? []] as const : null;
  if (checkouts && rows.some((row) => locateRow<Pick<ShipRepositoryFact, 'absPath' | 'alsoAt' | 'changedPaths'>>(row, [...checkouts])?.repo.changedPaths)) {
    return pendingChangeRows(chat, rows, cwd, judged).length > 0;
  }
  return recorded && !chat.codeChangeShipHandled && (!known || known.changed > 0 || Boolean(chat.worktreeRoot));
}

/** Work that is finished as far as Git can tell: the PR merged or was closed. */
export function isChatWorkFinished(state: ChatGitState): boolean {
  return state.stage === 'merged' || state.stage === 'closed';
}

const STAGE_ICON: Partial<Record<ChatGitStage, { icon: IconName; tone: string; label: string }>> = {
  'pr-draft': { icon: 'gitPullRequestDraft', tone: 'muted', label: 'Draft pull request' },
  'pr-open': { icon: 'gitPullRequest', tone: 'open', label: 'Pull request open' },
  merged: { icon: 'gitMerge', tone: 'merged', label: 'Merged' },
  closed: { icon: 'gitPullRequestClosed', tone: 'closed', label: 'Pull request closed' },
};

function glyph(icon: IconName, tone: string, label: string): HTMLElement {
  const node = createIcon(icon, { className: 'chat-item-git__icon', size: 13 });
  node.dataset.tone = tone;
  node.title = label;
  return node;
}

/** Plain-words summary for the row's label and tooltip. */
export function describeChatGitState(state: ChatGitState): string {
  const parts: string[] = [];
  if (state.worktree) parts.push('worktree');
  if (state.stage === 'uncommitted') parts.push(`uncommitted +${state.additions} −${state.deletions}`);
  else if (state.stage === 'committed') parts.push(state.unpushed ? `committed, ${state.unpushed} not pushed` : 'committed');
  else if (state.stage) parts.push(`${STAGE_ICON[state.stage]!.label.toLowerCase()}${state.prNumber ? ` #${state.prNumber}` : ''}`);
  if (state.checks === 'failure') parts.push('checks failed');
  else if (state.checks === 'success') parts.push('checks passing');
  return parts.join(', ');
}

/**
 * At most two marks: the stage, preceded by the worktree marker — or followed by
 * the PR's checks, which matter more than where the files live.
 */
export function syncChatGitState(host: HTMLElement, state: ChatGitState): void {
  const key = JSON.stringify(state);
  if (host.dataset.gitKey === key) return;
  host.dataset.gitKey = key;
  const marks: HTMLElement[] = [];
  const checks = state.checks === 'failure' ? glyph('checksFailed', 'closed', 'Checks failed')
    : state.checks === 'success' ? glyph('checksPassed', 'open', 'Checks passing') : null;
  if (state.worktree && !checks) marks.push(glyph('gitWorktree', 'muted', 'Worktree'));
  if (state.stage === 'uncommitted') {
    const counts = document.createElement('span');
    counts.className = 'chat-item-git__counts';
    const add = document.createElement('span'); add.className = 'chat-item-git__add'; add.textContent = `+${state.additions}`;
    counts.append(add);
    if (state.deletions) {
      const del = document.createElement('span'); del.className = 'chat-item-git__del'; del.textContent = `−${state.deletions}`;
      counts.append(del);
    }
    marks.push(counts);
  } else if (state.stage === 'committed') {
    const commit = document.createElement('span');
    commit.className = 'chat-item-git__commit';
    commit.append(glyph('gitCommit', 'muted', state.unpushed ? `${state.unpushed} commits not pushed` : 'Committed'));
    if (state.unpushed) commit.append(`${state.unpushed}↑`);
    marks.push(commit);
  } else if (state.stage) {
    const { icon, tone, label } = STAGE_ICON[state.stage]!;
    marks.push(glyph(icon, tone, state.prNumber ? `${label} #${state.prNumber}` : label));
  }
  if (checks) marks.push(checks);
  host.replaceChildren(...marks);
  host.hidden = marks.length === 0;
  const described = describeChatGitState(state);
  if (described) host.setAttribute('aria-label', described); else host.removeAttribute('aria-label');
}
