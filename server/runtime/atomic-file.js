import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

/** Replace atomically despite brief Windows reader/scanner sharing locks. */
export async function renameFileWithRetry(source, destination, options = {}) {
  const rename = options.rename ?? fs.rename;
  const wait = options.wait ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
  for (let attempt = 1; attempt <= 10; attempt++) {
    try {
      await rename(source, destination);
      return;
    } catch (error) {
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(error?.code) || attempt === 10) throw error;
      // Never unlink the previous durable file to bypass a sharing violation.
      await wait(Math.min(250, 25 * 2 ** (attempt - 1)));
    }
  }
}

/** Marker every temp file from {@link writeFileAtomic} carries. */
export const ATOMIC_TEMP_MARKER = '.mntmp-';

/**
 * `<target>.mntmp-<pid>-<ms>-<hex>`: unique per call, and the pid and age let
 * the boot sweep tell an abandoned temp from a live writer's.
 * @param {string} target
 */
export function atomicTempPath(target) {
  return `${target}${ATOMIC_TEMP_MARKER}${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`;
}

/**
 * Write a file so readers see either the old or the new contents, never a
 * partial one: exclusive temp beside the target, flushed, renamed over it, and
 * removed whatever happens.
 *
 * @param {string} target
 * @param {string | Uint8Array} data
 * @param {{
 *   mode?: number,
 *   beforeRename?: (tempPath: string) => Promise<void>,
 *   rename?: (source: string, destination: string) => Promise<void>,
 * }} [options] `beforeRename` may verify the temp (throwing keeps the old file).
 */
export async function writeFileAtomic(target, data, options = {}) {
  await fs.mkdir(path.dirname(target), { recursive: true });
  const temp = atomicTempPath(target);
  try {
    const handle = await fs.open(temp, 'wx', options.mode ?? 0o666);
    try {
      await handle.writeFile(data, typeof data === 'string' ? 'utf8' : undefined);
      // Rename alone does not flush contents; a crash could leave a zero-filled file.
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (options.beforeRename) await options.beforeRename(temp);
    await renameFileWithRetry(temp, target, options.rename ? { rename: options.rename } : {});
  } finally {
    await fs.rm(temp, { force: true }).catch(() => {});
  }
}

/**
 * Synchronous {@link writeFileAtomic} for boot and worker code that cannot
 * await. Waits out a brief Windows sharing lock the same way.
 * @param {string} target
 * @param {string | Uint8Array} data
 * @param {{ mode?: number }} [options]
 */
export function writeFileAtomicSync(target, data, options = {}) {
  fsSync.mkdirSync(path.dirname(target), { recursive: true });
  const temp = atomicTempPath(target);
  try {
    const fd = fsSync.openSync(temp, 'wx', options.mode ?? 0o666);
    try {
      fsSync.writeFileSync(fd, data, typeof data === 'string' ? 'utf8' : undefined);
      fsSync.fsyncSync(fd);
    } finally {
      fsSync.closeSync(fd);
    }
    for (let attempt = 1; ; attempt++) {
      try {
        fsSync.renameSync(temp, target);
        break;
      } catch (error) {
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(error?.code) || attempt === 10) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(250, 25 * 2 ** (attempt - 1)));
      }
    }
  } finally {
    fsSync.rmSync(temp, { force: true });
  }
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

/**
 * Temp-name shapes Minnow's writers produce, newest first. Each carries a pid,
 * a millisecond timestamp, a UUID or a long random hex, so a user's own
 * `notes.tmp` never matches. `pid` is the capture group index of the writer's
 * pid when the shape has one.
 * @type {Array<{ pattern: RegExp, pid?: number }>}
 */
const ATOMIC_TEMP_SHAPES = [
  { pattern: /\.mntmp-(\d+)-\d+-[0-9a-f]+$/i, pid: 1 },
  { pattern: /\.tmp-(\d+)-\d{10,}$/, pid: 1 },
  { pattern: new RegExp(`\\.tmp-(\\d+)-${UUID}$`, 'i'), pid: 1 },
  { pattern: new RegExp(`\\.tmp-${UUID}$`, 'i') },
  { pattern: /\.(\d+)\.\d{10,}\.tmp$/, pid: 1 },
  { pattern: new RegExp(`\\.${UUID}(?:\\.bak)?\\.tmp$`, 'i') },
  { pattern: /\.(\d+)\.[0-9a-f]{12,}\.tmp$/i, pid: 1 },
];

/**
 * Match a temp-file name from an atomic write.
 * @param {string} name basename
 * @returns {{ target: string, pid: number | null } | null} the name it replaces
 */
export function parseAtomicTempName(name) {
  for (const { pattern, pid } of ATOMIC_TEMP_SHAPES) {
    const match = pattern.exec(name);
    if (!match || match.index === 0) continue;
    return {
      target: name.slice(0, match.index),
      pid: pid === undefined ? null : Number(match[pid]),
    };
  }
  return null;
}

/** @param {string} name basename */
export function isAtomicTempName(name) {
  return parseAtomicTempName(name) !== null;
}
