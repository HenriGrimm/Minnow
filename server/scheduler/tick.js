/**
 * Periodic tick loop that dispatches due scheduled jobs.
 */

import { tagAutomationRunChats } from './run-chats.js';
import { listJobs, getStoredJobById, recomputeAllNextRuns } from './store.js';
import { startStoredJob, getActiveRunCount, MAX_CONCURRENT_RUNS, recoverInterruptedSchedulerRuns } from './runner.js';
import { onHomeOwnershipChange, ownsHome } from '../runtime/host-lock.js';
import { peekPendingEvent, pollDueTriggers, takePendingEvent } from './triggers.js';

/** Poll interval for due jobs. */
export const TICK_INTERVAL_MS = 15_000;

/** @type {NodeJS.Timeout | null} */
let tickTimer = null;

/** Prevent overlapping tick handlers. */
let ticking = false;

/** @type {(() => void) | null} */
let stopWatchingOwnership = null;

/** The trigger poll runs beside the tick: gh calls can take seconds. */
let triggerPoll = null;

/**
 * Start a run for the oldest queued event of each idle event automation.
 * @param {any[]} jobs
 * @param {{ baseUrl?: string; spawn?: typeof import('node:child_process').spawn }} options
 */
async function dispatchTriggeredRuns(jobs, options) {
  let dispatched = 0;
  for (const job of jobs) {
    if (job.schedule?.kind !== 'event' || !job.enabled || job.running) continue;
    if (getActiveRunCount() >= MAX_CONCURRENT_RUNS) break;
    const event = await peekPendingEvent(job.id);
    if (!event) continue;
    const stored = await getStoredJobById(job.id);
    if (!stored || !stored.enabled || stored.running || stored.schedule?.kind !== 'event') continue;
    try {
      const result = startStoredJob(stored, { baseUrl: options.baseUrl, spawn: options.spawn, trigger: 'event', event });
      if (result.started) {
        await takePendingEvent(job.id, event.id);
        dispatched += 1;
      }
    } catch (err) {
      console.warn('[scheduler] triggered run threw for job', job.id, err instanceof Error ? err.message : err);
    }
  }
  return dispatched;
}

/**
 * Find enabled jobs whose next run is due and start them.
 * @param {{ baseUrl?: string; now?: Date; spawn?: typeof import('node:child_process').spawn; triggerSources?: any; awaitTriggerPoll?: boolean }} [options]
 */
export async function runSchedulerTick(options = {}) {
  // Another Minnow owns this home (or its lock cannot be written): its runs
  // are not ours to start. The hub says why (host-lock.js).
  if (!ownsHome()) {
    return { dispatched: 0, skipped: 'home_not_owned' };
  }
  if (ticking) {
    return { dispatched: 0, skipped: 'tick_in_progress' };
  }

  ticking = true;
  let dispatched = 0;
  try {
    const now = options.now ?? new Date();
    // Admit the oldest due run first, regardless of the store's label ordering.
    const jobs = (await listJobs()).sort((a, b) =>
      Date.parse(a.nextRunAt ?? '') - Date.parse(b.nextRunAt ?? '') || a.id.localeCompare(b.id));
    for (const job of jobs) {
      if (!job.enabled || job.running) {
        continue;
      }
      if (!job.nextRunAt) {
        continue;
      }
      const dueAt = new Date(job.nextRunAt).getTime();
      if (!Number.isFinite(dueAt) || dueAt > now.getTime()) {
        continue;
      }
      if (getActiveRunCount() >= MAX_CONCURRENT_RUNS) {
        break;
      }

      const stored = await getStoredJobById(job.id);
      const storedDueAt = stored?.nextRunAt ? new Date(stored.nextRunAt).getTime() : NaN;
      if (!stored || !stored.enabled || stored.running || !Number.isFinite(storedDueAt) || storedDueAt > now.getTime()) {
        continue;
      }

      try {
        const result = startStoredJob(stored, { baseUrl: options.baseUrl, spawn: options.spawn });
        if (result.started) {
          dispatched += 1;
        }
      } catch (err) {
        console.warn(
          '[scheduler] runStoredJob threw for job',
          job.id,
          err instanceof Error ? err.message : err,
        );
      }
    }

    // Event automations: queue what their sources report, then start idle ones.
    if (!triggerPoll && jobs.some((job) => job.schedule?.kind === 'event')) {
      const sources = options.triggerSources ?? (await import('./trigger-sources.js')).triggerSources;
      triggerPoll = pollDueTriggers({ jobs, now, sources })
        .catch((err) => { console.warn('[scheduler] trigger poll failed:', err instanceof Error ? err.message : err); })
        .finally(() => { triggerPoll = null; });
    }
    if (options.awaitTriggerPoll && triggerPoll) await triggerPoll;
    dispatched += await dispatchTriggeredRuns(jobs, options);
  } finally {
    ticking = false;
  }

  return { dispatched };
}

/**
 * Start the scheduler tick loop after server bootstrap.
 * @param {{ baseUrl?: string; intervalMs?: number }} [options]
 */
export async function startSchedulerTickLoop(options = {}) {
  if (tickTimer) {
    return;
  }

  // Recovery assumes no other host runs this home's jobs.
  if (ownsHome()) {
    await recoverInterruptedSchedulerRuns();
    await recomputeAllNextRuns();
    // Older run chats predate the automation tag; move them out of Code.
    await tagAutomationRunChats().catch((err) => {
      console.warn('[scheduler] tagging automation run chats failed:', err instanceof Error ? err.message : err);
    });
  }
  stopWatchingOwnership?.();
  stopWatchingOwnership = onHomeOwnershipChange((state) => {
    if (!state.owned) return;
    void recoverInterruptedSchedulerRuns().then(() => recomputeAllNextRuns()).catch((err) => {
      console.warn('[scheduler] recovery after regaining the home failed:', err instanceof Error ? err.message : err);
    });
  });

  const intervalMs = options.intervalMs ?? TICK_INTERVAL_MS;
  const baseUrl = options.baseUrl;

  const tick = () => {
    void runSchedulerTick({ baseUrl }).catch((err) => {
      console.warn('[scheduler] tick failed:', err instanceof Error ? err.message : err);
    });
  };

  tick();
  tickTimer = setInterval(tick, intervalMs);
  if (typeof tickTimer.unref === 'function') {
    tickTimer.unref();
  }
}

/** Stop tick loop and clear timer (tests / shutdown). */
export function stopSchedulerTickLoop() {
  stopWatchingOwnership?.();
  stopWatchingOwnership = null;
  if (tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
}
