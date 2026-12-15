/**
 * Record which process currently owns the Minnow home.
 *
 * One home has one host. Boot runs recovery that assumes it is alone: it marks
 * unowned executions as interrupted, reaps orphaned terminals and managed
 * servers, and swaps in staged restores. A second host on the same home (a dev
 * `node server.js` next to the installed app, say) would do all of that to the
 * live host's work. So `claimHostLock` refuses a home another live host owns.
 *
 * The lock is `run/host.json`, created exclusively. A record left by a dead
 * host is taken over; one whose pid is alive but whose heartbeat stopped is
 * watched for longer than a heartbeat before it is. Every takeover is re-read
 * before it is written and again after `HOST_CLAIM_SETTLE_MS`, so two hosts
 * starting together cannot both win.
 *
 * Ownership can also be lost after boot (another host judged this one dead
 * while the machine slept) or never written (a read-only home). Minnow still
 * runs then, but work that assumes it is alone — Automations — waits until
 * `ownsHome()` is true again; each heartbeat retries.
 *
 * `minnow restore` reads the same file to decide between applying a restore now
 * and leaving it for the next start.
 */

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { getMinnowHome } from '../config/home.js';

const FILE_NAME = 'host.json';
/** How often the owning host refreshes its record. */
export const HOST_HEARTBEAT_MS = 10_000;
/** A heartbeat record older than this belongs to a dead host, even if its pid was reused. */
export const HOST_STALE_MS = 45_000;
/** How long a stale record with a live pid is watched before it is taken over: more than one heartbeat. */
export const HOST_STALE_RECHECK_MS = 12_000;
/** A takeover is read back this long after it is written; a simultaneous claimer's write lands by then. */
export const HOST_CLAIM_SETTLE_MS = 250;

/** This process's boot. Run rows and running jobs are stamped with it. */
const BOOT_ID = randomUUID();
const STARTED_AT = new Date().toISOString();

function lockPath(home = getMinnowHome()) {
  return path.join(home, 'run', FILE_NAME);
}

export class HomeInUseError extends Error {
  /** @param {string} home @param {{ pid: number }} host */
  constructor(home, host) {
    super(`Another Minnow (pid ${host.pid}) is already using ${home}. Quit it first, `
      + 'or start this one with MINNOW_HOME pointing at a separate folder.');
    this.name = 'HomeInUseError';
    this.code = 'home_in_use';
    this.pid = host.pid;
  }
}

function defaultPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM means the process exists but belongs to someone else.
    return /** @type {NodeJS.ErrnoException} */ (err).code === 'EPERM';
  }
}

let pidAlive = defaultPidAlive;

/** Tests decide which pids are alive: Windows ignores a pid's low two bits, so a made-up pid can name a real process. */
export function setHostPidAliveForTests(check) {
  pidAlive = check ?? defaultPidAlive;
}

/** @type {{ claimed: boolean, owned: boolean, reason: null | 'home_in_use' | 'lock_unwritable', lockPath: string }} */
let ownership = { claimed: false, owned: false, reason: null, lockPath: '' };
/** @type {Set<(state: { owned: boolean, reason: string | null, lockPath: string }) => void>} */
const listeners = new Set();
let heartbeat = null;
let exitHookInstalled = false;
let beating = false;
let claimOptions = { settleMs: HOST_CLAIM_SETTLE_MS, staleRecheckMs: HOST_STALE_RECHECK_MS };

export function getHostBootId() {
  return BOOT_ID;
}

/**
 * Whether this process may do work that assumes it is the only host. A
 * process that never claimed the home (a test, a CLI tool) is not refused.
 */
export function ownsHome() {
  return !ownership.claimed || ownership.owned;
}

/** Why this process does not own its home, or null when it does. */
export function homeOwnershipProblem() {
  if (ownsHome()) return null;
  return { reason: ownership.reason ?? 'home_in_use', lockPath: ownership.lockPath };
}

/**
 * Called whenever this process loses or regains its home.
 * @param {(state: { owned: boolean, reason: string | null, lockPath: string }) => void} listener
 * @returns {() => void} unsubscribe
 */
export function onHomeOwnershipChange(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function setOwnership(owned, reason) {
  const changed = ownership.owned !== owned || ownership.reason !== reason;
  ownership = { ...ownership, claimed: true, owned, reason };
  if (!changed) return;
  if (!owned) {
    console.warn(reason === 'lock_unwritable'
      ? `[host] Cannot write ${ownership.lockPath}; Automations are paused until it can.`
      : '[host] Another Minnow took over this data folder; Automations are paused.');
  }
  const state = { owned, reason, lockPath: ownership.lockPath };
  for (const listener of listeners) {
    try { listener(state); } catch (error) { console.warn('[host] ownership listener failed:', error); }
  }
}

function recordText() {
  return `${JSON.stringify({
    pid: process.pid, ppid: process.ppid, bootId: BOOT_ID, startedAt: STARTED_AT, heartbeat: true,
  })}\n`;
}

/** @returns {{ raw: string, parsed: any, mtimeMs: number } | null} null when there is no record */
function readRecord(filePath) {
  let raw;
  let mtimeMs;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
    mtimeMs = fs.statSync(filePath).mtimeMs;
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') return null;
    throw err;
  }
  let parsed = null;
  try { parsed = JSON.parse(raw); } catch { /* Being written, or damaged. */ }
  return { raw, parsed, mtimeMs };
}

function sameRecord(a, b) {
  return a === b || Boolean(a && b && a.raw === b.raw && a.mtimeMs === b.mtimeMs);
}

function isOurs(record) {
  return record?.parsed?.pid === process.pid && record.parsed.bootId === BOOT_ID;
}

