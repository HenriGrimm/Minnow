import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { withModelArtifactAccess } from './artifact-access.js';
import { getModelsConfig } from './models-config.js';
import {
  downloadHfFile,
  downloadHfSnapshot,
  fetchRemoteSize,
  listRepoFilesRecursive,
  MLX_SNAPSHOT_EXCLUDE,
  pickGgufFilenames,
  validateRepoFilePath,
} from './hf-client.js';
import { isProjector, matchingProjector } from './gguf-projector.js';
import { expandSplitGgufFilenames } from './split-gguf.js';
import { isMlxSupported, MLX_UNSUPPORTED_MESSAGE } from '../servers/mlx-lm.js';
import { getDownloadsIndexPath, getModelsRoot, repoDownloadDir } from './paths.js';
import { validateJobId, validateRepoId } from './validate.js';
import { invalidateCachedModelsCache } from './cached.js';
import { assertFreeSpace, freeBytesAt, isDiskFullError, sizeLabel, volumeOf } from '../runtime/disk-space.js';
import { writeFileAtomic } from '../runtime/atomic-file.js';
import { planDownload, settleAcceleration } from './download-plan.js';
import { discardPartialAssistant, ensureAssistant } from './splash/assistants.js';
import { installSplash } from './splash/runtime.js';

const MIN_FREE_BYTES = 500 * 1024 * 1024;

const DOWNLOAD_PROGRESS_EMIT_MS = 200;

const MAX_CONCURRENT_DOWNLOADS = 2;

const SPEED_EWMA_ALPHA = 0.2;

const INTERRUPTED_DOWNLOAD_ERROR = 'Download interrupted (server restarted)';

/** @typedef {'queued' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled' | 'interrupted'} DownloadStatus */

/**
 * @typedef {'gguf' | 'mlx'} DownloadFormat
 */

/**
 * @typedef {object} DownloadJob
 * @property {string} id
 * @property {string} repoId
 * @property {string} filename
 * @property {string} repoFilePath
 * @property {string[]} [repoFilePaths]
 * @property {string[]} [existingFiles] Completed files reused when repairing an installation.
 * @property {string} quant
 * @property {DownloadFormat} [format]
 * @property {DownloadStatus} status
 * @property {number} bytesReceived
 * @property {number | null} totalBytes
 * @property {string} destPath
 * @property {string} [error]
 * @property {number} createdAt
 * @property {number} [finishedAt]
 * @property {number} [resumeAt]
 * @property {number} [bytesPerSec]
 * @property {number | null} [etaMs]
 * @property {boolean} [interrupted]
 * @property {'disk_full'} [errorCode] Why a paused job stopped, when it was not a person.
 * @property {{ runtimeBytes: number, assistantRepo: string | null, assistantBytes: number, doneBytes: number, settled: boolean }} [splash]
 *   What Splash needs beside the weights, downloaded first and counted in the job's bytes.
 * @property {string} [stage] What is downloading now, when it is not the weights.
 * @property {string} [note] Something the person should know once it is done.
 */

/** @type {Map<string, AbortController>} */
const abortByJob = new Map();
const pauseRequests = new Set();
const runsByJob = new Map();
let startQueue = Promise.resolve();
let saveQueue = Promise.resolve();

/** @type {Map<string, Set<(event: object) => void>>} */
const listenersByJob = new Map();

/** @type {DownloadJob[]} */
let jobsCache = [];

let loaded = false;
let jobsLoad = null;

/**
 * Bumped by `resetDownloadsForTests` so an in-flight `saveJobs()` cannot write
 * a stale (often empty) index over a later test's seeded `downloads.json`.
 * @type {number}
 */
let persistGeneration = 0;

/** In-flight `runDownloadJob` promises; tests drain these before reseeding. */
const inFlightDownloads = new Set();

// ── Job state ────────────────────────────────────────────────────────────────

function emit(jobId, event) {
  const set = listenersByJob.get(jobId);
  if (!set) return;
  for (const listener of set) {
    try {
      listener(event);
    } catch {
    }
  }
}

function snapshot(job) {
  return {
    jobId: job.id,
    status: job.status,
    bytesReceived: job.bytesReceived,
    totalBytes: job.totalBytes,
    bytesPerSec: job.bytesPerSec ?? null,
    etaMs: job.etaMs ?? null,
    interrupted: job.interrupted === true,
    resumeAt: job.resumeAt ?? null,
    error: job.error ?? null,
    errorCode: job.errorCode ?? null,
    stage: job.stage ?? null,
    note: job.note ?? null,
  };
}

