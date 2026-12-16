/**
 * Installs the pinned speech models (see catalog.js).
 *
 * One download at a time. Each file downloads to a `.part` file that a later
 * attempt resumes with an HTTP range, is checked against its SHA-256, and an
 * archive is unpacked into a work folder that becomes the model folder with one
 * rename. A model counts as installed only when its marker file and every file
 * at its pinned size are there, so an interrupted install is never used.
 */

import { EventEmitter } from 'node:events';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import bz2 from 'unbzip2-stream';
import * as tar from 'tar';
import { assertFreeSpace } from '../runtime/disk-space.js';
import { SPEECH_MODELS, downloadBytes, getSpeechModel, installedBytes } from './catalog.js';
import { getSpeechModelsRoot, getSpeechStagingRoot, speechModelDir } from './paths.js';

const MARKER = '.installed.json';
const STALL_MS = 60_000;
const DISK_MARGIN_BYTES = 64 * 1024 * 1024;
const PROGRESS_EVERY_MS = 250;

/**
 * @typedef {'missing' | 'queued' | 'downloading' | 'unpacking' | 'installed' | 'paused' | 'error'} ModelPhase
 * @typedef {{ phase: ModelPhase, received: number, total: number, error: string | null }} ModelProgress
 */

/** Emits `change` whenever a model's phase or progress moves. */
export const modelEvents = new EventEmitter();
modelEvents.setMaxListeners(50);

/** @type {Map<string, ModelProgress>} */
const progress = new Map();
/** @type {Map<string, boolean>} */
const installedCache = new Map();
/** @type {{ id: string, resolve: () => void, reject: (error: Error) => void }[]} */
const queue = [];
/** @type {{ id: string, controller: AbortController } | null} */
let active = null;
let lastEmit = 0;
let emitTimer = null;

function emitChange(force = false) {
  const now = Date.now();
  if (force || now - lastEmit >= PROGRESS_EVERY_MS) {
    lastEmit = now;
    if (emitTimer) { clearTimeout(emitTimer); emitTimer = null; }
    modelEvents.emit('change');
    return;
  }
  if (!emitTimer) {
    emitTimer = setTimeout(() => { emitTimer = null; lastEmit = Date.now(); modelEvents.emit('change'); }, PROGRESS_EVERY_MS);
    emitTimer.unref?.();
  }
}

/** @param {string} id @param {Partial<ModelProgress>} patch @param {boolean} [force] */
function setProgress(id, patch, force = true) {
  const current = progress.get(id) ?? { phase: 'missing', received: 0, total: 0, error: null };
  progress.set(id, { ...current, ...patch });
  emitChange(force);
}

/** True when every file of the model is on disk at its pinned size. */
export function isModelInstalled(id) {
  const cached = installedCache.get(id);
  if (cached !== undefined) return cached;
  const model = getSpeechModel(id);
  let ok = false;
  if (model) {
    const dir = speechModelDir(id);
    try {
      const marker = JSON.parse(fs.readFileSync(path.join(dir, MARKER), 'utf8'));
      ok = marker?.id === id && model.files.every((file) => {
        try {
          return fs.statSync(path.join(dir, file.name)).size === file.bytes;
        } catch {
          return false;
        }
      });
    } catch {
      ok = false;
    }
  }
  installedCache.set(id, ok);
  return ok;
}

/** Absolute paths of an installed model's files, by file name. */
export function modelFilePaths(id) {
  const model = getSpeechModel(id);
  if (!model) throw new Error(`Unknown speech model: ${id}`);
  const dir = speechModelDir(id);
  /** @type {Record<string, string>} */
  const out = {};
  for (const file of model.files) out[file.name] = path.join(dir, file.name);
  return out;
}

/** @param {string} id @returns {ModelProgress} */
export function getModelProgress(id) {
  if (isModelInstalled(id)) return { phase: 'installed', received: 0, total: 0, error: null };
  return progress.get(id) ?? { phase: 'missing', received: 0, total: 0, error: null };
}

/** Status of every catalog model, for the settings page and the push feed. */
export function listModelStatus() {
  return Object.values(SPEECH_MODELS).map((model) => ({
    id: model.id,
    kind: model.kind,
    label: model.label,
    detail: model.detail,
    licence: model.licence,
    attribution: model.attribution,
    downloadBytes: downloadBytes(model),
    diskBytes: installedBytes(model),
    ...getModelProgress(model.id),
  }));
}

/** True while a download runs or waits. */
export function isDownloading() {
  return active !== null || queue.length > 0;
}

/**
 * Install models that are missing. Resolves when all of them are installed;
 * rejects with the first failure. Already queued models are not queued twice.
 * @param {string[]} ids
 */
export function ensureModels(ids) {
  return Promise.all(ids.map((id) => ensureModel(id)));
}

/** @type {Map<string, Promise<void>>} */
const pending = new Map();

