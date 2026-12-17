/**
 * Automatic GitHub sync for Issues: change-triggered push/create plus a
 * 5-minute linked-only pull while Minnow is running (including background).
 *
 * Decisions stay in `github-sync-plan.ts`. This module only schedules when
 * to call `syncIssueWithGithub`. Successful background sync stays quiet.
 */

import { userFacingGithubError, isLocalServerOfflineError } from '../issues/github-error';
import { isLocalServerAvailable } from '../tools/config';
import { workspacePathsEqual } from '../lib/normalize-workspace-path';
import { issueWorkspaceMatcher } from '../issues/workspace-scope';
import { forgeScopeKey, type IssueForgeScope } from '../issues/github-repo-scope';
import { getWorkspacePath } from './workspace';
import { findIssueById, listIssues, saveIssuesNow } from './issues-store';
import { subscribeGithubSyncedFieldWrite } from './issues-github-notify';
import { runGithubSyncQueue } from '../issues/github-sync-queue';
import { issueNeedsGithubPush } from '../issues/github-sync-plan';
import { githubRetryAt } from '../lib/github-rate-limit.mjs';
import {
  githubAutoSyncActive,
  subscribeIssuesGithubAuto,
  subscribeIssuesGithubMode,
  syncIssueWithGithub,
  readGithubIssueBatch,
  scopesForIssue,
  failedSyncOutcome,
  localIsClosed,
  type GithubBatchSnapshot,
  type SyncOutcome,
} from './issues-github';

/** Pause after the last GitHub-field write so a burst of edits is one `gh` call. */
export const GITHUB_AUTO_DEBOUNCE_MS = 1_500;
/** Quiet linked-only check, including while the desktop shell is in the background. */
export const GITHUB_AUTO_POLL_MS = 5 * 60 * 1_000;
export const GITHUB_CLOSED_POLL_MS = 24 * 60 * 60 * 1_000;
/** After auth/`gh` failures, skip poller toasts and ticks for this long. */
export const GITHUB_AUTO_ERROR_COOLDOWN_MS = 15 * 60 * 1_000;

let debounceMs = GITHUB_AUTO_DEBOUNCE_MS;
let pollMs = GITHUB_AUTO_POLL_MS;
let errorCooldownMs = GITHUB_AUTO_ERROR_COOLDOWN_MS;

const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
const inFlight = new Set<string>();
const rerunAfterFlight = new Set<string>();

let loopStarted = false;
let pollTimer: ReturnType<typeof setInterval> | null = null;
let pollerInFlight = false;
let pollerCooldownUntil = 0;
let lastErrorToastAt = 0;
let unsubMode: (() => void) | null = null;
let unsubAuto: (() => void) | null = null;
let unsubPower: (() => void) | null = null;

function nowMs(): number {
  return Date.now();
}

/** Test-only: shrink debounce / poll / cooldown so assertions do not wait minutes. */
export function setGithubAutoSyncTimingForTests(options: {
  debounceMs?: number;
  pollMs?: number;
  errorCooldownMs?: number;
}): void {
  if (options.debounceMs != null) debounceMs = options.debounceMs;
  if (options.pollMs != null) pollMs = options.pollMs;
  if (options.errorCooldownMs != null) errorCooldownMs = options.errorCooldownMs;
}

function cancelDebounce(issueId: string): void {
  const timer = debounceTimers.get(issueId);
  if (timer != null) {
    clearTimeout(timer);
    debounceTimers.delete(issueId);
  }
}

function cancelAllDebounces(): void {
  for (const timer of debounceTimers.values()) clearTimeout(timer);
  debounceTimers.clear();
}

