/**
 * Record which process currently owns the Minnow home.
 *
 * One home has one host. Boot runs recovery that assumes it is alone: it marks
 * unowned executions as interrupted, reaps orphaned terminals and managed
 * servers, and swaps in staged restores. A second host on the same home (a dev
 * `node server.js` next to the installed app, say) would do all of that to the
 * live host's work. So `writeHostLock` refuses a home another live host owns.
 *
 * `minnow restore` reads the same file to decide between applying a restore now
 * and leaving it for the next start.
 */

import fs from 'node:fs';
import path from 'node:path';
import { getMinnowHome } from '../config/home.js';

const FILE_NAME = 'host.json';
/** How often the owning host refreshes its record. */
export const HOST_HEARTBEAT_MS = 10_000;
/** A heartbeat record older than this belongs to a dead host, even if its pid was reused. */
export const HOST_STALE_MS = 45_000;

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

let heartbeat = null;
let exitHookInstalled = false;

function writeRecord(filePath) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify({
    pid: process.pid, ppid: process.ppid, startedAt: new Date().toISOString(), heartbeat: true,
  })}\n`, 'utf8');
  fs.renameSync(tmp, filePath);
}

function ownsRecord(filePath) {
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8'))?.pid === process.pid; }
  catch { return false; }
}

/**
 * Mark this process as the host of the current home until it exits.
 * Throws `HomeInUseError` when another live host already owns it. A process
 * that shares this one's parent (an Electron backend restarted by the same
 * shell) takes over instead: the parent stops the old one before replacing it.
 */
export function writeHostLock() {
  const home = getMinnowHome();
  const filePath = lockPath(home);
  const live = readLiveHost(home);
  if (live && !(live.ppid && live.ppid === process.ppid)) throw new HomeInUseError(home, live);
  try {
    writeRecord(filePath);
  } catch {
    /* best effort — a missing lock only means the CLI applies eagerly */
    return;
  }
  if (!heartbeat) {
    heartbeat = setInterval(() => {
      try {
        if (!ownsRecord(filePath)) { clearInterval(heartbeat); heartbeat = null; return; }
        const now = new Date();
        fs.utimesSync(filePath, now, now);
      } catch { /* the next tick retries */ }
    }, HOST_HEARTBEAT_MS);
    heartbeat.unref?.();
  }
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on('exit', () => {
    try { if (ownsRecord(filePath)) fs.unlinkSync(filePath); }
    catch { /* already gone */ }
  });
}

/**
 * The live host of a home, or null when none is running.
 * @param {string} [home]
 * @param {{ now?: number }} [options]
 * @returns {{ pid: number, ppid: number | null, startedAt: string } | null}
 */
export function readLiveHost(home = getMinnowHome(), { now = Date.now() } = {}) {
  const filePath = lockPath(home);
  let parsed, stat;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    stat = fs.statSync(filePath);
  } catch {
    return null;
  }
  const pid = Number(parsed?.pid);
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return null;
  // Records written before heartbeats existed are judged by the pid alone, so
  // an older running build still keeps its home.
  if (parsed.heartbeat === true && now - stat.mtimeMs > HOST_STALE_MS) return null;
  try {
    process.kill(pid, 0);
  } catch (err) {
    // EPERM means the process exists but belongs to someone else.
    if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'EPERM') return null;
  }
  const ppid = Number(parsed.ppid);
  return {
    pid,
    ppid: Number.isInteger(ppid) && ppid > 0 ? ppid : null,
    startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : '',
  };
}
