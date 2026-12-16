/**
 * What the old voice stack left behind: a Python runtime under
 * `~/.minnow/voice`, Whisper and Qwen models under `~/.minnow/models/voice`,
 * a speech cache under `~/.minnow/tts-cache`, and possibly a worker process
 * still listening from a previous run.
 *
 * Nothing here deletes anything on its own; Settings → Voice offers to.
 */

import { execFile } from 'node:child_process';
import fsp from 'node:fs/promises';
import { getLegacyVoicePaths } from './paths.js';
import { folderBytes } from './models.js';

/**
 * Stop a worker the old stack left running (Windows does not end it with the
 * server). Only a process that answers the old worker's health check on the
 * recorded port is stopped, so a reused pid is left alone.
 */
export async function stopLegacyWorker() {
  const { meta } = getLegacyVoicePaths();
  let record;
  try {
    record = JSON.parse(await fsp.readFile(meta, 'utf8'));
  } catch {
    return false;
  }
  const pid = Number(record?.pid);
  const port = Number(record?.port);
  if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(port) || port <= 0) return false;
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) });
    if (!response.ok) return false;
  } catch {
    return false;
  }
  await killTree(pid);
  return true;
}

/** @param {number} pid */
function killTree(pid) {
  return new Promise((resolve) => {
    if (process.platform === 'win32') {
      execFile('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true }, () => resolve(undefined));
      return;
    }
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ }
    }
    resolve(undefined);
  });
}

/** Bytes the old stack uses on disk; 0 when none of it is there. */
export async function measureLegacyVoice() {
  const paths = getLegacyVoicePaths();
  const [runtime, models, cache] = await Promise.all([
    folderBytes(paths.runtime),
    folderBytes(paths.models),
    folderBytes(paths.cache),
  ]);
  return { bytes: runtime + models + cache, runtime, models, cache };
}

/** Delete the old runtime, its models and its cache. */
export async function removeLegacyVoice() {
  await stopLegacyWorker().catch(() => false);
  const paths = getLegacyVoicePaths();
  for (const dir of [paths.runtime, paths.models, paths.cache]) {
    await fsp.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
  return measureLegacyVoice();
}