/** @param {string} id */
export function ensureModel(id) {
  if (!getSpeechModel(id)) return Promise.reject(new Error(`Unknown speech model: ${id}`));
  if (isModelInstalled(id)) return Promise.resolve();
  const existing = pending.get(id);
  if (existing) return existing;
  const promise = new Promise((resolve, reject) => {
    queue.push({ id, resolve, reject });
  });
  pending.set(id, promise);
  promise.then(() => pending.delete(id), () => pending.delete(id));
  const current = progress.get(id);
  setProgress(id, { phase: 'queued', error: null, received: current?.received ?? 0, total: current?.total || downloadBytes(getSpeechModel(id)) });
  void pump();
  return promise;
}

async function pump() {
  if (active) return;
  const next = queue.shift();
  if (!next) return;
  const controller = new AbortController();
  active = { id: next.id, controller };
  try {
    await installModel(next.id, controller.signal);
    installedCache.delete(next.id);
    setProgress(next.id, { phase: 'installed', error: null });
    next.resolve();
  } catch (error) {
    const aborted = controller.signal.aborted;
    const message = aborted ? 'Paused' : error instanceof Error ? error.message : String(error);
    setProgress(next.id, { phase: aborted ? 'paused' : 'error', error: aborted ? null : message });
    const code = aborted ? 'paused' : error?.code === 'insufficient_disk_space' ? 'insufficient_disk_space' : 'download-failed';
    next.reject(Object.assign(new Error(message), { code }));
  } finally {
    active = null;
    void pump();
  }
}

/** Stop the running download and drop the queue. Partial files stay for the next attempt. */
export function pauseDownloads() {
  const waiting = queue.splice(0);
  for (const item of waiting) {
    setProgress(item.id, { phase: 'paused', error: null });
    item.reject(Object.assign(new Error('Paused'), { code: 'paused' }));
  }
  active?.controller.abort();
}

/**
 * Delete installed models (all of them when `ids` is empty) and any partial
 * downloads. The caller must have stopped the engine: Windows cannot delete a
 * model file the engine has open.
 * @param {string[]} [ids]
 */
export async function removeModels(ids = []) {
  pauseDownloads();
  const targets = ids.length ? ids : Object.keys(SPEECH_MODELS);
  for (const id of targets) {
    await fsp.rm(speechModelDir(id), { recursive: true, force: true, maxRetries: 3 });
    installedCache.delete(id);
    progress.delete(id);
  }
  if (!ids.length) await fsp.rm(getSpeechStagingRoot(), { recursive: true, force: true, maxRetries: 3 });
  emitChange(true);
}

/** Bytes used by installed models and partial downloads. */
export async function speechModelsDiskBytes() {
  return folderBytes(getSpeechModelsRoot());
}

/** @param {string} dir */
export async function folderBytes(dir) {
  let total = 0;
  /** @param {string} current */
  const walk = async (current) => {
    let entries;
    try {
      entries = await fsp.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) {
        try {
          total += (await fsp.stat(full)).size;
        } catch { /* gone */ }
      }
    }
  };
  await walk(dir);
  return total;
}

// ── Install ─────────────────────────────────────────────────────────────────

/** @param {string} id @param {AbortSignal} signal */
async function installModel(id, signal) {
  const model = getSpeechModel(id);
  if (!model) throw new Error(`Unknown speech model: ${id}`);
  const staging = getSpeechStagingRoot();
  await fsp.mkdir(staging, { recursive: true });
  await assertFreeSpace({
    dir: staging,
    shownDir: getSpeechModelsRoot(),
    needBytes: downloadBytes(model) + (model.archive ? installedBytes(model) : 0) + DISK_MARGIN_BYTES,
    subject: `The ${model.label.toLowerCase()} model`,
    place: 'the drive with your voice models',
  });

  const total = downloadBytes(model);
  const work = path.join(staging, `${id}.work`);
  setProgress(id, { phase: 'downloading', received: 0, total, error: null });

  if (model.archive) {
    const archivePath = path.join(staging, `${id}.tar.bz2`);
    await downloadFile({
      urls: model.archive.urls,
      dest: archivePath,
      bytes: model.archive.bytes,
      sha256: model.archive.sha256,
      signal,
      onBytes: (received) => setProgress(id, { received }, false),
    });
    setProgress(id, { phase: 'unpacking', received: total });
    await fsp.rm(work, { recursive: true, force: true });
    await fsp.mkdir(work, { recursive: true });
    // Entries read `./<root>/<file>`; only the model files are written, then moved up.
    const root = model.archive.root;
    const wanted = new Set(model.files.map((file) => `${root}/${file.name}`));
    const raw = path.join(work, '.archive');
    await fsp.mkdir(raw, { recursive: true });
    await pipeline(
      fs.createReadStream(archivePath),
      bz2(),
      tar.x({ cwd: raw, filter: (entryPath) => wanted.has(entryPath.replace(/^(\.\/)+/, '')) }),
      { signal },
    );
    for (const file of model.files) {
      await fsp.rename(path.join(raw, root, file.name), path.join(work, file.name)).catch(() => {});
    }
    await fsp.rm(raw, { recursive: true, force: true });
    await assertFileSizes(work, model);
    await fsp.rm(archivePath, { force: true });
  } else {
    await fsp.mkdir(work, { recursive: true });
    let done = 0;
    for (const file of model.files) {
      const dest = path.join(work, file.name);
      await downloadFile({
        urls: file.urls ?? [],
        dest,
        bytes: file.bytes,
        sha256: file.sha256 ?? '',
        signal,
        onBytes: (received) => setProgress(id, { received: done + received }, false),
      });
      done += file.bytes;
    }
    setProgress(id, { phase: 'unpacking', received: total });
  }

  await fsp.writeFile(path.join(work, MARKER), JSON.stringify({ id, installedAt: new Date().toISOString() }));
  const dest = speechModelDir(id);
  await fsp.rm(dest, { recursive: true, force: true, maxRetries: 3 });
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  await fsp.rename(work, dest);
}