async function loadJobs() {
  if (jobsLoad) return jobsLoad;
  if (loaded) return;
  jobsLoad = (async () => {
    try {
      const raw = await fsp.readFile(getDownloadsIndexPath(), 'utf8');
      const parsed = JSON.parse(raw);
      jobsCache = Array.isArray(parsed.jobs) ? parsed.jobs.filter(job => job.engine !== 'mtplx') : [];
    } catch {
      jobsCache = [];
    }
    await reconcileInterruptedJobs();
    loaded = true;
    pumpDownloadQueue();
  })();
  try { await jobsLoad; } finally { jobsLoad = null; }
}

/**
 * @param {DownloadJob} job
 */
async function cleanupJobArtifacts(job) {
  if (job.splash?.assistantRepo) await discardPartialAssistant(job.splash.assistantRepo);
  if (!job.destPath) return;
  if (job.format === 'mlx') {
    await fsp.rm(job.destPath, { recursive: true, force: true }).catch(() => {});
    return;
  }
  for (const file of job.repoFilePaths ?? [job.filename]) {
    const dest = path.join(path.dirname(job.destPath), path.basename(file));
    // Other quants in the same folder can share an installed projector.
    if (job.existingFiles?.includes(file)) continue;
    if (isProjector(file)) {
      if (jobsCache.some((other) => other !== job && other.repoId === job.repoId &&
          ['running', 'queued', 'paused', 'interrupted'].includes(other.status) &&
          path.dirname(other.destPath) === path.dirname(job.destPath) && other.repoFilePaths?.includes(file))) continue;
    } else {
      await fsp.rm(dest, { force: true }).catch(() => {});
    }
    await fsp.rm(`${dest}.partial`, { force: true }).catch(() => {});
  }
}

/**
 * @param {DownloadJob} job
 */
async function partialSizeForJob(job) {
  if (!job.destPath || job.format === 'mlx') return 0;
  let size = 0;
  for (const file of job.repoFilePaths ?? [job.filename]) {
    const dest = path.join(path.dirname(job.destPath), path.basename(file));
    for (const candidate of [dest, `${dest}.partial`]) {
      try {
        const stat = await fsp.stat(candidate);
        if (stat.isFile()) { size += stat.size; break; }
      } catch {}
    }
  }
  return size;
}

async function reconcileInterruptedJobs() {
  let changed = false;
  for (const job of jobsCache) {
    if (job.status !== 'queued' && job.status !== 'running') continue;
    const resumeAt = await partialSizeForJob(job);
    job.status = 'interrupted';
    job.interrupted = true;
    job.error = INTERRUPTED_DOWNLOAD_ERROR;
    job.resumeAt = resumeAt;
    if (resumeAt > 0) job.bytesReceived = resumeAt;
    changed = true;
  }
  if (!changed) return;
  for (const job of jobsCache) {
    if (job.status !== 'interrupted') continue;
    job.status = 'queued';
    job.error = undefined;
    delete job.finishedAt;
  }
  await saveJobs();
}

/**
 * @param {unknown} err
 * @param {AbortSignal} signal
 */
function isCancelledError(err, signal) {
  if (signal.aborted) return true;
  if (!(err instanceof Error)) return false;
  if (err.message === 'Download cancelled') return true;
  return err.name === 'AbortError';
}

async function saveJobs() {
  const generation = persistGeneration;
  const snapshot = JSON.stringify({ version: 1, jobs: jobsCache }, null, 2);
  const indexPath = getDownloadsIndexPath();
  const pending = saveQueue.then(async () => {
    await fsp.mkdir(path.dirname(indexPath), { recursive: true });
    if (generation !== persistGeneration) return;
    await writeFileAtomic(indexPath, `${snapshot}\n`);
  });
  saveQueue = pending.catch(() => {});
  await pending;
}

/**
 * @param {string} jobId
 */
function findJob(jobId) {
  return jobsCache.find((j) => j.id === jobId) ?? null;
}

/** Folder a person would recognise as "where my models are" for a download into `destPath`. */
function modelsPlaceFor(job) {
  return getModelsRoot();
}

