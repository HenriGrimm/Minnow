/**
 * Quarantine and recovery records for a damaged sessions store.
 *
 * When `sessions.db` fails its integrity check, its files move into
 * `sessions/quarantine/<id>/` under their original names (`sessions.db`,
 * `sessions.db-wal`, `sessions.db-shm`) beside a `manifest.json` that says
 * when it was found, what the check reported, the file sizes and hashes, and
 * where the replacement came from (a snapshot, the legacy JSON copy, or
 * nothing). Backups leave the folder out (catalog `exclude`), and a restore
 * keeps it.
 *
 * The newest three quarantines are kept. An older one is deleted only once
 * the user has acknowledged it: the recovery notice stays up until dismissed,
 * and dismissing stamps `acknowledgedAt` into every open manifest.
 *
 * Pure filesystem code: no store imports, so the sessions DB module and its
 * maintenance worker can both use it.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sessionsDbPath, sessionsRootDir } from './sessions-paths.js';
import { writeFileAtomicSync } from '../runtime/atomic-file.js';

export const QUARANTINE_DIRNAME = 'quarantine';
export const QUARANTINE_KEEP = 3;
const MANIFEST = 'manifest.json';
const SIDE_SUFFIXES = ['', '-wal', '-shm'];

export function sessionsQuarantineDir() {
  return path.join(sessionsRootDir(), QUARANTINE_DIRNAME);
}

/** File-name-safe ISO stamp, sortable. */
function stamp(date) {
  return date.toISOString().replace(/[:.]/g, '-');
}

/** @param {string} filePath */
function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const chunk = Buffer.allocUnsafe(1024 * 1024);
    let read;
    while ((read = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) hash.update(chunk.subarray(0, read));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

/** @param {string} dir @param {object} manifest */
function writeManifest(dir, manifest) {
  writeFileAtomicSync(path.join(dir, MANIFEST), `${JSON.stringify(manifest, null, 2)}\n`);
}

/** @param {string} dir */
function readManifest(dir) {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(dir, MANIFEST), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Move the damaged store's files into a new quarantine folder. Restores the
 * originals if any move fails, so the caller never sees a half-moved store.
 * @param {{ quickCheck: string, detectedAt?: Date }} input
 * @returns {{ id: string, dir: string }}
 */
export function quarantineSessionsDbFiles(input) {
  const detectedAt = input.detectedAt ?? new Date();
  const root = sessionsQuarantineDir();
  fs.mkdirSync(root, { recursive: true });
  let id = stamp(detectedAt);
  for (let n = 2; fs.existsSync(path.join(root, id)); n++) id = `${stamp(detectedAt)}-${n}`;
  const dir = path.join(root, id);
  fs.mkdirSync(dir);
  const base = sessionsDbPath();
  const name = path.basename(base);
  const moved = [];
  try {
    // Sidecars first: a store without its WAL must never be left in place alone.
    for (const suffix of ['-shm', '-wal', '']) {
      const source = base + suffix;
      if (!fs.existsSync(source)) continue;
      fs.renameSync(source, path.join(dir, name + suffix));
      moved.push(suffix);
    }
  } catch (error) {
    for (const suffix of moved.reverse()) fs.renameSync(path.join(dir, name + suffix), base + suffix);
    fs.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  const files = [];
  for (const suffix of SIDE_SUFFIXES) {
    const filePath = path.join(dir, name + suffix);
    if (!fs.existsSync(filePath)) continue;
    let sha256 = null;
    try { sha256 = sha256File(filePath); } catch { /* recorded as unknown */ }
    files.push({ name: name + suffix, bytes: fs.statSync(filePath).size, sha256 });
  }
  writeManifest(dir, {
    version: 1,
    id,
    detectedAt: detectedAt.toISOString(),
    quickCheck: String(input.quickCheck).slice(0, 2000),
    files,
    source: 'pending',
    snapshotFile: null,
    snapshotTakenAt: null,
    acknowledgedAt: null,
  });
  return { id, dir };
}

/**
 * Record where the replacement store came from.
 * @param {string} id
 * @param {{ source: 'snapshot' | 'legacy-json' | 'empty', snapshotFile?: string | null, snapshotTakenAt?: string | null }} result
 */
export function finishQuarantineManifest(id, result) {
  const dir = path.join(sessionsQuarantineDir(), id);
  const manifest = readManifest(dir) ?? { version: 1, id };
  writeManifest(dir, {
    ...manifest,
    source: result.source,
    snapshotFile: result.snapshotFile ?? null,
    snapshotTakenAt: result.snapshotTakenAt ?? null,
  });
}

/** Quarantines, newest first. */
export function listSessionsQuarantines() {
  const root = sessionsQuarantineDir();
  let names;
  try {
    names = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name);
  } catch {
    return [];
  }
  return names.sort().reverse().map((id) => {
    const dir = path.join(root, id);
    return { id, dir, manifest: readManifest(dir) };
  });
}

/**
 * Stamp every open quarantine as acknowledged.
 * @param {Date} [at]
 * @returns {number} how many were stamped
 */
export function acknowledgeSessionsQuarantines(at = new Date()) {
  let count = 0;
  for (const { dir, manifest } of listSessionsQuarantines()) {
    if (!manifest || manifest.acknowledgedAt) continue;
    writeManifest(dir, { ...manifest, acknowledgedAt: at.toISOString() });
    count++;
  }
  return count;
}

/**
 * Keep the newest `keep` quarantines; delete older ones only when acknowledged.
 * @param {{ keep?: number, acknowledgedBefore?: string | null }} [options]
 *   `acknowledgedBefore`: the store's own acknowledgement time, which also
 *   covers quarantines found before it.
 * @returns {string[]} removed ids
 */
export function pruneSessionsQuarantines(options = {}) {
  const keep = options.keep ?? QUARANTINE_KEEP;
  const ackTime = options.acknowledgedBefore ? Date.parse(options.acknowledgedBefore) : NaN;
  const removed = [];
  for (const { id, dir, manifest } of listSessionsQuarantines().slice(keep)) {
    const detected = Date.parse(manifest?.detectedAt ?? '');
    const acknowledged = Boolean(manifest?.acknowledgedAt)
      || (Number.isFinite(ackTime) && Number.isFinite(detected) && detected <= ackTime);
    if (!acknowledged) continue;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      removed.push(id);
    } catch {
      /* retried next time */
    }
  }
  return removed;
}

/**
 * The text both the app and `minnow run` show.
 * @param {{ source: string, snapshotTakenAt?: string | null }} recovery
 * @param {number} [now]
 */
export function sessionsRecoveryMessage(recovery, now = Date.now()) {
  const taken = recovery.snapshotTakenAt ? Date.parse(recovery.snapshotTakenAt) : NaN;
  if ((recovery.source === 'snapshot' || recovery.source === 'legacy-json') && Number.isFinite(taken)) {
    return `Minnow found a problem with your chat history and restored it from a copy saved ${relativeTime(taken, now)}. Chats changed after that may be missing. The damaged file was kept.`;
  }
  return "Minnow found a problem with your chat history and couldn't restore it. The damaged file was kept.";
}

/** @param {number} then @param {number} now */
export function relativeTime(then, now = Date.now()) {
  const seconds = Math.max(0, Math.round((now - then) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'} ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days} day${days === 1 ? '' : 's'} ago`;
  const months = Math.round(days / 30);
  if (months < 12) return `${months} month${months === 1 ? '' : 's'} ago`;
  const years = Math.round(days / 365);
  return `${years} year${years === 1 ? '' : 's'} ago`;
}
