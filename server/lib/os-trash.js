/**
 * Move files and folders to the operating system's trash instead of deleting
 * them, so a discarded untracked file can be recovered.
 *
 * - macOS: ~/.Trash (no Finder automation prompt).
 * - Windows: the Recycle Bin, through PowerShell and Microsoft.VisualBasic.
 * - Linux and other Unix: the freedesktop.org home trash
 *   ($XDG_DATA_HOME/Trash, files/ + info/*.trashinfo), so file managers can
 *   restore it.
 *
 * A path that cannot be trashed is never deleted instead: the error goes back
 * to the caller.
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runProcess } from '../process-runner.js';

/**
 * Trash folders for this platform, created on first use. MINNOW_TRASH_DIR
 * points every platform at a freedesktop-style trash there (tests use it so
 * they never touch the real trash).
 */
export function trashLocation({ platform = process.platform, home = os.homedir(), env = process.env } = {}) {
  const override = env.MINNOW_TRASH_DIR?.trim();
  if (override) return { files: path.join(override, 'files'), info: path.join(override, 'info') };
  if (platform === 'darwin') return { files: path.join(home, '.Trash'), info: null };
  if (platform === 'win32') return null;
  const data = env.XDG_DATA_HOME?.trim() || path.join(home, '.local', 'share');
  const root = path.join(data, 'Trash');
  return { files: path.join(root, 'files'), info: path.join(root, 'info') };
}

/** `name`, `name 2`, `name 3`… keeping the extension, until nothing has that name. */
async function freeName(dir, base, infoDir) {
  const ext = path.extname(base);
  const stem = ext && ext !== base ? base.slice(0, -ext.length) : base;
  for (let n = 1; n < 10_000; n++) {
    const name = n === 1 ? base : `${stem} ${n}${ext}`;
    const taken = await fs.lstat(path.join(dir, name)).then(() => true, () => false)
      || (infoDir ? await fs.lstat(path.join(infoDir, `${name}.trashinfo`)).then(() => true, () => false) : false);
    if (!taken) return name;
  }
  throw new Error(`Could not find a free name in the trash for ${base}`);
}

/** Local time as the trash spec wants it: YYYY-MM-DDThh:mm:ss. */
function trashDate(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

/**
 * Percent-encode a path for a .trashinfo `Path=` line, keeping separators as
 * `/` (a Windows path given MINNOW_TRASH_DIR is written the same way).
 */
function trashInfoPath(absolute) {
  return absolute.split(path.sep === '\\' ? /[\\/]/ : '/').map((part) => encodeURIComponent(part)).join('/');
}

/** Rename, or copy then remove when the trash is on another drive. */
async function moveAcross(from, to) {
  try {
    await fs.rename(from, to);
  } catch (error) {
    if (error?.code !== 'EXDEV') throw error;
    await fs.cp(from, to, { recursive: true, preserveTimestamps: true, verbatimSymlinks: true, errorOnExist: true, force: false });
    await fs.rm(from, { recursive: true, force: true });
  }
}

async function trashUnix(absolute, location, now) {
  await fs.mkdir(location.files, { recursive: true, mode: 0o700 });
  if (location.info) await fs.mkdir(location.info, { recursive: true, mode: 0o700 });
  const name = await freeName(location.files, path.basename(absolute), location.info);
  const infoFile = location.info ? path.join(location.info, `${name}.trashinfo`) : null;
  if (infoFile) {
    // The info file is written first and exclusively, as the spec asks, so two
    // trash operations cannot claim the same name.
    await fs.writeFile(infoFile, `[Trash Info]\nPath=${trashInfoPath(absolute)}\nDeletionDate=${trashDate(now)}\n`, { flag: 'wx' });
  }
  try {
    await moveAcross(absolute, path.join(location.files, name));
  } catch (error) {
    if (infoFile) await fs.rm(infoFile, { force: true });
    throw error;
  }
  return path.join(location.files, name);
}

const WINDOWS_SCRIPT = [
  'Add-Type -AssemblyName Microsoft.VisualBasic',
  '$p = $env:MINNOW_TRASH_PATH',
  "if (Test-Path -LiteralPath $p -PathType Container) { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteDirectory($p, 'OnlyErrorDialogs', 'SendToRecycleBin') }",
  "else { [Microsoft.VisualBasic.FileIO.FileSystem]::DeleteFile($p, 'OnlyErrorDialogs', 'SendToRecycleBin') }",
].join('; ');

async function trashWindows(absolute, run) {
  // The path travels in the environment, never in the script text.
  const result = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_SCRIPT], {
    env: { ...process.env, MINNOW_TRASH_PATH: absolute },
    timeout: 60_000,
  });
  if (result.code !== 0) throw new Error(`${result.stderr ?? ''}`.trim() || `Could not move ${absolute} to the Recycle Bin`);
  return null;
}

/**
 * Move each absolute path to the trash, in order. Stops at the first failure
 * and reports which paths were already moved.
 * @param {string[]} paths absolute paths
 * @param {{ platform?: string, home?: string, env?: NodeJS.ProcessEnv, run?: typeof runProcess, now?: Date }} [options]
 * @returns {Promise<{ ok: true, trashed: string[] } | { ok: false, trashed: string[], error: string }>}
 */
export async function moveToTrash(paths, options = {}) {
  const env = options.env ?? process.env;
  const location = trashLocation({ platform: options.platform, home: options.home, env });
  const trashed = [];
  for (const raw of paths) {
    const absolute = path.resolve(raw);
    try {
      await fs.lstat(absolute);
    } catch {
      continue; // Already gone: nothing to keep.
    }
    try {
      if (!location) await trashWindows(absolute, options.run ?? runProcess);
      else await trashUnix(absolute, location, options.now ?? new Date());
      trashed.push(absolute);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return { ok: false, trashed, error: `Could not move ${absolute} to the trash, so it was kept. ${reason}` };
    }
  }
  return { ok: true, trashed };
}
