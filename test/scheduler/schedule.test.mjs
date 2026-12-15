/**
 * Scheduler next-run calculation tests.
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  computeNextRun,
  computeResumedNextRun,
  parseInterval,
  validateCronExpression,
} from '../../server/scheduler/schedule.js';

describe('scheduler schedule', () => {
  test('parseInterval converts duration units', () => {
    assert.equal(parseInterval('60s'), 60_000);
    assert.equal(parseInterval('5m'), 300_000);
    assert.equal(parseInterval('2h'), 7_200_000);
  });

  test('parseInterval enforces minimum duration', () => {
    assert.throws(() => parseInterval('30s'), /at least 60 seconds/);
  });

  test('computeNextRun schedules interval jobs from now', () => {
    const now = new Date('2026-06-14T12:00:00.000Z');
    const next = computeNextRun(
      { schedule: { kind: 'interval', value: '5m' } },
      now,
    );
    assert.equal(next, '2026-06-14T12:05:00.000Z');
  });

  test('computeNextRun uses cron for cron jobs', () => {
    const now = new Date('2026-06-14T12:30:00.000Z');
    const next = computeNextRun(
      { schedule: { kind: 'cron', value: '0 * * * *' } },
      now,
    );
    assert.equal(next, '2026-06-14T13:00:00.000Z');
  });

  test('computeResumedNextRun keeps an interval job on its last-run cadence', () => {
    const job = {
      schedule: { kind: 'interval', value: '24h' },
      createdAt: '2026-06-01T08:00:00.000Z',
      lastRunAt: '2026-06-14T09:00:00.000Z',
    };
    // Two restarts the same day leave the next run where it was.
    assert.equal(computeResumedNextRun(job, new Date('2026-06-14T12:00:00.000Z')), '2026-06-15T09:00:00.000Z');
    assert.equal(computeResumedNextRun(job, new Date('2026-06-14T20:00:00.000Z')), '2026-06-15T09:00:00.000Z');
  });

  test('computeResumedNextRun skips slots missed while quit and stays on cadence', () => {
    const job = {
      schedule: { kind: 'interval', value: '24h' },
      lastRunAt: '2026-06-10T09:00:00.000Z',
    };
    assert.equal(computeResumedNextRun(job, new Date('2026-06-14T12:00:00.000Z')), '2026-06-15T09:00:00.000Z');
    // A slot exactly at boot already passed; the next one follows.
    assert.equal(computeResumedNextRun(job, new Date('2026-06-14T09:00:00.000Z')), '2026-06-15T09:00:00.000Z');
  });

  test('computeResumedNextRun anchors a never-run job on its creation time', () => {
    const job = {
      schedule: { kind: 'interval', value: '2h' },
      createdAt: '2026-06-14T07:30:00.000Z',
    };
    assert.equal(computeResumedNextRun(job, new Date('2026-06-14T08:00:00.000Z')), '2026-06-14T09:30:00.000Z');
    assert.equal(computeResumedNextRun(job, new Date('2026-06-14T12:00:00.000Z')), '2026-06-14T13:30:00.000Z');
  });

  test('computeResumedNextRun never schedules past one interval from now', () => {
    const now = new Date('2026-06-14T12:00:00.000Z');
    // No anchor at all.
    assert.equal(computeResumedNextRun({ schedule: { kind: 'interval', value: '5m' } }, now), '2026-06-14T12:05:00.000Z');
    // Unparseable anchor.
    assert.equal(computeResumedNextRun({ schedule: { kind: 'interval', value: '5m' }, lastRunAt: 'nope' }, now), '2026-06-14T12:05:00.000Z');
    // Last run ahead of the clock (the clock moved back).
    assert.equal(
      computeResumedNextRun({ schedule: { kind: 'interval', value: '1h' }, lastRunAt: '2026-06-15T12:00:00.000Z' }, now),
      '2026-06-14T13:00:00.000Z',
    );
  });

  test('computeResumedNextRun leaves cron and manual jobs as computeNextRun has them', () => {
    const now = new Date('2026-06-14T12:30:00.000Z');
    const cron = { schedule: { kind: 'cron', value: '0 * * * *' }, lastRunAt: '2026-06-10T09:00:00.000Z' };
    assert.equal(computeResumedNextRun(cron, now), computeNextRun(cron, now));
    assert.equal(computeResumedNextRun(cron, now), '2026-06-14T13:00:00.000Z');
    assert.equal(computeResumedNextRun({ schedule: { kind: 'manual', value: 'manual' } }, now), undefined);
  });

  test('validateCronExpression accepts five-field cron', () => {
    assert.doesNotThrow(() => validateCronExpression('0 9 * * 1-5'));
  });

  test('validateCronExpression rejects empty values', () => {
    assert.throws(() => validateCronExpression(''), /required/);
  });
});