function stopPollTimer(): void {
  if (pollTimer != null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

function ensurePollTimer(): void {
  if (pollTimer != null) return;
  pollTimer = setInterval(() => {
    void runGithubAutoSyncLinkedPass();
  }, pollMs);
}

function shouldToastError(): boolean {
  const now = nowMs();
  if (now - lastErrorToastAt < errorCooldownMs) return false;
  lastErrorToastAt = now;
  return true;
}

function isAuthOrGhError(message: string): boolean {
  return (
    isLocalServerOfflineError(message) ||
    /not signed in/i.test(message) ||
    /gh auth/i.test(message) ||
    /github cli is not/i.test(message) ||
    /could not find gh/i.test(message)
  );
}

async function toastError(message: string): Promise<void> {
  if (!shouldToastError()) return;
  try {
    const { showGitUiFailure } = await import('../ui/git-ui-op');
    showGitUiFailure(message, { chatKind: 'github' });
  } catch {}
}

async function handleAutoOutcome(outcome: SyncOutcome): Promise<void> {
  // A paused issue says so on its own page; the background loop stays quiet.
  if (outcome.ok || outcome.paused) return;
  const message = userFacingGithubError(outcome.error);
  pollerCooldownUntil = Math.max(pollerCooldownUntil, githubRetryAt(message));
  if (isAuthOrGhError(outcome.error ?? '') || isLocalServerOfflineError(message)) {
    pollerCooldownUntil = Math.max(pollerCooldownUntil, nowMs() + errorCooldownMs);
  }
  await toastError(message);
}

/** True when a debounce, in-flight call, or queued rerun owns this issue. */
export function isGithubAutoSyncBusy(issueId: string): boolean {
  return debounceTimers.has(issueId) || inFlight.has(issueId) || rerunAfterFlight.has(issueId);
}

async function runAutoSync(issueId: string, batch?: GithubBatchSnapshot): Promise<void> {
  if (!githubAutoSyncActive()) return;
  if (nowMs() < pollerCooldownUntil) {
    // Retain local edits (including newly created/unlinked cards) for the reset.
    cancelDebounce(issueId);
    debounceTimers.set(issueId, setTimeout(() => {
      debounceTimers.delete(issueId);
      void runAutoSync(issueId);
    }, Math.min(pollerCooldownUntil - nowMs(), 2_147_483_647)));
    return;
  }
  if (inFlight.has(issueId)) {
    rerunAfterFlight.add(issueId);
    return;
  }

  inFlight.add(issueId);
  try {
    if (!findIssueById(issueId)) return;
    const outcome = await syncIssueWithGithub(issueId, batch);
    await handleAutoOutcome(outcome);
    if (!outcome.ok && githubRetryAt(outcome.error) && findIssueById(issueId)) {
      rerunAfterFlight.add(issueId);
    }
  } catch (err) {
    await toastError(userFacingGithubError(err instanceof Error ? err.message : String(err)));
  } finally {
    inFlight.delete(issueId);
    if (rerunAfterFlight.delete(issueId) && githubAutoSyncActive()) {
      void runAutoSync(issueId);
    }
  }
}

/**
 * After a local GitHub-field write: wait `debounceMs`, then create or sync.
 * No-ops when Auto is off. Coalesces bursts on the same id.
 */
export function scheduleIssueGithubAutoSync(issueId: string): void {
  if (!githubAutoSyncActive()) return;
  const id = issueId.trim();
  if (!id) return;
  cancelDebounce(id);
  const timer = setTimeout(() => {
    debounceTimers.delete(id);
    void runAutoSync(id);
  }, debounceMs);
  debounceTimers.set(id, timer);
}

/** Run a pending debounce now (peek close / last-edit flush). No-op if none. */
export function flushIssueGithubAutoSync(issueId: string | undefined): void {
  const id = issueId?.trim();
  if (!id) return;
  if (!debounceTimers.has(id)) return;
  cancelDebounce(id);
  void runAutoSync(id);
}

function flushAllPendingGithubAutoSync(): void {
  const ids = [...debounceTimers.keys()];
  cancelAllDebounces();
  for (const id of ids) void runAutoSync(id);
}

/**
 * Linked-only pass used by the 5-minute timer, enable-on, boot, and wake-from-sleep.
 * Never creates unlinked cards. Only polls this window's workspace: the shared
 * issue store also contains closed projects that may no longer be allowlisted.
 */
export async function runGithubAutoSyncLinkedPass(): Promise<void> {
  if (!githubAutoSyncActive()) return;
  if (pollerInFlight) return;
  if (!isLocalServerAvailable()) return;
  if (nowMs() < pollerCooldownUntil) return;

  pollerInFlight = true;
  try {
    const cwd = getWorkspacePath();
    const belongs = issueWorkspaceMatcher(cwd, { nested: true });
    const issues = listIssues().filter((issue) => issue.github &&
      belongs(issue.workspacePath) && !isGithubAutoSyncBusy(issue.id) &&
      (!localIsClosed(issue.status) || issueNeedsGithubPush(issue) ||
        nowMs() - issue.github.syncedAt >= GITHUB_CLOSED_POLL_MS))
      .map((issue) => ({ ...issue, github: { ...issue.github! } }))
      .sort((a, b) => Number(Boolean(a.parentId)) - Number(Boolean(b.parentId)));
    const shouldContinue = () => nowMs() >= pollerCooldownUntil && githubAutoSyncActive() &&
      workspacePathsEqual(cwd, getWorkspacePath());
    const groups = new Map<string, { scope: IssueForgeScope; issues: typeof issues }>();
    const multi: typeof issues = [];
    for (const issue of issues) {
      if (!shouldContinue()) break;
      try {
        const scopes = await scopesForIssue(issue);
        if (scopes.length > 1) {
          multi.push(issue);
          continue;
        }
        const [scope] = scopes;
        const key = forgeScopeKey(scope);
        const existing = groups.get(key);
        if (existing) existing.issues.push(issue);
        else groups.set(key, { scope, issues: [issue] });
      } catch (error) {
        await handleAutoOutcome(failedSyncOutcome(error));
      }
    }
    for (const { scope, issues: scoped } of groups.values()) {
      for (let offset = 0; offset < scoped.length && shouldContinue(); offset += 50) {
        const batch = scoped.slice(offset, offset + 50);
        const result = await readGithubIssueBatch(scope.cwd, batch.map((issue) => issue.github.number), scope.repo);
        if (!result.ok) {
          await handleAutoOutcome({ ok: false, action: 'noop', error: result.error });
          break;
        }
        const remotes = new Map(result.issues?.map((remote) => [remote.number, remote]));
        await runGithubSyncQueue(batch, async (issue) => {
          if (isGithubAutoSyncBusy(issue.id)) return;
          const remote = remotes.get(issue.github.number);
          if (!remote) {
            await handleAutoOutcome({ ok: false, action: 'noop', error: `GitHub issue #${issue.github.number} was not found. It may have been deleted or transferred; the local card is unchanged.` });
            return;
          }
          await runAutoSync(issue.id, { remote, workspacePath: issue.workspacePath, syncedAt: issue.github.syncedAt });
        }, shouldContinue);
      }
    }

    await runGithubSyncQueue(multi, async (issue) => {
      if (!isGithubAutoSyncBusy(issue.id)) await runAutoSync(issue.id);
    }, shouldContinue);
    // Per-issue no-ops and pulls only schedule a save; write the whole pass once.
    if (issues.length && githubAutoSyncActive() && typeof navigator !== 'undefined' && navigator.locks) await saveIssuesNow().catch(() => {});
  } finally {
    pollerInFlight = false;
  }
}

function applyGithubAutoSyncLoopState(): void {
  if (!githubAutoSyncActive()) {
    stopPollTimer();
    cancelAllDebounces();
    return;
  }
  ensurePollTimer();
  void runGithubAutoSyncLinkedPass();
}

/**
 * Start (or resume) the background loop. Idempotent. Call once after issues load.
 * Desktop shell already disables Chromium background throttling, so the interval
 * keeps firing while minimized.
 */
export function startGithubAutoSyncLoop(): void {
  if (loopStarted) {
    applyGithubAutoSyncLoopState();
    return;
  }
  loopStarted = true;
  unsubMode = subscribeIssuesGithubMode(() => applyGithubAutoSyncLoopState());
  unsubAuto = subscribeIssuesGithubAuto(() => applyGithubAutoSyncLoopState());
  if (typeof window !== 'undefined' && window.minnow?.power?.onScreenUnlocked) {
    unsubPower = window.minnow.power.onScreenUnlocked(() => {
      void runGithubAutoSyncLinkedPass();
    });
  }
  if (typeof window !== 'undefined') {
    window.addEventListener('beforeunload', flushAllPendingGithubAutoSync);
  }
  applyGithubAutoSyncLoopState();
}

/** Stop timers and listeners (tests). Does not abort an in-flight `gh` call. */
export function resetGithubAutoSyncForTests(): void {
  loopStarted = false;
  stopPollTimer();
  cancelAllDebounces();
  inFlight.clear();
  rerunAfterFlight.clear();
  pollerInFlight = false;
  pollerCooldownUntil = 0;
  lastErrorToastAt = 0;
  debounceMs = GITHUB_AUTO_DEBOUNCE_MS;
  pollMs = GITHUB_AUTO_POLL_MS;
  errorCooldownMs = GITHUB_AUTO_ERROR_COOLDOWN_MS;
  unsubMode?.();
  unsubAuto?.();
  unsubPower?.();
  unsubMode = null;
  unsubAuto = null;
  unsubPower = null;
  if (typeof window !== 'undefined') {
    window.removeEventListener('beforeunload', flushAllPendingGithubAutoSync);
  }
}

// Store writes notify this module without importing it from issues-store.
subscribeGithubSyncedFieldWrite(scheduleIssueGithubAutoSync);
