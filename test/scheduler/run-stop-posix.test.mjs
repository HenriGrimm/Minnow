/**
 * POSIX force-stop of an Automations run: SIGTERM to the run's process group,
 * then SIGKILL to the group when it outlasts the term grace. The logic tests
 * inject the platform and kill function so they also run on Windows; the
 * real-process test only runs where process groups exist.
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { forceStopRunGroup } from '../../server/scheduler/runner.js';

function recorder({ failWith } = {}) {
  const calls = [];
  const kill = (pid, signal) => {
    calls.push([pid, signal]);
    if (failWith && failWith(pid, signal)) throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
  };
  return { calls, kill };
}

test('SIGTERMs the group, then SIGKILLs it when the leader outlasts the term grace', async () => {
  const { calls, kill } = recorder();
  const never = new Promise(() => {});
  await forceStopRunGroup({ pid: 4242 }, { platform: 'linux', kill, closed: never, termGraceMs: 30 });
  assert.deepEqual(calls, [[-4242, 'SIGTERM'], [-4242, 'SIGKILL']]);
});

test('a leader that exits on SIGTERM with no survivors is not killed again', async () => {
  const { calls, kill } = recorder({ failWith: (_pid, signal) => signal === 0 });
  await forceStopRunGroup({ pid: 4242 }, { platform: 'darwin', kill, closed: Promise.resolve(), termGraceMs: 5_000 });
  assert.deepEqual(calls, [[-4242, 'SIGTERM'], [-4242, 0]]);
});

test('descendants that outlive the leader are still SIGKILLed', async () => {
  const { calls, kill } = recorder();
  await forceStopRunGroup({ pid: 4242 }, { platform: 'linux', kill, closed: Promise.resolve(), termGraceMs: 5_000 });
  assert.deepEqual(calls, [[-4242, 'SIGTERM'], [-4242, 0], [-4242, 'SIGKILL']]);
});

test('ESRCH on the group falls back to the leader and never throws', async () => {
  const { kill } = recorder({ failWith: () => true });
  const own = [];
  await forceStopRunGroup({ pid: 4242, kill: (signal) => own.push(signal) }, { platform: 'linux', kill, closed: new Promise(() => {}), termGraceMs: 20 });
  assert.deepEqual(own, ['SIGTERM', 'SIGKILL']);
});

test('does nothing on Windows or without a pid', async () => {
  const { calls, kill } = recorder();
  await forceStopRunGroup({ pid: 4242 }, { platform: 'win32', kill });
  await forceStopRunGroup({}, { platform: 'linux', kill });
  assert.deepEqual(calls, []);
});

test('a real run that ignores SIGTERM dies with its descendants', { skip: process.platform === 'win32' }, async () => {
  const marker = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'run-group-')), 'grandchild.pid');
  // Leader and grandchild both ignore SIGTERM, so only SIGKILL ends them.
  const script = `
    const { spawn } = require('node:child_process');
    process.on('SIGTERM', () => {});
    const g = spawn(process.execPath, ['-e', "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)"], { stdio: 'ignore' });
    require('node:fs').writeFileSync(${JSON.stringify(marker)}, String(g.pid));
    setInterval(() => {}, 1000);
  `;
  const child = spawn(process.execPath, ['-e', script], { stdio: 'ignore', detached: true });
  const closed = new Promise((resolve) => child.on('close', resolve));
  const deadline = Date.now() + 10_000;
  while (!fs.existsSync(marker) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
  const grandchild = Number(fs.readFileSync(marker, 'utf8'));
  assert.ok(grandchild > 0);
  await forceStopRunGroup(child, { closed, termGraceMs: 300 });
  await closed;
  const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const gone = Date.now() + 5_000;
  while (alive(grandchild) && Date.now() < gone) await new Promise((r) => setTimeout(r, 20));
  assert.equal(alive(grandchild), false, 'the leader\'s own child was killed with the group');
});
