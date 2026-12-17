/**
 * Interval and cron next-run calculation for scheduled jobs.
 */

import { CronExpressionParser } from 'cron-parser';

/** Minimum interval between interval-kind jobs. */
export const MIN_INTERVAL_MS = 60_000;

const INTERVAL_RE = /^(\d+)(s|m|h)$/i;

/**
 * Parse interval strings like "60s", "5m", "2h" into milliseconds.
 * @param {string} value
 * @returns {number}
 */
export function parseInterval(value) {
  const raw = String(value ?? '').trim();
  const match = INTERVAL_RE.exec(raw);
  if (!match) {
    throw new Error('Interval must look like 60s, 5m, or 2h');
  }

  const amount = Number.parseInt(match[1], 10);
  if (!Number.isFinite(amount) || amount <= 0) {
    throw new Error('Interval amount must be a positive integer');
  }

  const unit = match[2].toLowerCase();
  const multipliers = { s: 1000, m: 60_000, h: 3_600_000 };
  const ms = amount * multipliers[unit];
  if (ms < MIN_INTERVAL_MS) {
    throw new Error(`Interval must be at least ${MIN_INTERVAL_MS / 1000} seconds`);
  }
  return ms;
}

/**
 * Validate a five-field cron expression in the system local timezone.
 * @param {string} expression
 */
export function validateCronExpression(expression) {
  const raw = String(expression ?? '').trim();
  if (!raw) {
    throw new Error('Cron expression is required');
  }
  try {
    CronExpressionParser.parse(raw, { currentDate: new Date() });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid cron expression: ${message}`);
  }
}

/**
 * @param {{ kind: 'interval' | 'cron' | 'manual'; value: string }} schedule
 */
export function validateSchedule(schedule) {
  if (!schedule || typeof schedule !== 'object') {
    throw new Error('schedule is required');
  }
  const kind = String(schedule.kind ?? '').trim();
  const value = String(schedule.value ?? '').trim();
  if (kind === 'manual') {
    // Manual automations never run on their own; Run now starts them.
    return { kind, value: 'manual' };
  }
  if (kind === 'event') {
    // Event automations run when their trigger reports an event
    // (server/scheduler/triggers.js); the value names the trigger's source.
    if (!/^[a-z_]+$/.test(value)) throw new Error('schedule.value must name the trigger source');
    return { kind, value };
  }
  if (kind !== 'interval' && kind !== 'cron') {
    throw new Error('schedule.kind must be interval, cron, event or manual');
  }
  if (!value) {
    throw new Error('schedule.value is required');
  }
  if (kind === 'interval') {
    parseInterval(value);
  } else {
    validateCronExpression(value);
  }
  return { kind, value };
}

/**
 * Compute the next ISO run timestamp from now (no backfill of missed runs).
 * @param {{ schedule: { kind: 'interval' | 'cron'; value: string }; lastRunAt?: string }} job
 * @param {Date} [now]
 * @returns {string | undefined} undefined for manual and event schedules
 */
export function computeNextRun(job, now = new Date()) {
  const schedule = validateSchedule(job.schedule);
  if (schedule.kind === 'manual' || schedule.kind === 'event') {
    return undefined;
  }
  if (schedule.kind === 'interval') {
    const ms = parseInterval(schedule.value);
    return new Date(now.getTime() + ms).toISOString();
  }

  const interval = CronExpressionParser.parse(schedule.value, {
    currentDate: now,
  });
  return interval.next().toDate().toISOString();
}

/**
 * Next run for a job the server is resuming after a restart. Interval jobs
 * keep their cadence: the next slot is anchor + k × interval, where the anchor
 * is the last run (or creation, if the job never ran) and k is the smallest
 * step landing after now. Slots that fell while Minnow was quit are skipped,
 * not run late. Restarting never pushes an interval job back, which
 * computeNextRun (now + interval) would. Cron jobs are already pinned to the
 * clock, so they resolve exactly as computeNextRun does.
 * @param {{ schedule: { kind: 'interval' | 'cron' | 'manual'; value: string }; lastRunAt?: string; createdAt?: string }} job
 * @param {Date} [now]
 * @returns {string | undefined} undefined for manual and event schedules
 */
export function computeResumedNextRun(job, now = new Date()) {
  const schedule = validateSchedule(job.schedule);
  if (schedule.kind !== 'interval') {
    return computeNextRun(job, now);
  }
  const ms = parseInterval(schedule.value);
  const nowMs = now.getTime();
  const lastRunMs = Date.parse(job.lastRunAt ?? '');
  const anchor = Number.isFinite(lastRunMs) ? lastRunMs : Date.parse(job.createdAt ?? '');
  // No usable anchor, or one ahead of the clock (the clock moved back): never
  // schedule further out than one interval from now.
  if (!Number.isFinite(anchor) || anchor > nowMs) {
    return new Date(nowMs + ms).toISOString();
  }
  const steps = Math.floor((nowMs - anchor) / ms) + 1;
  return new Date(anchor + steps * ms).toISOString();
}
