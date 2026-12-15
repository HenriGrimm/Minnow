/**
 * Folders the permission classifier expands in shell text (`%APPDATA%\…`,
 * `$XDG_CONFIG_HOME/…`), read from this process's environment so a credential
 * store under a moved folder is still recognised.
 */

const ENV_DIR_NAMES = ['APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR'];

export { ownListeningPorts } from '../network/ingress.js';

/** @param {NodeJS.ProcessEnv} [env] @returns {Record<string, string>} */
export function shellEnvDirs(env = process.env) {
  /** @type {Record<string, string>} */
  const dirs = {};
  for (const name of ENV_DIR_NAMES) {
    const value = env[name];
    if (typeof value === 'string' && value.trim()) dirs[name] = value.trim();
  }
  return dirs;
}
