import fs from 'node:fs';
import path from 'node:path';

/** True when `folder` is on disk now. A moved, deleted or unplugged one is not. */
export function isExistingFolder(folder: string): boolean {
  return fs.statSync(folder, { throwIfNoEntry: false })?.isDirectory() === true;
}

/**
 * The folder a cold boot should land in, read straight off `config.json`, or `''`
 * for the folder gate. The live workspace registry belongs to the backend process.
 *
 * A folder that is gone counts as none: opening it fails, and with no other window
 * that would stop Minnow from starting at all. The gate lists it with "Locate…".
 */
export function readPersistedDefaultWorkspace(homeDir: string): string {
  try {
    const raw = fs.readFileSync(path.join(homeDir, 'config.json'), 'utf8');
    const meta = JSON.parse(raw) as { workspace?: { path?: unknown; userChosen?: unknown } };
    const saved = meta?.workspace?.path;
    if (typeof saved !== 'string' || !saved.trim()) return '';
    if (meta.workspace?.userChosen === false) return '';
    const folder = path.resolve(saved.trim());
    return isExistingFolder(folder) ? folder : '';
  } catch {
    return '';
  }
}