/**
 * Refuse a download the drive cannot hold, counting what queued and running
 * downloads on the same drive are still owed.
 * @param {string} destPath Where the bytes will land (need not exist yet).
 * @param {number} requiredBytes
 * @param {{ excludeJobId?: string, subject?: string, shownDir?: string }} [options]
 */
async function assertDiskSpace(destPath, requiredBytes, { excludeJobId, subject = 'This model', shownDir = getModelsRoot() } = {}) {
  await fsp.mkdir(getModelsRoot(), { recursive: true });
  const volume = await volumeOf(destPath);
  let reservedBytes = 0;
  for (const job of jobsCache) {
    if (job.id === excludeJobId || !['running', 'queued', 'interrupted'].includes(job.status)) continue;
    if (job.totalBytes == null) continue;
    if (volume != null && await volumeOf(job.destPath) !== volume) continue;
    reservedBytes += Math.max(0, job.totalBytes - (job.bytesReceived || 0));
  }
  await assertFreeSpace({
    dir: destPath,
    shownDir,
    needBytes: Math.max(requiredBytes, MIN_FREE_BYTES),
    reservedBytes,
    subject,
    place: 'the drive with your models',
  });
}

/** What to tell a person whose download stopped on a full drive. */
async function diskFullMessage(job) {
  const place = modelsPlaceFor(job);
  if (job.totalBytes == null) {
    return `The drive with your models (${place}) is full. Free up some space, then press Resume — the downloaded part is kept.`;
  }
  const needed = Math.max(0, job.totalBytes - (job.bytesReceived || 0)) + MIN_FREE_BYTES;
  const free = (await freeBytesAt(job.destPath)) ?? 0;
  const shortBy = needed - free;
  return `The drive with your models (${place}) filled up after ${sizeLabel(job.bytesReceived || 0)} of ${sizeLabel(job.totalBytes)}. `
    + `Free up ${shortBy > 0 ? sizeLabel(shortBy) : 'some space'}, then press Resume — the downloaded part is kept.`;
}

function pumpDownloadQueue() {
  const running = jobsCache.filter((job) => job.status === 'running');
  const queued = jobsCache
    .filter((job) => job.status === 'queued')
    .slice()
    .sort((a, b) => a.createdAt - b.createdAt);
  for (const job of queued) {
    if (running.length >= MAX_CONCURRENT_DOWNLOADS) return;
    if (running.some((row) => row.repoId === job.repoId)) continue;
    job.status = 'running';
    running.push(job);
    const pending = runDownloadJob(job);
    runsByJob.set(job.id, pending);
    inFlightDownloads.add(pending);
    void pending.finally(() => {
      inFlightDownloads.delete(pending);
      runsByJob.delete(job.id);
    });
  }
}

/**
 * @param {DownloadJob} job
 */
function createSpeedTracker(job) {
  let lastAt = 0;
  let lastBytes = job.bytesReceived || 0;
  let ewma = 0;
  return {
    /**
     * @param {number} bytes
     * @param {number | null} total
     */
    tick(bytes, total) {
      const now = Date.now();
      if (lastAt > 0) {
        const dtSec = (now - lastAt) / 1000;
        if (dtSec > 0) {
          const instant = Math.max(0, (bytes - lastBytes) / dtSec);
          ewma = ewma > 0 ? SPEED_EWMA_ALPHA * instant + (1 - SPEED_EWMA_ALPHA) * ewma : instant;
        }
      }
      lastAt = now;
      lastBytes = bytes;
      job.bytesPerSec = ewma;
      const remaining = total != null && total > bytes ? total - bytes : 0;
      job.etaMs = ewma > 0 && remaining > 0 ? Math.round((remaining / ewma) * 1000) : remaining > 0 ? null : 0;
    },
  };
}

/**
 * @param {DownloadJob} job
 */
async function recordResumeOffset(job) {
  const size = await partialSizeForJob(job);
  job.resumeAt = size;
  if (job.format !== 'mlx') job.bytesReceived = size + (job.splash?.doneBytes ?? 0);
}

// ── Download ─────────────────────────────────────────────────────────────────

const splashDefaults = { installSplash, ensureAssistant, settleAcceleration };
let splashOverrides = {};
export function setDownloadSplashDepsForTests(next = {}) {
  splashOverrides = next;
}

/**
 * Get Splash and the model's assistant before the weights. The installed release has the last
 * word on the model here, so a wrong guess costs a small download and never a large one. If
 * any of it fails the weights still download: another engine can run them, or Load can finish this.
 * @param {DownloadJob} job
 * @param {AbortSignal} signal
 * @param {(bytes: number, total: number | null) => void} onProgress
 */
