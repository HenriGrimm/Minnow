import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { resetMinnowHomeCache } from '../../server/config/home.js';
import { schedulerRunHistoryPath } from '../../server/scheduler/paths.js';
import { listRunsForJob, recoverInterruptedSchedulerRuns } from '../../server/scheduler/runner.js';
import { createJob, getStoredJobById, mutateStoredJob, recomputeAllNextRuns } from '../../server/scheduler/store.js';

let home;
const priorHome = process.env.MINNOW_HOME;

before(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-scheduler-restart-'));
  process.env.MINNOW_HOME = home;
  resetMinnowHomeCache();
});

after(async () => {
  if (priorHome === undefined) delete process.env.MINNOW_HOME;
  else process.env.MINNOW_HOME = priorHome;
  resetMinnowHomeCache();
  if (home) await fs.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('startup clears an orphaned running job and closes its history row', async () => {
  const job = await createJob({
    label: 'Interrupted run',
    schedule: { kind: 'interval', value: '60s' },
    prompt: 'Say OK',
    modeId: 'build',
    channels: ['in_app'],
  });
  const runId = 'interrupted-run';
  await mutateStoredJob(job.id, (stored) => ({ ...stored, running: true, nextRunAt: null }));
  const historyPath = schedulerRunHistoryPath(job.id);
  await fs.mkdir(path.dirname(historyPath), { recursive: true });
  await fs.writeFile(historyPath, JSON.stringify({ version: 1, runs: [{ id: runId, jobId: job.id, status: 'running', startedAt: new Date().toISOString() }] }));

  assert.deepEqual(await recoverInterruptedSchedulerRuns(), [job.id]);
  const recovered = await getStoredJobById(job.id);
  assert.equal(recovered.running, false);
  assert.ok(Date.parse(recovered.nextRunAt) > Date.now());
  const [run] = await listRunsForJob(job.id);
  assert.equal(run.id, runId);
  assert.equal(run.status, 'failed');
  assert.match(run.error, /stopped before this run finished/);
  assert.ok(run.completedAt);

  assert.deepEqual(await recoverInterruptedSchedulerRuns(), []);
  assert.equal((await listRunsForJob(job.id)).length, 1);
});

test('an orphan whose job flag was already cleared is still closed, exactly once (#1475)', async () => {
  const job = await createJob({
    label: 'Flag cleared, history not', schedule: { kind: 'manual' }, prompt: 'Say OK', modeId: 'build', channels: ['in_app'],
  });
  // A previous startup cleared the running flag, then failed to write history.
  await mutateStoredJob(job.id, (stored) => ({ ...stored, running: false }));
  const historyPath = schedulerRunHistoryPath(job.id);
  await fs.mkdir(path.dirname(historyPath), { recursive: true });
  const done = { id: 'done', jobId: job.id, status: 'completed', startedAt: '2026-12-01T00:00:00.000Z', completedAt: '2026-12-01T00:01:00.000Z' };
  await fs.writeFile(historyPath, JSON.stringify({ version: 1, runs: [{ id: 'orphan', jobId: job.id, status: 'running', startedAt: new Date().toISOString() }, done] }));

  await recoverInterruptedSchedulerRuns();
  const [orphan, terminal] = await listRunsForJob(job.id);
  assert.equal(orphan.status, 'failed');
  const closedAt = orphan.completedAt;
  assert.deepEqual(terminal, done, 'terminal rows are unchanged');

  await recoverInterruptedSchedulerRuns();
  assert.equal((await listRunsForJob(job.id))[0].completedAt, closedAt, 'closed once');
});

test('restarts keep a daily interval job on its last-run cadence', async () => {
  const job = await createJob({
    label: 'Daily digest',
    schedule: { kind: 'interval', value: '24h' },
    prompt: 'Summarize',
    modeId: 'build',
    channels: ['in_app'],
  });
  await mutateStoredJob(job.id, (stored) => ({
    ...stored,
    lastRunAt: '2026-06-14T09:00:00.000Z',
    nextRunAt: '2026-06-15T09:00:00.000Z',
  }));

  // Two restarts later the same day do not push the run back.
  await recomputeAllNextRuns(new Date('2026-06-14T12:00:00.000Z'));
  assert.equal((await getStoredJobById(job.id)).nextRunAt, '2026-06-15T09:00:00.000Z');
  await recomputeAllNextRuns(new Date('2026-06-14T23:00:00.000Z'));
  assert.equal((await getStoredJobById(job.id)).nextRunAt, '2026-06-15T09:00:00.000Z');

  // Quit across several due slots: those are skipped, the cadence holds.
  await recomputeAllNextRuns(new Date('2026-06-18T10:00:00.000Z'));
  assert.equal((await getStoredJobById(job.id)).nextRunAt, '2026-06-19T09:00:00.000Z');

  // A record an older build already pushed back returns to its cadence.
  await mutateStoredJob(job.id, (stored) => ({ ...stored, nextRunAt: '2026-06-19T22:00:00.000Z' }));
  await recomputeAllNextRuns(new Date('2026-06-18T23:00:00.000Z'));
  assert.equal((await getStoredJobById(job.id)).nextRunAt, '2026-06-19T09:00:00.000Z');
});

test('restarts leave paused interval jobs untouched', async () => {
  const job = await createJob({
    label: 'Paused',
    schedule: { kind: 'interval', value: '1h' },
    prompt: 'Summarize',
    modeId: 'build',
    channels: ['in_app'],
    enabled: false,
  });
  const before = (await getStoredJobById(job.id)).nextRunAt;
  await recomputeAllNextRuns(new Date(Date.now() + 10 * 3_600_000));
  assert.equal((await getStoredJobById(job.id)).nextRunAt, before);
});
