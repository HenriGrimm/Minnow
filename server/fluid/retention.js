/**
 * Fluid retention. Runs ~60 s after boot, then every 6 hours; never throws.
 *
 * - A clip that was never sent goes after 24 hours (a recording the user
 *   stopped and walked away from).
 * - A clip whose conversation no longer exists goes, sent or not. The chat
 *   delete path removes them at once; this catches anything it missed.
 * - Playback videos go after 30 days, then oldest first while `fluid/raw`
 *   holds more than 2 GB. Frames and storyboards stay: history keeps working.
 * - A raw video without a clip folder goes.
 *
 * When the sessions database cannot say whether a chat exists, nothing is
 * deleted on that account.
 */

import fsp from 'node:fs/promises';
import path from 'node:path';

import { clipDir, isClipId, rawRoot } from './paths.js';
import {
  deleteClip,
  fluidChatExists,
  listClipIds,
  readClipManifest,
  removeVideo,
} from './store.js';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

export const FLUID_RETENTION = Object.freeze({
  unsentMs: DAY,
  rawMaxAgeMs: 30 * DAY,
  rawMaxBytes: 2 * 1024 * 1024 * 1024,
  firstSweepMs: 60 * 1000,
  intervalMs: 6 * HOUR,
});

/**
 * @param {string} file
 * @returns {Promise<import('node:fs').Stats | null>}
 */
async function statOrNull(file) {
  try {
    return await fsp.stat(file);
  } catch {
    return null;
  }
}

/**
 * One retention pass.
 * @param {{ now?: number, chatExists?: (chatId: string) => Promise<boolean | null>, limits?: Partial<typeof FLUID_RETENTION> }} [options]
 * @returns {Promise<{ deletedClips: number, deletedVideos: number }>}
 */
export async function sweepFluidClips({ now = Date.now(), chatExists = fluidChatExists, limits = {} } = {}) {
  const policy = { ...FLUID_RETENTION, ...limits };
  let deletedClips = 0;
  let deletedVideos = 0;
  /** @type {Map<string, boolean | null>} */
  const chats = new Map();
  /** @param {string} chatId */
  const exists = async chatId => {
    if (!chats.has(chatId)) chats.set(chatId, await chatExists(chatId).catch(() => null));
    return chats.get(chatId);
  };

  /** Clips still recording: their videos are never pruned by size. */
  const live = new Set();
  const present = new Set();
  for (const clipId of await listClipIds()) {
    try {
      const manifest = await readClipManifest(clipId);
      if (!manifest) {
        // A folder without a readable manifest: a create that died half-way.
        const stats = await statOrNull(clipDir(clipId));
        if (stats && now - stats.mtimeMs > policy.unsentMs) {
          await deleteClip(clipId, { force: true });
          deletedClips += 1;
        } else {
          present.add(clipId);
        }
        continue;
      }
      const createdAt = Number.isFinite(manifest.createdAt) ? manifest.createdAt : 0;
      const unsentExpired = manifest.state !== 'sent' && now - createdAt > policy.unsentMs;
      const orphaned = (await exists(manifest.chatId)) === false;
      if (unsentExpired || orphaned) {
        await deleteClip(clipId, { force: true });
        deletedClips += 1;
        continue;
      }
      present.add(clipId);
      if (manifest.state === 'recording') live.add(clipId);
    } catch (error) {
      console.warn(`[fluid] retention skipped ${clipId}:`, error?.message ?? error);
    }
  }

  let entries = [];
  try {
    entries = await fsp.readdir(rawRoot(), { withFileTypes: true });
  } catch {
    return { deletedClips, deletedVideos };
  }
  /** @type {{ clipId: string, file: string, size: number, mtimeMs: number }[]} */
  const videos = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const file = path.join(rawRoot(), entry.name);
    const clipId = entry.name.endsWith('.webm') ? entry.name.slice(0, -5) : '';
    if (!isClipId(clipId) || !present.has(clipId)) {
      // A partial upload's temp file, or a video whose clip is gone.
      await fsp.rm(file, { force: true }).catch(() => {});
      if (isClipId(clipId)) deletedVideos += 1;
      continue;
    }
    const stats = await statOrNull(file);
    if (!stats) continue;
    if (now - stats.mtimeMs > policy.rawMaxAgeMs && !live.has(clipId)) {
      await removeVideo(clipId).catch(() => {});
      deletedVideos += 1;
      continue;
    }
    videos.push({ clipId, file, size: stats.size, mtimeMs: stats.mtimeMs });
  }

  let total = videos.reduce((sum, video) => sum + video.size, 0);
  videos.sort((a, b) => a.mtimeMs - b.mtimeMs || a.clipId.localeCompare(b.clipId));
  for (const video of videos) {
    if (total <= policy.rawMaxBytes) break;
    if (live.has(video.clipId)) continue;
    await removeVideo(video.clipId).catch(() => {});
    total -= video.size;
    deletedVideos += 1;
  }
  return { deletedClips, deletedVideos };
}

/** @type {{ first: ReturnType<typeof setTimeout> | null, every: ReturnType<typeof setInterval> | null } | null} */
let timers = null;
let sweeping = false;

async function sweepQuietly() {
  if (sweeping) return;
  sweeping = true;
  try {
    const result = await sweepFluidClips();
    if (result.deletedClips || result.deletedVideos) {
      console.log(`[fluid] retention removed ${result.deletedClips} recording(s) and ${result.deletedVideos} video(s)`);
    }
  } catch (error) {
    console.warn('[fluid] retention sweep failed:', error?.message ?? error);
  } finally {
    sweeping = false;
  }
}

/**
 * Start the sweep timers once per process. Timers are unref'd, so they never
 * keep the process alive. Returns a stop function.
 * @param {{ firstDelayMs?: number, intervalMs?: number }} [options]
 */
export function startFluidRetention({ firstDelayMs = FLUID_RETENTION.firstSweepMs, intervalMs = FLUID_RETENTION.intervalMs } = {}) {
  if (!timers) {
    const first = setTimeout(() => { void sweepQuietly(); }, firstDelayMs);
    const every = setInterval(() => { void sweepQuietly(); }, intervalMs);
    first.unref?.();
    every.unref?.();
    timers = { first, every };
  }
  return stopFluidRetention;
}

export function stopFluidRetention() {
  if (!timers) return;
  if (timers.first) clearTimeout(timers.first);
  if (timers.every) clearInterval(timers.every);
  timers = null;
}
