/**
 * Per-workspace dev-server UI settings (port + network bind), persisted in config.json.
 */

import { readConfigJson, updateConfigJson } from '../config/store.js';
import { mergeConfigMeta } from '../config/validators.js';
import { normalizeWorkspacePathKey } from '../workspace/root.js';
import path from 'node:path';

/** @typedef {'local' | 'lan'} DevServerNetwork */

/**
 * @typedef {object} DevServerSettings
 * @property {number} [port]
 * @property {DevServerNetwork} [network]
 */

/** Default workspace dev-server port (not Minnow's host port — see server/constants/minnow-port.js). */
const DEFAULT_PORT = 3000;
const DEFAULT_NETWORK = /** @type {DevServerNetwork} */ ('local');

/**
 * @param {unknown} value
 * @returns {DevServerNetwork}
 */
function coerceNetwork(value) {
  return value === 'lan' ? 'lan' : 'local';
}

/**
 * @param {unknown} value
 * @returns {number | undefined}
 */
function coercePort(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0 && value < 65536) {
    return Math.floor(value);
  }
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value.trim());
    if (Number.isFinite(n) && n > 0 && n < 65536) return Math.floor(n);
  }
  return undefined;
}

/**
 * @param {string} workspaceRoot
 */
function settingsKey(workspaceRoot) {
  return normalizeWorkspacePathKey(path.resolve(workspaceRoot));
}

/**
 * @param {Record<string, unknown>} row
 * @returns {DevServerSettings}
 */
function coerceSettingsRow(row) {
  /** @type {DevServerSettings} */
  const out = {};
  const port = coercePort(row.port);
  if (port != null) out.port = port;
  if (row.network != null) out.network = coerceNetwork(row.network);
  return out;
}

/**
 * @param {string} workspaceRoot
 * @returns {Promise<DevServerSettings>}
 */
export async function readDevServerSettings(workspaceRoot) {
  return settingsFromMeta((await readConfigJson('config.json')) ?? {}, settingsKey(workspaceRoot));
}

/**
 * @param {Record<string, any>} meta
 * @param {string} key
 * @returns {DevServerSettings}
 */
function settingsFromMeta(meta, key) {
  const ws =
    meta.workspace && typeof meta.workspace === 'object'
      ? /** @type {Record<string, unknown>} */ (meta.workspace)
      : null;
  const byPath =
    ws?.devServerSettingsByPath && typeof ws.devServerSettingsByPath === 'object'
      ? /** @type {Record<string, unknown>} */ (ws.devServerSettingsByPath)
      : null;
  const row = byPath?.[key];
  if (!row || typeof row !== 'object') {
    return { port: DEFAULT_PORT, network: DEFAULT_NETWORK };
  }
  const parsed = coerceSettingsRow(/** @type {Record<string, unknown>} */ (row));
  return {
    port: parsed.port ?? DEFAULT_PORT,
    network: parsed.network ?? DEFAULT_NETWORK,
  };
}

/**
 * @param {string} workspaceRoot
 * @param {Partial<DevServerSettings>} patch
 * @returns {Promise<DevServerSettings>}
 */
export async function writeDevServerSettings(workspaceRoot, patch) {
  const key = settingsKey(workspaceRoot);
  /** @type {DevServerSettings} */
  let next = { port: DEFAULT_PORT, network: DEFAULT_NETWORK };
  await updateConfigJson('config.json', (meta) => {
    const merged = withDevServerSettings(meta ?? {}, key, patch);
    next = merged.next;
    return merged.meta;
  });
  return next;
}

/**
 * @param {Record<string, any>} meta
 * @param {string} key
 * @param {Partial<DevServerSettings>} patch
 */
function withDevServerSettings(meta, key, patch) {
  const current = settingsFromMeta(meta, key);

  const next = {
    port: patch.port != null ? coercePort(patch.port) ?? current.port : current.port,
    network:
      patch.network != null ? coerceNetwork(patch.network) : current.network,
  };

  const existingWs =
    meta.workspace && typeof meta.workspace === 'object'
      ? { .../** @type {Record<string, unknown>} */ (meta.workspace) }
      : {};
  const byPath =
    existingWs.devServerSettingsByPath &&
    typeof existingWs.devServerSettingsByPath === 'object'
      ? { .../** @type {Record<string, unknown>} */ (existingWs.devServerSettingsByPath) }
      : {};

  byPath[key] = { port: next.port, network: next.network };
  existingWs.devServerSettingsByPath = byPath;

  const serversByPath =
    existingWs.devServersByPath && typeof existingWs.devServersByPath === 'object'
      ? { .../** @type {Record<string, unknown>} */ (existingWs.devServersByPath) }
      : {};
  const bucket = serversByPath[key];
  if (bucket && typeof bucket === 'object') {
    const servers = /** @type {Record<string, unknown>} */ (bucket).servers;
    if (Array.isArray(servers)) {
      serversByPath[key] = {
        servers: servers.map((row) => {
          if (!row || typeof row !== 'object') return row;
          const rec = /** @type {Record<string, unknown>} */ (row);
          if (rec.id === 'primary' || rec.source === 'startup.md') {
            return { ...rec, port: next.port, network: next.network };
          }
          return row;
        }),
      };
      existingWs.devServersByPath = serversByPath;
    }
  }

  const merged = mergeConfigMeta(meta, { workspace: existingWs });
  if (merged.workspace && typeof merged.workspace === 'object') {
    /** @type {Record<string, unknown>} */ (merged.workspace).devServerSettingsByPath =
      byPath;
    if (existingWs.devServersByPath) {
      /** @type {Record<string, unknown>} */ (merged.workspace).devServersByPath =
        existingWs.devServersByPath;
    }
  }
  return { meta: merged, next };
}

export { DEFAULT_PORT, DEFAULT_NETWORK, coercePort, coerceNetwork };
