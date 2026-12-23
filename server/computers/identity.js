/**
 * This Minnow's permanent identity. The id never changes, so renaming the
 * computer or moving it to another address cannot make it look like a new one.
 * It stays out of backups: two computers restored from one backup must differ.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { getMinnowHome } from '../config/home.js';
import { getHostDisplayName } from '../remote/host-name.js';
import { writeFileAtomicSync } from '../runtime/atomic-file.js';

const { version } = createRequire(import.meta.url)('../../package.json');

/** Bumped when the messages computers exchange change incompatibly. */
export const COMPUTER_PROTOCOL = 1;
export const COMPUTER_ID_RE = /^[0-9a-f]{24}$/;

export function computersDir() {
  return path.join(getMinnowHome(), 'computers');
}

/** @type {{ file: string, id: string } | null} */
let cached = null;

/** @returns {string} */
export function getComputerId() {
  const file = path.join(computersDir(), 'identity.json');
  if (cached?.file === file) return cached.id;
  let id = '';
  try {
    id = JSON.parse(fs.readFileSync(file, 'utf8')).id;
  } catch (error) {
    // Only a missing file is a first run. An unreadable one must not become a second identity.
    if (/** @type {NodeJS.ErrnoException} */ (error).code !== 'ENOENT') throw error;
  }
  if (!COMPUTER_ID_RE.test(id)) {
    id = crypto.randomBytes(12).toString('hex');
    fs.mkdirSync(computersDir(), { recursive: true, mode: 0o700 });
    writeFileAtomicSync(file, `${JSON.stringify({ id }, null, 2)}\n`, { mode: 0o600 });
  }
  cached = { file, id };
  return id;
}

export function describeThisComputer() {
  return { id: getComputerId(), name: getHostDisplayName(), version, platform: process.platform, protocol: COMPUTER_PROTOCOL };
}