async function downloadSplashParts(job, signal, onProgress) {
  const parts = job.splash;
  if (!parts || parts.settled) return;
  const deps = { ...splashDefaults, ...splashOverrides };
  const declared = parts.runtimeBytes + parts.assistantBytes;
  const weightsTotal = job.totalBytes == null ? null : job.totalBytes - declared;
  const finish = (doneBytes) => {
    Object.assign(parts, { doneBytes, settled: true });
    job.stage = undefined;
    job.totalBytes = weightsTotal == null ? null : weightsTotal + doneBytes;
  };
  let done = 0;
  try {
    job.stage = 'runtime';
    await deps.installSplash({ signal, onProgress: (received) => onProgress(received, job.totalBytes) });
    done = parts.runtimeBytes;
    const files = job.repoFilePaths?.filter((file) => !isProjector(file));
    const projector = job.repoFilePaths?.find((file) => isProjector(file)) ?? null;
    const verdict = await deps.settleAcceleration({ repoId: job.repoId, files, projector });
    if (!verdict.assistantRepo) {
      job.note = `Splash does not run this model, so ${job.format === 'mlx' ? 'it needs the MLX runtime' : 'llama.cpp will'}. ${verdict.reason}`;
      parts.assistantRepo = null;
      finish(done);
      return;
    }
    if (parts.assistantRepo !== verdict.assistantRepo) {
      job.note = 'Splash identified a different assistant. Review its size when you load the model.';
      finish(done);
      return;
    }
    job.stage = 'assistant';
    const assistant = await deps.ensureAssistant(verdict.assistantRepo, {
      signal, onProgress: (received) => onProgress(done + received, job.totalBytes),
    });
    finish(done + (parts.assistantBytes ? assistant.sizeBytes : 0));
  } catch (err) {
    if (signal.aborted || isDiskFullError(err)) throw err;
    job.note = `Splash is not set up yet: ${err instanceof Error ? err.message : String(err)} You can finish it when you load the model.`;
    finish(done);
  }
}

/**
 * @param {DownloadJob} job
 * @param {AbortSignal} signal
 * @param {(bytes: number, total: number | null) => void} onProgress
 */
async function downloadGgufJobFiles(job, signal, onProgress) {
  const files =
    Array.isArray(job.repoFilePaths) && job.repoFilePaths.length
      ? job.repoFilePaths
      : [job.repoFilePath || job.filename];
  const destDir = path.dirname(job.destPath);
  let completedBytes = 0;
  const knownTotal = job.totalBytes == null ? null : job.totalBytes - (job.splash?.doneBytes ?? 0);
  for (const [index, file] of files.entries()) {
    if (signal.aborted) throw new Error('Download cancelled');
    const destPath = path.join(destDir, path.basename(file));
    const result = await downloadHfFile({
      repoId: job.repoId,
      filename: file,
      destPath,
      signal,
      onProgress: (received, fileTotal) => {
        const overall = completedBytes + received;
        const last = index === files.length - 1;
        onProgress(overall, knownTotal ?? (last && fileTotal != null ? completedBytes + fileTotal : null));
      },
    });
    completedBytes += result.bytesReceived;
    onProgress(completedBytes, knownTotal);
  }
  return { bytesReceived: completedBytes, totalBytes: completedBytes };
}

/**
 * @param {DownloadJob} job
 */