/** @param {string} dir @param {import('./catalog.js').SpeechModel} model */
async function assertFileSizes(dir, model) {
  for (const file of model.files) {
    const stat = await fsp.stat(path.join(dir, file.name)).catch(() => null);
    if (!stat || stat.size !== file.bytes) {
      throw new Error(`The downloaded ${model.label.toLowerCase()} model is incomplete (${file.name}).`);
    }
  }
}

/** @param {number} bytes */
export function formatMb(bytes) {
  return `${Math.max(1, Math.round(bytes / 1_000_000))} MB`;
}

/**
 * Download one file, resuming a `.part` left by an earlier attempt, and check
 * its hash. Each URL is tried in turn; a stall of a minute counts as a failure.
 * @param {{ urls: string[], dest: string, bytes: number, sha256: string, signal: AbortSignal, onBytes: (received: number) => void }} options
 */
export async function downloadFile({ urls, dest, bytes, sha256, signal, onBytes }) {
  if (await fileMatches(dest, bytes, sha256)) {
    onBytes(bytes);
    return;
  }
  const part = `${dest}.part`;
  let lastError = new Error('No download address');
  for (const url of urls) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (signal.aborted) throw new Error('Paused');
      try {
        await fetchToFile(url, part, bytes, signal, onBytes);
        if (sha256 && (await hashFile(part)) !== sha256) {
          await fsp.rm(part, { force: true });
          throw new Error('The downloaded file did not match its checksum.');
        }
        await fsp.rename(part, dest);
        return;
      } catch (error) {
        if (signal.aborted) throw error;
        lastError = error instanceof Error ? error : new Error(String(error));
      }
    }
  }
  throw new Error(`Could not download voice models: ${lastError.message}`);
}

/** @param {string} file @param {number} bytes @param {string} sha256 */
async function fileMatches(file, bytes, sha256) {
  const stat = await fsp.stat(file).catch(() => null);
  if (!stat || stat.size !== bytes) return false;
  return !sha256 || (await hashFile(file)) === sha256;
}

/** @param {string} file */
export async function hashFile(file) {
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(file), hash);
  return hash.digest('hex');
}

/**
 * @param {string} url @param {string} part @param {number} bytes
 * @param {AbortSignal} signal @param {(received: number) => void} onBytes
 */
async function fetchToFile(url, part, bytes, signal, onBytes) {
  let start = (await fsp.stat(part).catch(() => null))?.size ?? 0;
  if (start > bytes) {
    await fsp.rm(part, { force: true });
    start = 0;
  }
  if (start === bytes) {
    onBytes(bytes);
    return;
  }
  const stall = new AbortController();
  const combined = AbortSignal.any([signal, stall.signal]);
  let stallTimer = setTimeout(() => stall.abort(), STALL_MS);
  const resetStall = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => stall.abort(), STALL_MS);
  };
  try {
    const response = await fetch(url, {
      headers: start ? { Range: `bytes=${start}-` } : {},
      redirect: 'follow',
      signal: combined,
    });
    if (response.status === 416) {
      await fsp.rm(part, { force: true });
      throw new Error('The server refused to resume the download');
    }
    if (!response.ok || !response.body) throw new Error(`The server answered ${response.status}`);
    if (start && response.status !== 206) start = 0;
    let received = start;
    onBytes(received);
    const counter = new Transform({
      transform(chunk, _encoding, callback) {
        received += chunk.length;
        resetStall();
        onBytes(received);
        callback(null, chunk);
      },
    });
    await pipeline(
      Readable.fromWeb(/** @type {any} */ (response.body)),
      counter,
      fs.createWriteStream(part, { flags: start ? 'a' : 'w' }),
      { signal: combined },
    );
    if (received !== bytes) throw new Error(`The download ended early (${received} of ${bytes} bytes)`);
  } catch (error) {
    if (stall.signal.aborted && !signal.aborted) throw new Error('The download stalled');
    throw error;
  } finally {
    clearTimeout(stallTimer);
  }
}

/** Test hook: forget cached install checks and progress. */
export function resetModelStateForTests() {
  installedCache.clear();
  progress.clear();
  pending.clear();
  queue.splice(0);
  active = null;
}
