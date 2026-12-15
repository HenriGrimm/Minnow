/**
 * Scratch Minnow homes for tests.
 *
 * Homes go under MINNOW_QA_HOMES or MINNOW_TEST_HOME_ROOT when either is set (a
 * QA machine keeps them in one place), else the OS temp folder. `restore()`
 * never deletes MINNOW_HOME: it puts back an earlier value, and with none it
 * leaves the scratch home set, so a late async write from the code under test
 * cannot land in the real ~/.minnow.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resetMinnowHomeCache } from '../../server/config/home.js';

export function scratchHomesRoot() {
  const root = process.env.MINNOW_QA_HOMES?.trim() || process.env.MINNOW_TEST_HOME_ROOT?.trim() || os.tmpdir();
  fs.mkdirSync(root, { recursive: true });
  return root;
}

/** @param {string} prefix */
export function makeScratchHome(prefix) {
  return fs.mkdtempSync(path.join(scratchHomesRoot(), prefix.endsWith('-') ? prefix : `${prefix}-`));
}

/**
 * Point MINNOW_HOME at a fresh scratch home.
 * @param {string} prefix
 * @returns {{ home: string, dir: string, restore: () => void }}
 */
export function useScratchHome(prefix) {
  const hadPrevious = Object.hasOwn(process.env, 'MINNOW_HOME');
  const previous = process.env.MINNOW_HOME;
  const home = makeScratchHome(prefix);
  process.env.MINNOW_HOME = home;
  resetMinnowHomeCache();
  return {
    home,
    dir: home,
    restore() {
      if (hadPrevious) process.env.MINNOW_HOME = previous;
      resetMinnowHomeCache();
      try {
        fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // A file still open on Windows; the scratch folder is left behind.
      }
    },
  };
}
