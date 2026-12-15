/**
 * Where the Minnow home is: ~/.minnow, MINNOW_HOME, or a scratch folder for a
 * test process. Node built-ins only, so modules the headless runner bundles
 * (such as Fluid's projection) can find the home without pulling in the
 * config stores. `home.js` re-exports this and owns the cache reset.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Cached resolved home path for this process. */
let cachedHome = null;
const LEGACY_DIR_NAME = '.speedchat';
const HOME_DIR_NAME = '.minnow';

/** Scratch home for a test process that set no MINNOW_HOME; removed when it exits. */
let testFallbackHome = null;

/**
 * A process started by `node --test` (Node sets NODE_TEST_CONTEXT in every test
 * child) must never resolve the user's real ~/.minnow. Hundreds of test files
 * delete MINNOW_HOME in teardown, and any later write then lands in the live
 * profile: one such run recreated the real config.json from defaults, which
 * wiped the recent workspaces and every setting. Production never sets it.
 */
function resolveTestFallbackHome() {
  if (testFallbackHome) return testFallbackHome;
  testFallbackHome = path.join(os.tmpdir(), `minnow-test-unset-home-${process.pid}`);
  const dir = testFallbackHome;
  process.once('exit', () => {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* an open handle keeps it; temp is fine */ }
  });
  return dir;
}

/**
 * Canonical Minnow home directory.
 * Override with MINNOW_HOME (or legacy SPEEDCHAT_HOME) for tests; otherwise ~/.minnow.
 * A `node --test` process with no override gets a scratch folder instead.
 * Renames ~/.speedchat → ~/.minnow on first run when only the legacy folder exists.
 */
export function getMinnowHome() {
  if (cachedHome) return cachedHome;

  const override =
    (typeof process.env.MINNOW_HOME === 'string' && process.env.MINNOW_HOME.trim()) ||
    (typeof process.env.SPEEDCHAT_HOME === 'string' && process.env.SPEEDCHAT_HOME.trim());
  if (override) {
    cachedHome = path.resolve(override);
    return cachedHome;
  }

  if (process.env.NODE_TEST_CONTEXT) {
    cachedHome = resolveTestFallbackHome();
    return cachedHome;
  }

  const home = path.join(os.homedir(), HOME_DIR_NAME);
  const legacy = path.join(os.homedir(), LEGACY_DIR_NAME);
  if (!fs.existsSync(home) && fs.existsSync(legacy)) {
    try {
      fs.renameSync(legacy, home);
    } catch {
      cachedHome = legacy;
      return cachedHome;
    }
  }

  cachedHome = home;
  return cachedHome;
}

/** Forget the resolved home; `resetMinnowHomeCache` in home.js calls this. */
export function resetMinnowHomePathCache() {
  cachedHome = null;
}
