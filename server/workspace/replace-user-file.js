/**
 * Replace a user's file without ever leaving it half-written.
 *
 * The agent's file tools used to write in place (`fs.writeFile(path, 'w')`),
 * which truncates first: a full disk, a crash or a killed process mid-write
 * left the user's file empty or cut short. `replaceUserFile` writes a temp
 * beside the file, flushes it and renames it over the original, so the file
 * is always either the old or the new version.
 *
 * Some files must keep their identity, so they are still written in place
 * (and flushed): hard-linked files (a rename would split the link), files
 * owned by another user (a rename would take them over), read-only
 * files (the write fails as before instead of quietly replacing them), and
 * anything that is not a regular file. A symlink is followed: its target is
 * replaced and the link stays. When a rename keeps failing with a sharing
 * lock (Windows: the file is open in another program), the write falls back
 * to the old in-place write rather than failing the save.
 *
 * Accepted trade-offs of the rename path: on Windows the new file takes the
 * folder's inherited ACL (not an explicit ACL set on the old file), alternate
 * data streams are dropped and the creation time resets. Mode bits are kept.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { renameFileWithRetry } from '../runtime/atomic-file.js';

const SHARING_LOCK_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const STALE_TEMP_MS = 60 * 60 * 1000;

/** @param {string} base */
function tempPrefix(base) {
  return `.${base}.minnow-`;
}

/** @param {string} target */
function tempPathFor(target) {
  const dir = path.dirname(target);
  const base = path.basename(target);
  return path.join(dir, `${tempPrefix(base)}${process.pid}-${randomBytes(4).toString('hex')}.tmp`);
}

/** @param {import('node:fs').Stats} stat */
function mustWriteInPlace(stat) {
  if (!stat.isFile()) return 'not-regular';
  if (stat.nlink > 1) return 'hard-link';
  if ((stat.mode & 0o200) === 0) return 'read-only';
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) return 'owner';
  return null;
}

/**
 * @param {string} filePath
 * @param {string | Uint8Array} data
 * @param {string} flag
 * @param {number} [mode]
 */
async function writeAndFlush(filePath, data, flag, mode) {
  const handle = await fs.open(filePath, flag, mode);
  try {
    await handle.writeFile(data, typeof data === 'string' ? 'utf8' : undefined);
    await handle.sync();
  } finally {
    await handle.close();
  }
}

/**
 * Remove temps of this file that an earlier crashed write left behind.
 * @param {string} target
 */
async function removeStaleSiblings(target) {
  const dir = path.dirname(target);
  const prefix = tempPrefix(path.basename(target));
  let names;
  try {
    names = await fs.readdir(dir);
  } catch {
    return;
  }
  const now = Date.now();
  for (const name of names) {
    if (!name.startsWith(prefix) || !/^\d+-[0-9a-f]{8}\.tmp$/.test(name.slice(prefix.length))) continue;
    const sibling = path.join(dir, name);
    try {
      const stat = await fs.lstat(sibling);
      if (stat.isFile() && now - stat.mtimeMs > STALE_TEMP_MS) await fs.rm(sibling, { force: true });
    } catch {
      /* best effort */
    }
  }
}

/**
 * Write `data` to the user's file at `target`, replacing it atomically when
 * that is safe. A missing file is created (with `mode` when given).
 *
 * @param {string} target absolute path, already admitted by the caller
 * @param {string | Uint8Array} data
 * @param {{ mode?: number, rename?: (source: string, destination: string) => Promise<void> }} [options]
 * @returns {Promise<'created' | 'replaced' | 'in-place'>} how the file was written
 */
export async function replaceUserFile(target, data, options = {}) {
  let real;
  try {
    real = await fs.realpath(target);
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error;
    // New file (or a dangling link, which writeFile creates through as before).
    await writeAndFlush(target, data, 'w', options.mode);
    return 'created';
  }
  const stat = await fs.stat(real);
  if (mustWriteInPlace(stat)) {
    await writeAndFlush(real, data, 'w');
    return 'in-place';
  }

  const temp = tempPathFor(real);
  try {
    await writeAndFlush(temp, data, 'wx', stat.mode & 0o7777);
    // The process umask may have cleared bits the original had.
    await fs.chmod(temp, stat.mode & 0o7777).catch(() => {});
    if (typeof process.getgid === 'function' && stat.gid !== process.getgid()) {
      // Keep the file's group; if it cannot be kept, do not take the file over.
      try {
        await fs.chown(temp, stat.uid, stat.gid);
      } catch {
        await writeAndFlush(real, data, 'w');
        return 'in-place';
      }
    }
    try {
      await renameFileWithRetry(temp, real, options.rename ? { rename: options.rename } : {});
    } catch (error) {
      if (!SHARING_LOCK_CODES.has(/** @type {NodeJS.ErrnoException} */ (error).code ?? '')) throw error;
      // Another program holds the file open without sharing delete. The
      // in-place write is what saving did before; the temp is removed below.
      await writeAndFlush(real, data, 'w');
      return 'in-place';
    }
  } finally {
    await fs.rm(temp, { force: true }).catch(() => {});
  }
  await removeStaleSiblings(real);
  return 'replaced';
}
