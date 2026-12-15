/**
 * Models app config slice from config.json → models.*
 */

import { readConfigJson } from '../config/store.js';

/**
 * Read models settings (HF token, custom model dirs) from config.json.
 * @returns {Promise<{ hfToken?: string, modelDirs?: string[] }>}
 */
export async function getModelsConfig() {
  const config = (await readConfigJson('config.json')) ?? {};
  const models =
    config.models && typeof config.models === 'object'
      ? /** @type {Record<string, unknown>} */ (config.models)
      : {};
  return models;
}

/**
 * Persist models settings into config.json (merge into existing models object).
 * Changing modelDirs also drops the 30s library scan cache.
 * @param {Record<string, unknown>} patch
 */
export async function patchModelsConfig(patch) {
  const { updateConfigJson } = await import('../config/store.js');
  const config = await updateConfigJson('config.json', (current) => {
    const next = current ?? {};
    const prev =
      next.models && typeof next.models === 'object'
        ? /** @type {Record<string, unknown>} */ (next.models)
        : {};
    next.models = { ...prev, ...patch };
    return next;
  });
  if (Object.prototype.hasOwnProperty.call(patch, 'modelDirs')) {
    const { invalidateCachedModelsCache } = await import('./cached.js');
    invalidateCachedModelsCache();
  }
  return config.models;
}
