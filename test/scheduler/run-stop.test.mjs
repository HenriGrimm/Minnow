/**
 * How Automations hands a run its prompt and asks it to stop.
 *
 * The prompt travels as the first stdin line, never on the command line
 * (Windows caps that at 32,767 characters). Ending stdin asks the runner to
 * cancel its turn and exit; only a runner that ignores that is force-stopped,
 * and its turn is then stopped in Minnow. The runners here are real child
 * processes this test starts, standing in for `minnow run --control-stdin`.
 */

import assert from 'node:assert/strict';
import { spawn as realSpawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { resetMinnowHomeCache } from '../../server/config/home.js';
import { closeSessionsDb } from '../../server/config/sessions-db.js';
import { getLiveRun } from '../../server/scheduler/live-runs.js';
import { getActiveRunIdForJob, shutdownSchedulerRuns, startStoredJob, stopSchedulerRun } from '../../server/scheduler/runner.js';
import { createJob, getStoredJobById } from '../../server/scheduler/store.js';
import { useScratchHome } from '../helpers/scratch-home.mjs';

let scratch;
before(() => {
  scratch = useScratchHome('run-stop-');
  resetMinnowHomeCache();
});
after(async () => {
  closeSessionsDb();
  scratch.restore();
  resetMinnowHomeCache();
  fs.rmSync(scratch.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/**
 * A runner that records the prompt it read from its header and, when stdin
 * ends, cancels (writes an interrupted result) and exits 130 — unless it is
 * stubborn, in which case it never exits on its own.
 */
const RUNNER = `
const fs = require('node:fs');
const marker = process.env.FAKE_MARKER;
const out = process.argv[process.argv.indexOf('--json-out') + 1];
let buffer = '';
let header = null;
process.stdin.on('data', (chunk) => {
  if (header) return;
  buffer += chunk;
  const newline = buffer.indexOf('\\n');
  if (newline < 0) return;
  header = JSON.parse(buffer.slice(0, newline));
  fs.writeFileSync(marker + '.prompt', String(header.prompt.length));
});
process.stdin.on('end', () => {
  if (process.env.FAKE_MODE === 'stubborn') return;
  setTimeout(() => {
    fs.writeFileSync(out, JSON.stringify({ ok: false, exitCode: 130, error: 'Interrupted.' }));
    fs.writeFileSync(marker, 'cancelled');
    process.exit(130);
  }, 100);
});
setInterval(() => {}, 1000);
`;

let seq = 0;
function fakeRunner(mode = 'cooperative') {
  const marker = path.join(scratch.home, `runner-${++seq}`);
  const children = [];
  const spawn = (execPath, args, options) => {
    const child = realSpawn(execPath, ['-e', RUNNER, ...args.slice(1)], {
      ...options, env: { ...options.env, FAKE_MODE: mode, FAKE_MARKER: marker },
    });
    children.push(child);
    return child;
  };
  return {
    spawn,
    children,
    marker,
    read: (suffix = '') => { try { return fs.readFileSync(marker + suffix, 'utf8'); } catch { return null; } },
  };
}

async function until(predicate, ms = 15_000) {
  const deadline = Date.now() + ms;
  while (!(await predicate())) {
    assert.ok(Date.now() < deadline, 'condition did not settle');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

async function job(label, prompt = 'Say OK') {
  const created = await createJob({ label, prompt, schedule: { kind: 'manual' }, modeId: 'build', channels: ['in_app'] });
  return getStoredJobById(created.id);
}

test('a prompt as long as a saved prompt may be reaches the runner through stdin', async () => {
  const runner = fakeRunner();
  const stored = await job('Long prompt', 'p'.repeat(32_000));
  const admission = startStoredJob(stored, { spawn: runner.spawn, baseUrl: 'http://127.0.0.1:19487' });
  assert.equal(admission.started, true);
  await until(() => runner.read('.prompt') !== null || getActiveRunIdForJob(stored.id) === null);
  assert.equal(runner.read('.prompt'), '32000');
  assert.ok(runner.children[0].spawnargs.every((arg) => !arg.includes('ppppp')), 'the prompt is not on the command line');
  stopSchedulerRun(getActiveRunIdForJob(stored.id));
  await admission.completion;
});

test('Stop run shows Stopping and lets the runner cancel its own turn', async () => {
  const runner = fakeRunner();
  const stopped = [];
  const stored = await job('Stoppable');
  const admission = startStoredJob(stored, { spawn: runner.spawn, stopChatTurn: (input) => stopped.push(input) });
  const runId = getActiveRunIdForJob(stored.id);
  await until(() => runner.read('.prompt') !== null);
  assert.equal(getLiveRun(runId).stopping, undefined);
  assert.deepEqual(stopSchedulerRun(runId), { ok: true });
  assert.equal(getLiveRun(runId).stopping, true);
  const result = await admission.completion;
  assert.equal(result.status, 'cancelled');
  assert.equal(result.exitCode, 130, 'the runner exited on its own');
  assert.equal(runner.read(), 'cancelled');
  assert.deepEqual(stopped, [], 'a runner that cancelled needs no help');
});

test('a runner that ignores the stop is forced after the grace and its turn is stopped in Minnow', async () => {
  const runner = fakeRunner('stubborn');
  const stopped = [];
  const stored = await job('Stubborn');
  const admission = startStoredJob(stored, {
    spawn: runner.spawn, stopGraceMs: 300, stopChatTurn: async (input) => { stopped.push(input); },
  });
  const runId = getActiveRunIdForJob(stored.id);
  await until(() => runner.read('.prompt') !== null);
  stopSchedulerRun(runId);
  const result = await admission.completion;
  assert.equal(result.status, 'cancelled');
  assert.notEqual(result.exitCode, 130);
  assert.equal(runner.read(), null);
  assert.equal(stopped.length, 1);
  assert.equal(stopped[0].chatId, runId);
});

test('a run that times out gets the same chance to cancel its turn', async () => {
  const runner = fakeRunner();
  const stored = await job('Slow');
  const result = await startStoredJob(stored, { spawn: runner.spawn, timeoutMs: 1_500 }).completion;
  assert.equal(result.status, 'timeout');
  assert.equal(result.exitCode, 130, 'the runner exited on its own');
  assert.equal(runner.read(), 'cancelled');
});

test('quitting Minnow waits briefly for runs to cancel their turns', async () => {
  const runner = fakeRunner();
  const stored = await job('Interrupted by quit');
  const admission = startStoredJob(stored, { spawn: runner.spawn });
  await until(() => runner.read('.prompt') !== null);
  await shutdownSchedulerRuns();
  assert.equal(runner.read(), 'cancelled');
  await admission.completion;
});

test('Stop during preparation means the runner never starts (#1482)', async () => {
  const stored = await job('Stopped early');
  let spawned = 0;
  // If a regression spawns anyway, end its stdin so the run still settles and the assertion fails fast.
  const spawn = (...args) => { spawned++; const child = fakeRunner().spawn(...args); setTimeout(() => child.stdin.end(), 50); return child; };
  const admission = startStoredJob(stored, { spawn });
  const runId = getActiveRunIdForJob(stored.id);
  // Stop lands while the prompt, model and workspace are still being prepared.
  assert.deepEqual(stopSchedulerRun(runId), { ok: true });
  const result = await admission.completion;
  assert.equal(spawned, 0);
  assert.equal(result.status, 'cancelled');
  assert.equal(getActiveRunIdForJob(stored.id), null);
});