async function runDownloadJob(job) {
  const controller = new AbortController();
  abortByJob.set(job.id, controller);

  job.status = 'running';
  await saveJobs();
  emit(job.id, snapshot(job));

  let lastProgressEmitAt = 0;
  const speed = createSpeedTracker(job);
  const onProgress = (bytes, total) => {
    job.bytesReceived = bytes;
    if (total != null) job.totalBytes = total;
    const now = Date.now();
    if (now - lastProgressEmitAt < DOWNLOAD_PROGRESS_EMIT_MS) return;
    lastProgressEmitAt = now;
    speed.tick(bytes, job.totalBytes);
    emit(job.id, snapshot(job));
  };

  try {
    await downloadSplashParts(job, controller.signal, onProgress);
    const before = job.splash?.doneBytes ?? 0;
    const onWeights = (bytes, total) => onProgress(before + bytes, total == null ? null : before + total);
    const result =
      job.format === 'mlx'
        ? await downloadHfSnapshot({
            repoId: job.repoId,
            destDir: job.destPath,
            signal: controller.signal,
            exclude: MLX_SNAPSHOT_EXCLUDE,
            onProgress: onWeights,
          })
        : await downloadGgufJobFiles(job, controller.signal, onWeights);
    job.bytesReceived = before + result.bytesReceived;
    job.totalBytes = result.totalBytes == null ? null : before + result.totalBytes;
    job.status = 'completed';
    job.etaMs = 0;
    job.finishedAt = Date.now();
    invalidateCachedModelsCache();
    emit(job.id, snapshot(job));
  } catch (err) {
    const cancelled = isCancelledError(err, controller.signal);
    const paused = pauseRequests.has(job.id);
    // A full drive is not a failure of the download: keep its bytes and let
    // the person free space and resume.
    const diskFull = !paused && !cancelled && isDiskFullError(err);
    // Settle the files and resume offset before the job reads as stopped, so
    // a reader that sees `failed` or `paused` also sees where it resumes.
    if (cancelled && !paused) {
      await cleanupJobArtifacts(job);
    } else {
      await recordResumeOffset(job);
    }
    const error = paused ? undefined : diskFull ? await diskFullMessage(job) : err instanceof Error ? err.message : String(err);
    job.status = paused || diskFull ? 'paused' : cancelled ? 'cancelled' : 'failed';
    job.error = error;
    job.errorCode = diskFull ? 'disk_full' : undefined;
    job.bytesPerSec = 0;
    job.etaMs = null;
    job.finishedAt = Date.now();
    emit(job.id, snapshot(job));
  } finally {
    abortByJob.delete(job.id);
    pauseRequests.delete(job.id);
    await saveJobs();
    pumpDownloadQueue();
  }
}

// ── Public jobs ──────────────────────────────────────────────────────────────

/**
 * @param {{ repoId: string, filename?: string, quant?: string, catalogName?: string, format?: string, sizeBytes?: number, accelerate?: boolean, quote?: { assistantRepo:string, assistantBytes:number, runtimeBytes:number } }} body
 *   `accelerate`: the person saw what Splash adds to this download and agreed.
 */
export function startDownload(body) {
  if (body.engine != null) return Promise.reject(new Error('Unsupported download engine'));
  const pending = startQueue.then(async () => {
    const repoId = validateRepoId(body.repoId);
    return withModelArtifactAccess([repoDownloadDir(repoId)], false, () => createDownload(body));
  });
  startQueue = pending.catch(() => {});
  return pending;
}

