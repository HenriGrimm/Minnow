/**
 * The host lease: which Minnow may do the work that assumes it is alone with
 * its data folder (Automations, recovery). Which pids are alive is decided by
 * the test (setHostPidAliveForTests), never by a made-up pid's real state.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, afterEach, before, test } from 'node:test';
import { resetMinnowHomeCache } from '../../server/config/home.js';
import { closeSessionsDb } from '../../server/config/sessions-db.js';
import {
  claimHostLock,
  getHostBootId,
  homeOwnershipProblem,
  onHomeOwnershipChange,
  ownsHome,
  resetHostLockForTests,
  setHostPidAliveForTests,
} from '../../server/runtime/host-lock.js';
import { recoverInterruptedSchedulerRuns, startJobNow } from '../../server/scheduler/runner.js';
import { createJob, getStoredJobById, mutateStoredJob } from '../../server/scheduler/store.js';
import { runSchedulerTick } from '../../server/scheduler/tick.js';
import { makeScratchHome } from '../helpers/scratch-home.mjs';

/** Another Minnow's pid. Its liveness comes only from the override below. */
const OTHER_PID = process.pid + 1_000_000;
const priorHome = process.env.MINNOW_HOME;
let root;

before(() => { root = makeScratchHome('host-lease-'); });
afterEach(() => {
  resetHostLockForTests();
  closeSessionsDb();
});
after(() => {
  if (priorHome !== undefined) process.env.MINNOW_HOME = priorHome;
  resetMinnowHomeCache();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

let homes = 0;
function freshHome() {
  const home = path.join(root, `home-${++homes}`);
  fs.mkdirSync(path.join(home, 'run'), { recursive: true });
  process.env.MINNOW_HOME = home;
  resetMinnowHomeCache();
  return path.join(home, 'run', 'host.json');
}

function writeOther(file, { ageMs = 0 } = {}) {
  fs.writeFileSync(file, JSON.stringify({ pid: OTHER_PID, ppid: OTHER_PID + 1, bootId: 'other-boot', heartbeat: true }));
  if (ageMs) {
    const at = new Date(Date.now() - ageMs);
    fs.utimesSync(file, at, at);
  }
}

const readRecord = (file) => JSON.parse(fs.readFileSync(file, 'utf8'));
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test('a stale record whose owner is alive is watched first: a heartbeat in that time keeps the home with it', async () => {
  const file = freshHome();
  setHostPidAliveForTests((pid) => pid === OTHER_PID);
  writeOther(file, { ageMs: 120_000 });
  const claiming = claimHostLock({ settleMs: 20, staleRecheckMs: 400 });
  await sleep(100);
  const now = new Date();
  fs.utimesSync(file, now, now);
  await assert.rejects(claiming, { code: 'home_in_use' });
  assert.equal(readRecord(file).pid, OTHER_PID);
});

test('a stale record nobody refreshes is taken over after the watch', async () => {
  const file = freshHome();
  setHostPidAliveForTests((pid) => pid === OTHER_PID);
  writeOther(file, { ageMs: 120_000 });
  await claimHostLock({ settleMs: 20, staleRecheckMs: 100 });
  assert.equal(ownsHome(), true);
  assert.equal(readRecord(file).bootId, getHostBootId());
});

test('losing the home pauses Automations until a heartbeat takes it back', async () => {
  const file = freshHome();
  let alive = false;
  setHostPidAliveForTests((pid) => alive && pid === OTHER_PID);
  await claimHostLock({ settleMs: 20, staleRecheckMs: 100, heartbeatMs: 40 });
  const changes = [];
  onHomeOwnershipChange((state) => changes.push(state.owned));
  const job = await createJob({ label: 'Digest', prompt: 'Say OK', schedule: { kind: 'manual' }, modeId: 'build', channels: ['in_app'] });

  // Another Minnow judged this one dead and took the folder over.
  alive = true;
  writeOther(file);
  for (let i = 0; i < 100 && ownsHome(); i++) await sleep(20);
  assert.equal(ownsHome(), false);
  assert.deepEqual(homeOwnershipProblem(), { reason: 'home_in_use', lockPath: file });
  assert.deepEqual(await runSchedulerTick(), { dispatched: 0, skipped: 'home_not_owned' });
  assert.deepEqual(await startJobNow(job.id), { started: false, reason: 'home_not_owned' });

  // It quit: the next heartbeat claims the folder again.
  alive = false;
  for (let i = 0; i < 100 && !ownsHome(); i++) await sleep(20);
  assert.equal(ownsHome(), true);
  assert.equal(readRecord(file).bootId, getHostBootId());
  assert.deepEqual(changes, [false, true]);
});

test('a lock that cannot be written pauses Automations instead of stopping Minnow', async () => {
  const file = freshHome();
  // A file where the run folder should be: nothing can be written inside it.
  fs.rmSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(path.dirname(file), '');
  await claimHostLock({ settleMs: 20, staleRecheckMs: 100 });
  assert.equal(ownsHome(), false);
  assert.equal(homeOwnershipProblem()?.reason, 'lock_unwritable');
  assert.deepEqual(await runSchedulerTick(), { dispatched: 0, skipped: 'home_not_owned' });
});

test('recovery reaps runs another boot left running, not this boot\'s own', async () => {
  freshHome();
  await claimHostLock({ settleMs: 20, staleRecheckMs: 100 });
  const ours = await createJob({ label: 'Ours', prompt: 'Say OK', schedule: { kind: 'manual' }, modeId: 'build', channels: ['in_app'] });
  const theirs = await createJob({ label: 'Theirs', prompt: 'Say OK', schedule: { kind: 'manual' }, modeId: 'build', channels: ['in_app'] });
  await mutateStoredJob(ours.id, (job) => ({ ...job, running: true, runHost: getHostBootId() }));
  await mutateStoredJob(theirs.id, (job) => ({ ...job, running: true, runHost: 'an-earlier-boot' }));
  assert.deepEqual(await recoverInterruptedSchedulerRuns(), [theirs.id]);
  assert.equal((await getStoredJobById(ours.id)).running, true);
  assert.equal((await getStoredJobById(theirs.id)).running, false);
});
