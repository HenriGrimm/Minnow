import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// A file URL, not a path: on Windows `import('C:\\…')` rejects with ERR_UNSUPPORTED_ESM_URL_SCHEME.
const lockModule = new URL('../../server/runtime/host-lock.js', import.meta.url).href;

function scratchHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'minnow-host-lock-'));
  fs.mkdirSync(path.join(home, 'run'));
  return home;
}

// Windows ignores a pid's low two bits, so a constant fake pid can alias a
// real process; probe for one that is actually gone.
function deadPid() {
  for (let pid = 999_999; pid > 4; pid -= 4) {
    try { process.kill(pid, 0); } catch (err) { if (err.code === 'ESRCH') return pid; }
  }
  throw new Error('no unused pid found');
}

function claim(home) {
  // Short waits: a stale record with a live pid is otherwise watched for 12 s.
  const script = `import(${JSON.stringify(lockModule)}).then(async m => { try { await m.claimHostLock({ settleMs: 20, staleRecheckMs: 200 }); console.log('ok'); } catch (e) { console.log(e.code); } })`;
  return spawnSync(process.execPath, ['-e', script], { env: { ...process.env, MINNOW_HOME: home }, encoding: 'utf8' }).stdout.trim();
}

test('a second host is refused while another live process owns the home', async () => {
  const home = scratchHome();
  // A live process from another parent owns the home (legacy record, no heartbeat).
  const owner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true });
  try {
    fs.writeFileSync(path.join(home, 'run', 'host.json'), JSON.stringify({ pid: owner.pid, startedAt: '' }));
    assert.equal(claim(home), 'home_in_use');
  } finally { owner.kill(); }
});

test('a dead or stale owner does not block boot', async () => {
  const home = scratchHome();
  const file = path.join(home, 'run', 'host.json');
  fs.writeFileSync(file, JSON.stringify({ pid: deadPid(), startedAt: '' }));
  assert.equal(claim(home), 'ok');
  // A heartbeat record whose pid is alive but whose heartbeat stopped (pid reuse).
  fs.writeFileSync(file, JSON.stringify({ pid: process.pid, ppid: 1, heartbeat: true }));
  const old = new Date(Date.now() - 120_000);
  fs.utimesSync(file, old, old);
  assert.equal(claim(home), 'ok');
});

test('the owner releases the home on exit', () => {
  const home = scratchHome();
  assert.equal(claim(home), 'ok');
  assert.equal(fs.existsSync(path.join(home, 'run', 'host.json')), false);
});
