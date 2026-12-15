/**
 * Free disk space, read the way a write will actually find it.
 *
 * `statfs().bavail` is what this user may write. `bfree` also counts blocks the
 * filesystem keeps back for root (5% on ext4), so a check against it passes and
 * the write then fails with ENOSPC. On Windows the two are equal and already
 * honour per-user quotas.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { formatBytes } from '../../src/lib/format-bytes.mjs';

/** Nearest folder at or above `target` that exists, so a not-yet-created destination can be measured. */
async function existingAncestor(target) {
  let dir = path.resolve(target);
  for (;;) {
    try {
      const stat = await fs.stat(dir);
      return stat.isDirectory() ? dir : path.dirname(dir);
    } catch {
      const parent = path.dirname(dir);
      if (parent === dir) return null;
      dir = parent;
    }
  }
}

/**
 * Bytes this user can still write on the volume holding `target`.
 * @param {string} target File or folder; need not exist yet.
 * @returns {Promise<number | null>} null when the volume cannot be measured.
 */
export async function freeBytesAt(target) {
  const dir = await existingAncestor(target);
  if (!dir) return null;
  try {
    const stats = await fs.statfs(dir);
    const free = Number(stats.bavail) * Number(stats.bsize);
    return Number.isFinite(free) && free >= 0 ? free : null;
  } catch {
    return null;
  }
}

/**
 * Identifier of the volume holding `target` (the volume serial number on
 * Windows), for adding up what several writes need from one drive.
 * @param {string} target
 * @returns {Promise<number | null>}
 */
export async function volumeOf(target) {
  const dir = await existingAncestor(target);
  if (!dir) return null;
  try {
    return (await fs.stat(dir)).dev;
  } catch {
    return null;
  }
}

/** `formatBytes`, but an empty drive reads `0 B` rather than a dash. */
export function sizeLabel(bytes) {
  return bytes > 0 ? formatBytes(bytes) : '0 B';
}

/** A write needs more space than the volume has left. */
export class DiskSpaceError extends Error {
  /**
   * @param {{ subject: string, place: string, dir: string, needBytes: number, freeBytes: number }} details
   */
  constructor({ subject, place, dir, needBytes, freeBytes }) {
    const free = Math.max(0, freeBytes);
    super(`${subject} needs ${sizeLabel(needBytes)}, but only ${sizeLabel(free)} is free on ${place} (${dir}). `
      + `Free up ${sizeLabel(needBytes - free)}, then try again.`);
    this.name = 'DiskSpaceError';
    this.code = 'insufficient_disk_space';
    this.needBytes = needBytes;
    this.freeBytes = freeBytes;
    this.dir = dir;
  }
}

/**
 * Throw a `DiskSpaceError` unless `needBytes` fit beside what is already
 * promised to other writes on the same volume. An unmeasurable volume passes:
 * the write itself still reports a full disk.
 * @param {{ dir: string, shownDir?: string, needBytes: number, reservedBytes?: number, subject: string, place: string }} input
 *   `dir` is measured; `shownDir` (default `dir`) is the folder the message names.
 */
export async function assertFreeSpace({ dir, shownDir = dir, needBytes, reservedBytes = 0, subject, place }) {
  const free = await freeBytesAt(dir);
  if (free == null) return;
  const available = free - Math.max(0, reservedBytes);
  if (available < needBytes) {
    throw new DiskSpaceError({ subject, place, dir: shownDir, needBytes, freeBytes: available });
  }
}

/** The write failed because the volume (or this user's quota) is full. */
export function isDiskFullError(error) {
  const code = /** @type {NodeJS.ErrnoException} */ (error)?.code;
  return code === 'ENOSPC' || code === 'EDQUOT';
}
