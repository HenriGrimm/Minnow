/**
 * Scratch Minnow homes for tests.
 *
 * Homes go under MINNOW_QA_HOMES when it is set (a QA machine keeps them in one
 * place), else the OS temp folder. `useScratchHome` never deletes MINNOW_HOME
 * on restore: with no earlier value it leaves the scratch home set, so a late
 * async write from the code under test cannot land in the real ~/.minnow.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function scratchHomesRoot() {
  const root = process.env.MINNOW_QA_HOMES?.trim() || os.tmpdir();
  fs.mkdirSync(root, { recursive: true });
  return root;
}

/** @param {string} prefix */
export function makeScratchHome(prefix) {
  return fs.mkdtempSync(path.join(scratchHomesRoot(), prefix));
}

/**
 * Point MINNOW_HOME at a fresh scratch home.
 * @param {string} prefix
 * @returns {{ home: string, restore: () => void }}
 */
export function useScratchHome(prefix) {
  const prior = process.env.MINNOW_HOME;
  const home = makeScratchHome(prefix);
  process.env.MINNOW_HOME = home;
  return {
    home,
    restore() {
      if (prior !== undefined) process.env.MINNOW_HOME = prior;
    },
  };
}
