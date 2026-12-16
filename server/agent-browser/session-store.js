/**
 * What an agent's browser leaves behind when its run ends: cookies,
 * localStorage per origin, and the open tabs. Saved encrypted under
 * `~/.minnow/agent-browser/sessions/<chat>/<agent>.json` so the next run of the
 * same chat can pick up where it left off.
 *
 * It is a cache. A file that cannot be read or decrypted is treated as
 * missing, the directory is never backed up, and it is pruned by age and size.
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { getMinnowHome } from '../config/home-path.js';
import { decryptSecretPayload, encryptSecretPayload } from '../security/secret-box.js';
import { writeFileAtomic } from '../runtime/atomic-file.js';

export const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
export const SESSION_DIR_MAX_BYTES = 200 * 1024 * 1024;
const STATE_VERSION = 1;

/**
 * @typedef {object} SavedTab
 * @property {string} id
 * @property {string} url
 * @property {string} title
 * @typedef {object} SavedBrowserState
 * @property {number} version
 * @property {number} savedAt
 * @property {any[]} cookies
 * @property {Record<string, Array<[string, string]>>} localStorage origin → entries
 * @property {SavedTab[]} tabs
 * @property {string | null} current
 * @property {number} nextTab
 */

export function agentBrowserHome() {
  return path.join(getMinnowHome(), 'agent-browser');
}

export function sessionsRoot() {
  return path.join(agentBrowserHome(), 'sessions');
}

/** File-name-safe, collision-free name for an id. */
function safeName(value) {
  const text = String(value ?? '');
  const readable = text.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 60);
  const digest = crypto.createHash('sha256').update(text).digest('hex').slice(0, 10);
  return `${readable || 'x'}-${digest}`;
}

/** @param {string} chatId */
function chatDir(chatId) {
  return path.join(sessionsRoot(), safeName(chatId));
}

/** @param {string} chatId @param {string} agent */
function statePath(chatId, agent) {
  return path.join(chatDir(chatId), `${safeName(agent)}.json`);
}

/**
 * @param {string} chatId @param {string} agent
 * @returns {Promise<SavedBrowserState | null>}
 */
export async function loadBrowserState(chatId, agent) {
  try {
    const box = JSON.parse(await fs.readFile(statePath(chatId, agent), 'utf8'));
    const state = JSON.parse(await decryptSecretPayload(box));
    if (state?.version !== STATE_VERSION) return null;
    if (Date.now() - Number(state.savedAt) > SESSION_TTL_MS) return null;
    return {
      version: STATE_VERSION,
      savedAt: Number(state.savedAt),
      cookies: Array.isArray(state.cookies) ? state.cookies : [],
      localStorage: state.localStorage && typeof state.localStorage === 'object' ? state.localStorage : {},
      tabs: Array.isArray(state.tabs) ? state.tabs.filter((tab) => tab && typeof tab.id === 'string' && typeof tab.url === 'string') : [],
      current: typeof state.current === 'string' ? state.current : null,
      nextTab: Number.isInteger(state.nextTab) && state.nextTab > 0 ? state.nextTab : 1,
    };
  } catch {
    return null;
  }
}

/**
 * @param {string} chatId @param {string} agent
 * @param {Omit<SavedBrowserState, 'version' | 'savedAt'>} state
 */
export async function saveBrowserState(chatId, agent, state) {
  const file = statePath(chatId, agent);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const box = await encryptSecretPayload(JSON.stringify({ ...state, version: STATE_VERSION, savedAt: Date.now() }));
  await writeFileAtomic(file, JSON.stringify(box));
}

/** @param {string} chatId @param {string} agent */
export async function deleteBrowserState(chatId, agent) {
  await fs.rm(statePath(chatId, agent), { force: true });
}

/** Forget every saved browser of a chat (the chat was deleted). */
export async function deleteChatBrowserStates(chatId) {
  await fs.rm(chatDir(chatId), { recursive: true, force: true });
}

/**
 * Drop states past their TTL, then the oldest until the directory fits.
 * @returns {Promise<number>} files removed
 */
export async function pruneBrowserStates({ ttlMs = SESSION_TTL_MS, maxBytes = SESSION_DIR_MAX_BYTES } = {}) {
  let removed = 0;
  /** @type {Array<{ file: string, mtimeMs: number, size: number }>} */
  const files = [];
  let chats = [];
  try {
    chats = await fs.readdir(sessionsRoot(), { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const chat of chats) {
    if (!chat.isDirectory()) continue;
    const dir = path.join(sessionsRoot(), chat.name);
    let entries = [];
    try { entries = await fs.readdir(dir); } catch { continue; }
    for (const name of entries) {
      const file = path.join(dir, name);
      try {
        const stat = await fs.stat(file);
        if (Date.now() - stat.mtimeMs > ttlMs) {
          await fs.rm(file, { force: true });
          removed += 1;
        } else {
          files.push({ file, mtimeMs: stat.mtimeMs, size: stat.size });
        }
      } catch {
      }
    }
    if (!(await fs.readdir(dir).catch(() => ['keep'])).length) await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
  let total = files.reduce((sum, row) => sum + row.size, 0);
  for (const row of files.sort((a, b) => a.mtimeMs - b.mtimeMs)) {
    if (total <= maxBytes) break;
    await fs.rm(row.file, { force: true }).catch(() => {});
    total -= row.size;
    removed += 1;
  }
  return removed;
}