async function createDownload(body) {
  await loadJobs();
  const repoId = validateRepoId(body.repoId);
  if (body.filename) {
    validateRepoFilePath(body.filename);
    if (!/\.gguf$/i.test(body.filename) || isProjector(body.filename)) throw new Error('Select a GGUF model file');
  }
  const duplicate = jobsCache.find((job) => job.repoId === repoId
    && (job.format ?? 'gguf') === (body.format ?? 'gguf')
    && (body.format === 'mlx' || (body.filename ? job.repoFilePath === body.filename : job.quant === (body.quant || 'Q4_K_M')))
    && ['running', 'queued', 'paused', 'interrupted'].includes(job.status));
  if (duplicate) return publicJob(duplicate);

  /** What Splash adds, asked for again here so a client cannot under-state it. */
  const splashParts = async (filename) => {
    if (body.accelerate !== true) return undefined;
    const plan = await (splashOverrides.planDownload ?? planDownload)({ repoId, filename, format: body.format === 'mlx' ? 'mlx' : 'gguf' }).catch(() => null);
    if (plan?.engine !== 'splash' || !(plan.runtimeBytes || plan.assistantBytes)) return undefined;
    const quote = body.quote;
    if (!quote || quote.assistantRepo !== plan.assistantRepo ||
        !(quote.assistantBytes >= plan.assistantBytes && quote.runtimeBytes >= plan.runtimeBytes)) {
      throw new Error('The additional download has changed. Reopen this model to review the new size.');
    }
    return { runtimeBytes: plan.runtimeBytes, assistantRepo: plan.assistantRepo, assistantBytes: plan.assistantBytes, doneBytes: 0, settled: false };
  };

  if (body.format === 'mlx') {
    if (!isMlxSupported()) {
      throw new Error(MLX_UNSUPPORTED_MESSAGE);
    }
    const destPath = repoDownloadDir(repoId);
    const declared = Number(body.sizeBytes);
    const splash = await splashParts();
    const extraBytes = splash ? splash.runtimeBytes + splash.assistantBytes : 0;
    const totalBytes = Number.isFinite(declared) && declared > 0 ? declared + extraBytes : null;
    await assertDiskSpace(destPath, totalBytes != null ? totalBytes + MIN_FREE_BYTES : MIN_FREE_BYTES);

    const job = /** @type {DownloadJob} */ ({
      id: crypto.randomUUID(),
      repoId,
      filename: '',
      repoFilePath: '',
      quant: typeof body.quant === 'string' ? body.quant.trim() : '',
      format: 'mlx',
      status: 'queued',
      bytesReceived: 0,
      totalBytes,
      destPath,
      createdAt: Date.now(),
      ...(splash ? { splash } : {}),
    });

    jobsCache.unshift(job);
    await saveJobs();
    pumpDownloadQueue();
    return publicJob(job);
  }

  const quant = typeof body.quant === 'string' && body.quant.trim() ? body.quant.trim() : 'Q4_K_M';
  const given =
    typeof body.filename === 'string' && body.filename.trim() ? body.filename.trim() : '';

  // Explicit single-file selections also need the listing: a HEAD on the
  // weights alone cannot tell us whether the publisher supplies vision.
  const listed = await listRepoFilesRecursive(repoId);
  const ggufs = listed.map((row) => row.path).filter((file) => /\.gguf$/i.test(file));
  const files = given ? expandSplitGgufFilenames(given, ggufs) : pickGgufFilenames(ggufs, quant);
  const repoFilePath = files[0];
  const projector = matchingProjector(repoFilePath, ggufs);
  if (projector) files.push(projector);
  for (const file of files) validateRepoFilePath(file);

  const destDir = repoDownloadDir(repoId);
  const localFilename = path.basename(repoFilePath);
  const destPath = path.join(destDir, repoFilePath);
  const existingFiles = [];
  let existingBytes = 0;
  let totalBytes = 0;
  let sizeKnown = true;
  for (const file of files) {
    const dest = path.join(path.dirname(destPath), path.basename(file));
    const stat = await fsp.stat(dest).catch(() => null);
    if (stat?.isFile() && stat.size > 0) {
      existingFiles.push(file);
      existingBytes += stat.size;
      totalBytes += stat.size;
      continue;
    }
    const listedSize = listed.find((row) => row.path === file)?.size;
    const size = listedSize > 0 ? listedSize : await fetchRemoteSize(repoId, file).catch(() => null);
    if (size > 0) totalBytes += size;
    else sizeKnown = false;
  }
  const splash = await splashParts(repoFilePath);
  const extraBytes = splash ? splash.runtimeBytes + splash.assistantBytes : 0;
  await assertDiskSpace(destDir, totalBytes + extraBytes - existingBytes + MIN_FREE_BYTES);

  const job = /** @type {DownloadJob} */ ({
    id: crypto.randomUUID(),
    repoId,
    filename: localFilename,
    repoFilePath,
    repoFilePaths: files,
    existingFiles,
    quant,
    format: 'gguf',
    status: 'queued',
    bytesReceived: existingBytes,
    totalBytes: sizeKnown ? totalBytes + extraBytes : null,
    destPath,
    createdAt: Date.now(),
    ...(splash ? { splash } : {}),
  });

  jobsCache.unshift(job);
  await saveJobs();
  pumpDownloadQueue();
  return publicJob(job);
}

/**
 * @param {DownloadJob} job
 */
function publicJob(job) {
  return {
    id: job.id,
    repoId: job.repoId,
    filename: job.filename,
    repoFilePath: job.repoFilePath,
    quant: job.quant,
    format: job.format ?? 'gguf',
    status: job.status,
    bytesReceived: job.bytesReceived,
    totalBytes: job.totalBytes,
    destPath: job.destPath,
    error: job.error ?? null,
    createdAt: job.createdAt,
    finishedAt: job.finishedAt ?? null,
    resumeAt: job.resumeAt ?? null,
    bytesPerSec: job.bytesPerSec ?? null,
    etaMs: job.etaMs ?? null,
    interrupted: job.interrupted === true,
    errorCode: job.errorCode ?? null,
    stage: job.stage ?? null,
    note: job.note ?? null,
  };
}

