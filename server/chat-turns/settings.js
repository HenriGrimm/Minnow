import { configureUnstartedChat, readChatModelBinding } from '../config/sessions-repo.js';
import { readConfigJson, updateConfigJson } from '../config/store.js';
import { reasoningFavoriteKey } from '../../src/models/cursor-variants.mjs';

const MODES = new Set(['general', 'build', 'plan', 'debug']);
const SEPARATOR = '\u001f';
const KEYS = new Set(['name', 'expectedName', 'pinned', 'archived', 'modelSelectValue', 'cliFastMode', 'modeId']);

function fault(status, message) { return Object.assign(new Error(message), { status }); }

function decodeSelection(value) {
  const at = value.indexOf(SEPARATOR);
  if (at <= 0) return { modelId: value };
  const providerId = value.slice(0, at).trim(), modelId = value.slice(at + 1).trim();
  if (!providerId || !modelId) throw fault(400, 'Select a model with its provider.');
  return { providerId, modelId };
}

/**
 * Apply a `configure` command to a saved chat that has not started, when no
 * window on this computer is open to do it. Mirrors the host view's handling in
 * src/chat/shared-chat-bridge.ts, including remembering the picked model.
 * @returns {Promise<Record<string, unknown>>} fields to show on every connected view
 */
export async function applyUnstartedChatSettings(chatId, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) || !Object.keys(patch).length ||
      Object.keys(patch).some(key => !KEYS.has(key))) throw fault(400, 'Invalid chat settings.');
  const change = {};
  if (patch.name !== undefined) {
    if (typeof patch.name !== 'string' || patch.name.length > 256) throw fault(400, 'Invalid chat name.');
    change.name = patch.name;
  }
  for (const key of ['pinned', 'archived']) if (patch[key] !== undefined) {
    if (typeof patch[key] !== 'boolean') throw fault(400, 'Invalid chat settings.');
    change[key] = patch[key];
  }
  if (patch.modeId !== undefined) {
    if (!MODES.has(patch.modeId)) throw fault(400, 'Invalid chat mode.');
    change.modeId = patch.modeId;
  }
  const picked = patch.modelSelectValue;
  if (picked !== undefined) {
    if (typeof picked !== 'string' || !picked.trim() || picked.length > 4096) throw fault(400, 'Invalid model.');
    const saved = await readConfigJson('model-reasoning-defaults.json');
    const effort = saved?.defaults?.[reasoningFavoriteKey(picked.trim())];
    change.selection = { ...decodeSelection(picked.trim()), reasoningEffort: typeof effort === 'string' ? effort : null };
  }
  if (patch.cliFastMode !== undefined) {
    const { enabled, modelKey } = patch.cliFastMode ?? {};
    if (typeof enabled !== 'boolean' || typeof modelKey !== 'string') throw fault(400, 'Invalid chat speed.');
    const binding = readChatModelBinding(chatId), target = decodeSelection(modelKey.trim());
    if (binding && (binding.providerId !== (target.providerId ?? '') || binding.modelId !== target.modelId)) {
      throw fault(409, 'The selected model changed before speed could be saved.');
    }
    change.cliFastMode = enabled;
  }
  const fields = configureUnstartedChat(chatId, change);
  if (!fields) throw fault(404, 'Chat not found.');
  if (picked !== undefined) {
    await updateConfigJson('default-model.json', previous => ({
      value: picked.trim(), revision: (Number(previous?.revision) || 0) + 1,
    }));
  }
  return fields;
}
