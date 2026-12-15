/**
 * Boot sweep for temp files that atomic writes left behind.
 *
 * A writer that crashes, or a rename Windows refuses (antivirus, the indexer),
 * strands its `*.tmp` beside the target. Nothing ever reads them again, but
 * they pile up and used to ride along in backups. The sweep runs once per boot
 * after this process owns the home (`writeHostLock`) and after a staged
 * restore was swapped in, and deletes a file only when every guard holds:
 *
 * - the name is one of the shapes Minnow's writers produce (`isAtomicTempName`):
 *   a bare `foo.tmp` is never touched;
 * - it is older than `minAgeMs` (24 h by default) and its mtime is not in the future;
 * - the writer pid in its name, when it has one, is not running;
 * - the file it was replacing still exists (otherwise the temp may be the only
 *   copy, so it is kept and reported);
 * - it lives in Minnow's own data: the Sandbox folders (user files), downloaded
 *   models, restore bookkeeping and dependency folders are never walked.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { getMinnowHome } from '../config/home.js';
import { BACKUP_CATEGORIES, PRE_RESTORE_DIRNAME, RESTORE_STAGING_DIRNAME } from '../backup/catalog.js';
import { parseAtomicTempName } from './atomic-file.js';

const DAY_MS = 24 * 60 * 60 * 1000;
/** Categories whose roots hold the user's own files or re-downloadable models. */
const SKIPPED_CATEGORIES = new Set(['sandbox', 'models']);
const SKIPPED_DIR_NAMES = new Set(['node_modules', '.git', '.venv', 'venv', '__pycache__', PRE_RESTORE_DIRNAME, RESTORE_STAGING_DIRNAME]);
const MAX_DEPTH = 12;
const MAX_ENTRIES = 200_000;

/** @param {number} pid */
export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists but belongs to someone else.
    return /** @type {NodeJS.ErrnoException} */ (error).code === 'EPERM';
  }
}

async function exists(filePath) {
  try {
    await fs.lstat(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {{
 *   home?: string,
 *   now?: number,
 *   minAgeMs?: number,
 *   isAlive?: (pid: number) => boolean,
 * }} [options]
 * @returns {Promise<{ removed: string[], kept: Array<{ path: string, reason: 'fresh' | 'live-writer' | 'target-missing' }>, bytes: number }>}
 */
export async function sweepStaleTempFiles(options = {}) {
  const home = options.home ?? getMinnowHome();
  const now = options.now ?? Date.now();
  const minAgeMs = options.minAgeMs ?? DAY_MS;
  const isAlive = options.isAlive ?? isProcessAlive;
  /** @type {string[]} */
  const removed = [];
  /** @type {Array<{ path: string, reason: 'fresh' | 'live-writer' | 'target-missing' }>} */
  const kept = [];
  let bytes = 0;
  let budget = MAX_ENTRIES;

  /** @param {string} dir @param {string} name */
  async function consider(dir, name) {
    const parsed = parseAtomicTempName(name);
    if (!parsed) return;
    const filePath = path.join(dir, name);
    let stat;
    try {
      stat = await fs.lstat(filePath);
    } catch {
      return;
    }
    if (!stat.isFile()) return;
    const rel = path.relative(home, filePath).replaceAll('\\', '/');
    const age = now - stat.mtimeMs;
    if (age < minAgeMs) {
      kept.push({ path: rel, reason: 'fresh' });
      return;
    }
    if (parsed.pid !== null && isAlive(parsed.pid)) {
      kept.push({ path: rel, reason: 'live-writer' });
      return;
    }
    const target = path.join(dir, parsed.target);
    const hiddenTarget = parsed.target.startsWith('.') ? path.join(dir, parsed.target.slice(1)) : null;
    if (!(await exists(target)) && !(hiddenTarget && await exists(hiddenTarget))) {
      kept.push({ path: rel, reason: 'target-missing' });
      return;
    }
    try {
      await fs.rm(filePath, { force: true });
      removed.push(rel);
      bytes += stat.size;
    } catch {
      /* left for the next boot */
    }
  }

  /** @param {string} dir @param {number} depth */
  async function walk(dir, depth) {
    if (depth > MAX_DEPTH || budget <= 0) return;
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (--budget <= 0) return;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (!SKIPPED_DIR_NAMES.has(entry.name)) await walk(path.join(dir, entry.name), depth + 1);
      } else if (entry.isFile()) {
        await consider(dir, entry.name);
      }
    }
  }

  // Temps of top-level files (config.json and friends) sit in the home itself.
  let top;
  try {
    top = await fs.readdir(home, { withFileTypes: true });
  } catch {
    return { removed, kept, bytes };
  }
  for (const entry of top) {
    if (entry.isFile()) await consider(home, entry.name);
  }
  for (const category of BACKUP_CATEGORIES) {
    if (SKIPPED_CATEGORIES.has(category.id)) continue;
    for (const root of category.roots) {
      const rootPath = path.join(home, ...root.path.split('/'));
      let stat;
      try {
        stat = await fs.lstat(rootPath);
      } catch {
        continue;
      }
      if (stat.isDirectory()) await walk(rootPath, 1);
    }
  }
  return { removed, kept, bytes };
}

/** Boot entry point: sweep, log one line, never throw. */
export async function sweepStaleTempFilesAtBoot() {
  try {
    const { removed, kept, bytes } = await sweepStaleTempFiles();
    if (removed.length) {
      console.log(`[home] Removed ${removed.length} abandoned temp file(s) (${Math.round(bytes / 1024)} KB).`);
    }
    const orphans = kept.filter((row) => row.reason === 'target-missing');
    if (orphans.length) {
      console.warn(`[home] Kept ${orphans.length} old temp file(s) whose target is missing; they may hold the only copy: ${orphans.slice(0, 5).map((row) => row.path).join(', ')}`);
    }
  } catch (error) {
    console.warn('[home] Temp file sweep failed:', error instanceof Error ? error.message : error);
  }
}