export async function listDownloads() {
  await loadJobs();
  return jobsCache.map(publicJob);
}

/**
 * @param {string} jobId
 */
export async function cancelDownload(jobId) {
  await loadJobs();
  validateJobId(jobId);
  const job = findJob(jobId);
  if (!job) {
    throw new Error('Download job not found');
  }
  if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
    return publicJob(job);
  }
  const controller = abortByJob.get(jobId);
  if (controller) {
    pauseRequests.delete(jobId);
    controller.abort();
    await runsByJob.get(jobId);
    return publicJob(job);
  }
  job.status = 'cancelled';
  job.finishedAt = Date.now();
  await saveJobs();
  await cleanupJobArtifacts(job);
  emit(jobId, snapshot(job));
  pumpDownloadQueue();
  return publicJob(job);
}

export async function pauseDownload(jobId) {
  await loadJobs();
  validateJobId(jobId);
  const job = findJob(jobId);
  if (!job) throw new Error('Download job not found');
  if (!['running', 'queued', 'interrupted'].includes(job.status)) return publicJob(job);
  const controller = abortByJob.get(jobId);
  if (controller) {
    pauseRequests.add(jobId);
    controller.abort();
    await runsByJob.get(jobId);
  } else {
    job.status = 'paused';
    job.bytesPerSec = 0;
    job.etaMs = null;
    await saveJobs();
    emit(jobId, snapshot(job));
  }
  return publicJob(job);
}

export function resumeDownload(jobId) {
  const pending = startQueue.then(() => resumeDownloadJob(jobId));
  startQueue = pending.catch(() => {});
  return pending;
}

async function resumeDownloadJob(jobId) {
  await loadJobs();
  validateJobId(jobId);
  const job = findJob(jobId);
  if (!job) throw new Error('Download job not found');
  if (!['paused', 'failed', 'interrupted'].includes(job.status)) return publicJob(job);
  await recordResumeOffset(job);
  await assertDiskSpace(job.destPath, Math.max(0, (job.totalBytes ?? 0) - job.bytesReceived) + MIN_FREE_BYTES,
    { excludeJobId: job.id, subject: 'The rest of this download', shownDir: modelsPlaceFor(job) });
  job.status = 'queued';
  job.error = undefined;
  job.errorCode = undefined;
  job.interrupted = true;
  job.bytesPerSec = 0;
  job.etaMs = null;
  delete job.finishedAt;
  await saveJobs();
  emit(jobId, snapshot(job));
  pumpDownloadQueue();
  return publicJob(job);
}

/**
 * @param {string} jobId
 * @param {(event: object) => void} listener
 */
export function subscribeDownload(jobId, listener) {
  validateJobId(jobId);
  if (!listenersByJob.has(jobId)) listenersByJob.set(jobId, new Set());
  listenersByJob.get(jobId).add(listener);
  const job = findJob(jobId);
  if (job) {
    listener(snapshot(job));
  }
  return () => {
    listenersByJob.get(jobId)?.delete(listener);
  };
}

export async function resetDownloadsForTests() {
  persistGeneration += 1;
  for (const controller of abortByJob.values()) {
    try {
      controller.abort();
    } catch {
    }
  }
  // Empty the cache first so a finishing job's `pumpDownloadQueue()` cannot
  // start another run while we drain.
  jobsCache = [];
  loaded = false;
  listenersByJob.clear();
  // Bound the wait so a fetch that ignores abort cannot stall the suite
  // (download.test.mjs keeps a never-settling body until abort).
  const drainDeadline = Date.now() + 5_000;
  while (inFlightDownloads.size > 0 && Date.now() < drainDeadline) {
    for (const controller of abortByJob.values()) {
      try {
        controller.abort();
      } catch {
      }
    }
    await Promise.race([
      Promise.allSettled([...inFlightDownloads]),
      new Promise((resolve) => setTimeout(resolve, 250)),
    ]);
  }
  abortByJob.clear();
  persistGeneration += 1;
  if (!process.env.MINNOW_HOME) return;
  try {
    const indexPath = getDownloadsIndexPath();
    await fsp.mkdir(path.dirname(indexPath), { recursive: true });
    await fsp.writeFile(indexPath, `${JSON.stringify({ version: 1, jobs: [] }, null, 2)}\n`);
  } catch {
  }
}

export { getModelsConfig } from './models-config.js';
export { MAX_CONCURRENT_DOWNLOADS };
