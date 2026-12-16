/**
 * Environment for processes Minnow starts on a person's behalf: agent
 * commands, background runs and interactive terminals.
 *
 * Minnow's own process carries values that describe Minnow, not the project
 * the agent is working on. Passing them through makes a project's dev server
 * pick Minnow's port (`PORT`), makes an Electron app the agent builds start as
 * plain Node (`ELECTRON_RUN_AS_NODE`), and hands Minnow's internal switches to
 * the person's tools. VS Code documents the same split for its terminal
 * (`terminal.integrated.inheritEnv`).
 */

/** Exact keys that belong to the Minnow process. */
const MINNOW_OWNED_KEYS = [
  'PORT',
  'ELECTRON_RUN_AS_NODE',
  'ELECTRON_NO_ATTACH_CONSOLE',
  'ELECTRON_ENABLE_LOGGING',
];

/** MINNOW_* keys a child may keep: the CLI reads them to find the same home. */
const KEPT_MINNOW_KEYS = new Set(['MINNOW_HOME', 'MINNOW_WORKSPACE_ROOT']);

/**
 * @param {string} key
 * @returns {boolean}
 */
export function isMinnowOwnedEnvKey(key) {
  const upper = key.toUpperCase();
  if (MINNOW_OWNED_KEYS.includes(upper)) return true;
  return upper.startsWith('MINNOW_') && !KEPT_MINNOW_KEYS.has(upper);
}

/**
 * Copy `baseEnv` without the keys that describe Minnow itself.
 * Values in `overrides` always win, so a caller can still set PORT on purpose.
 *
 * @param {NodeJS.ProcessEnv | Record<string, string | undefined>} [baseEnv]
 * @param {...(Record<string, string | undefined> | null | undefined)} overrides
 * @returns {Record<string, string>}
 */
export function buildUserChildEnv(baseEnv = process.env, ...overrides) {
  /** @type {Record<string, string>} */
  const env = {};
  for (const [key, value] of Object.entries(baseEnv ?? {})) {
    if (typeof value !== 'string') continue;
    if (isMinnowOwnedEnvKey(key)) continue;
    env[key] = value;
  }
  for (const layer of overrides) {
    if (!layer || typeof layer !== 'object') continue;
    for (const [key, value] of Object.entries(layer)) {
      if (typeof value === 'string') env[key] = value;
    }
  }
  return env;
}