/**
 * @returns {'free' | 'ours' | 'live' | 'stale' | 'unreadable'}
 */
function judge(record, now = Date.now()) {
  if (!record) return 'free';
  if (!record.parsed || typeof record.parsed !== 'object') return 'unreadable';
  if (isOurs(record)) return 'ours';
  const pid = Number(record.parsed.pid);
  // Our own pid with another boot id is a record from a dead process that had it before.
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid || !pidAlive(pid)) return 'free';
  // A process sharing this one's parent (an Electron backend restarted by the
  // same shell) takes over: the parent stops the old one before replacing it.
  const ppid = Number(record.parsed.ppid);
  if (Number.isInteger(ppid) && ppid > 0 && ppid === process.ppid) return 'free';
  // Records written before heartbeats existed are judged by the pid alone, so
  // an older running build still keeps its home.
  if (record.parsed.heartbeat === true && now - record.mtimeMs > HOST_STALE_MS) return 'stale';
  return 'live';
}

function writeRecordAtomic(filePath) {
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, recordText(), 'utf8');
  fs.renameSync(tmp, filePath);
}

/**
 * Take the lock, or throw HomeInUseError when a live host holds it. Other
 * errors mean the lock cannot be written.
 * @returns {Promise<void>}
 */
async function acquire(filePath, { settleMs, staleRecheckMs }) {
  const home = path.dirname(path.dirname(filePath));
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  let last = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.writeFileSync(filePath, recordText(), { encoding: 'utf8', flag: 'wx' });
      return;
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'EEXIST') throw err;
    }
    const seen = readRecord(filePath);
    last = seen;
    const verdict = judge(seen);
    if (verdict === 'ours') return;
    if (verdict === 'live') throw new HomeInUseError(home, seen.parsed);
    if (verdict === 'unreadable' || verdict === 'stale') {
      // Unreadable: another host may be writing it right now. Stale with a
      // live pid: a reused pid, or a host whose heartbeat stalled (the machine
      // slept). A live host touches the record within one heartbeat.
      await delay(verdict === 'stale' ? staleRecheckMs : settleMs);
      if (!sameRecord(readRecord(filePath), seen)) continue;
    }
    // Take over, unless someone else did since it was judged.
    if (!sameRecord(readRecord(filePath), seen)) continue;
    writeRecordAtomic(filePath);
    await delay(settleMs);
    if (isOurs(readRecord(filePath))) return;
    // A simultaneous claimer's record replaced ours: judge it on the next pass.
  }
  throw new HomeInUseError(home, { pid: Number(last?.parsed?.pid) || 0 });
}

async function beat(filePath) {
  if (beating) return;
  beating = true;
  try {
    if (ownership.owned) {
      const current = readRecord(filePath);
      if (isOurs(current)) {
        const now = new Date();
        fs.utimesSync(filePath, now, now);
        return;
      }
      if (judge(current) !== 'free') {
        setOwnership(false, 'home_in_use');
        return;
      }
    }
    await acquire(filePath, claimOptions);
    setOwnership(true, null);
  } catch (err) {
    setOwnership(false, err instanceof HomeInUseError ? 'home_in_use' : 'lock_unwritable');
  } finally {
    beating = false;
  }
}

/**
 * Mark this process as the host of the current home until it exits.
 *
 * Throws `HomeInUseError` when another live host already owns it. A lock that
 * cannot be written does not stop boot: `ownsHome()` stays false, which pauses
 * Automations, and each heartbeat tries again.
 * @param {{ settleMs?: number, staleRecheckMs?: number, heartbeatMs?: number }} [options] shorter waits for tests
 */
export async function claimHostLock({
  settleMs = HOST_CLAIM_SETTLE_MS,
  staleRecheckMs = HOST_STALE_RECHECK_MS,
  heartbeatMs = HOST_HEARTBEAT_MS,
} = {}) {
  const filePath = lockPath();
  claimOptions = { settleMs, staleRecheckMs };
  ownership = { ...ownership, lockPath: filePath };
  try {
    await acquire(filePath, claimOptions);
    setOwnership(true, null);
  } catch (err) {
    if (err instanceof HomeInUseError) throw err;
    setOwnership(false, 'lock_unwritable');
  }
  if (!heartbeat) {
    heartbeat = setInterval(() => { void beat(filePath); }, heartbeatMs);
    heartbeat.unref?.();
  }
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.on('exit', () => {
      try { if (isOurs(readRecord(filePath))) fs.unlinkSync(filePath); }
      catch { /* already gone */ }
    });
  }
}

/** Stop heartbeats and forget the claim (tests). */
export function resetHostLockForTests() {
  if (heartbeat) clearInterval(heartbeat);
  heartbeat = null;
  ownership = { claimed: false, owned: false, reason: null, lockPath: '' };
  listeners.clear();
  pidAlive = defaultPidAlive;
}

/**
 * The live host of a home, or null when none is running.
 * @param {string} [home]
 * @param {{ now?: number }} [options]
 * @returns {{ pid: number, ppid: number | null, startedAt: string } | null}
 */
export function readLiveHost(home = getMinnowHome(), { now = Date.now() } = {}) {
  let record;
  try { record = readRecord(lockPath(home)); } catch { return null; }
  const parsed = record?.parsed;
  const pid = Number(parsed?.pid);
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return null;
  if (parsed.heartbeat === true && now - record.mtimeMs > HOST_STALE_MS) return null;
  if (!pidAlive(pid)) return null;
  const ppid = Number(parsed.ppid);
  return {
    pid,
    ppid: Number.isInteger(ppid) && ppid > 0 ? ppid : null,
    startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : '',
  };
}
