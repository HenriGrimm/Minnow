/**
 * Scheduled job CRUD and persistence in ~/.minnow/scheduler.json.
 * Job prompts are encrypted at rest via secret-box (#12).
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { ensureMinnowLayout } from '../config/home.js';
import {
  decryptSecretPayload,
  encryptSecretPayload,
  isEncryptedSecretPayload,
} from '../security/secret-box.js';
import { computeNextRun, computeResumedNextRun, validateSchedule } from './schedule.js';
import { schedulerJobsPath } from './paths.js';
import { writeFileAtomic } from '../runtime/atomic-file.js';
import { normalizeGithubWatch } from './github-watch-config.js';
import { readWatchLedger } from './github-watch-store.js';
import { normalizeTrigger } from '../../src/lib/automation-triggers.mjs';
import {
  buildPresetPrompt,
  getAutomationPreset,
  normalizePresetConfig,
} from '../../src/lib/automation-presets.mjs';

/** Maximum user-defined scheduled jobs. */
export const MAX_SCHEDULER_JOBS = 50;

const VALID_CHANNELS = new Set(['in_app', 'email', 'webhook']);
const VALID_MODES = new Set(['general', 'build', 'plan', 'debug']);

/** Serialize writes so tick + API cannot clobber each other. */
let writeQueue = Promise.resolve();

/**
 * @template T
 * @param {() => Promise<T>} fn
 * @returns {Promise<T>}
 */
function withWriteLock(fn) {
  const run = writeQueue.then(fn, fn);
  writeQueue = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * @param {unknown} value
 * @returns {value is object}
 */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {string} plaintext
 */
async function encryptPrompt(plaintext) {
  return encryptSecretPayload(plaintext);
}

/**
 * @param {unknown} envelope
 */
async function decryptPrompt(envelope) {
  if (!isEncryptedSecretPayload(envelope)) {
    throw new Error('Job prompt is missing or corrupt');
  }
  return decryptSecretPayload(envelope);
}

/**
 * @param {object} stored
 */
async function toPublicJob(stored) {
  const prompt = await decryptPrompt(stored.promptEnc);
  return {
    id: stored.id,
    label: stored.label,
    enabled: Boolean(stored.enabled),
    schedule: stored.schedule,
    prompt,
    modeId: stored.modeId,
    workAgentId: stored.workAgentId ?? undefined,
    providerId: stored.providerId ?? undefined,
    modelId: stored.modelId ?? undefined,
    workspacePath: stored.workspacePath ?? undefined,
    allowChatCreation: stored.allowChatCreation === true ? true : undefined,
    githubWatch: stored.githubWatch ?? undefined,
    preset: stored.preset ?? undefined,
    trigger: stored.trigger ?? undefined,
    createdBy: stored.createdBy ?? undefined,
    channels: Array.isArray(stored.channels) ? [...stored.channels] : ['in_app'],
    lastRunAt: stored.lastRunAt ?? undefined,
    nextRunAt: stored.nextRunAt ?? undefined,
    running: Boolean(stored.running),
    createdAt: stored.createdAt,
    updatedAt: stored.updatedAt,
  };
}

/**
 * Validate an automation preset reference. The config is rebuilt from the
 * catalog so runtime state or unknown keys never reach the store.
 * @param {unknown} value
 */
function normalizePresetInput(value) {
  if (value == null) return undefined;
  if (!isObject(value)) throw new Error('preset must be an object');
  const id = String(/** @type {any} */ (value).id ?? '').trim();
  const preset = getAutomationPreset(id);
  if (!preset) throw new Error(`Unknown automation preset: ${id}`);
  return {
    id,
    config: normalizePresetConfig(id, /** @type {any} */ (value).config),
    customInstructions: /** @type {any} */ (value).customInstructions === true && preset.engine === 'prompt',
  };
}

/**
 * @param {object} input
 * @param {string} [existingId]
 */
async function normalizeJobInput(input, existingId) {
  if (!isObject(input)) {
    throw new Error('Job body must be an object');
  }

  const label = String(input.label ?? '').trim();
  if (!label) {
    throw new Error('label is required');
  }
  if (label.length > 120) {
    throw new Error('label must be 120 characters or fewer');
  }

  const preset = normalizePresetInput(input.preset);
  const engine = preset ? getAutomationPreset(preset.id)?.engine : undefined;
  if (engine === 'github-watch') {
    input = { ...input, githubWatch: { repository: preset.config.repository } };
  }
  if (engine === 'pr-review') {
    if (!String(input.workspacePath ?? '').trim()) throw new Error('Choose the local checkout of the repository to review');
    input = { ...input, schedule: { kind: 'interval', value: preset.config.interval } };
  }
  const githubWatch = normalizeGithubWatch(input.githubWatch, input.workspacePath);
  // Preset instructions are written from the config unless the person took them over.
  const written = preset && !preset.customInstructions ? buildPresetPrompt(preset.id, preset.config) : '';
  const prompt = written || String(input.prompt ?? '').trim() || (githubWatch ? 'Triage and fix GitHub issues labeled minnow.' : '');
  if (!prompt) {
    throw new Error('prompt is required');
  }
  if (prompt.length > 32_000) {
    throw new Error('prompt must be 32,000 characters or fewer');
  }

  let schedule = validateSchedule(input.schedule);
  // Event automations: the trigger decides when it runs; the schedule only
  // records that, so the tick loop leaves the job to the trigger poller.
  let trigger;
  if (schedule.kind === 'event') {
    if (preset) throw new Error('Presets keep their own schedule; use a custom automation for an event trigger');
    if (githubWatch) throw new Error('The Issue Watcher cannot take an event trigger');
    trigger = normalizeTrigger(input.trigger);
    schedule = { kind: 'event', value: trigger.source };
  }
  const modeId = String(input.modeId ?? (preset ? getAutomationPreset(preset.id)?.modeId : undefined) ?? 'build').trim().toLowerCase();
  if (!VALID_MODES.has(modeId)) {
    throw new Error(`modeId must be one of: ${[...VALID_MODES].join(', ')}`);
  }

  const channels = Array.isArray(input.channels) ? input.channels : ['in_app'];
  const normalizedChannels = channels.map((c) => String(c).trim()).filter(Boolean);
  if (normalizedChannels.length === 0) {
    throw new Error('At least one delivery channel is required');
  }
  for (const channel of normalizedChannels) {
    if (!VALID_CHANNELS.has(channel)) {
      throw new Error(`Unsupported channel: ${channel}`);
    }
    if (channel !== 'in_app') {
      throw new Error('Only in_app delivery is supported in v1');
    }
  }

  const now = new Date().toISOString();
  const promptEnc = await encryptPrompt(prompt);

  const job = {
    id: existingId ?? randomUUID(),
    label,
    enabled: input.enabled !== false,
    schedule,
    promptEnc,
    githubWatch,
    preset,
    trigger,
    // 'agent' when an agent tool created it; the hub says so.
    createdBy: input.createdBy === 'agent' ? 'agent' : undefined,
    modeId,
    workAgentId: input.workAgentId ? String(input.workAgentId).trim() : undefined,
    providerId: input.providerId ? String(input.providerId).trim() : undefined,
    modelId: input.modelId ? String(input.modelId).trim() : undefined,
    workspacePath: input.workspacePath ? String(input.workspacePath).trim() : undefined,
    // Opt-in: runs may open new top-level chats without asking first.
    allowChatCreation: input.allowChatCreation === true ? true : undefined,
    channels: normalizedChannels,
    lastRunAt: input.lastRunAt ?? undefined,
    nextRunAt: input.nextRunAt ?? undefined,
    running: Boolean(input.running),
    createdAt: existingId ? String(input.createdAt ?? now) : now,
    updatedAt: now,
  };

  job.nextRunAt = computeNextRun(job);
  return job;
}

async function readStoreUnlocked() {
  await ensureMinnowLayout();
  const filePath = schedulerJobsPath();
  try {
    const raw = await fs.readFile(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!isObject(parsed)) {
      return { version: 1, jobs: [] };
    }
    return {
      version: parsed.version ?? 1,
      jobs: Array.isArray(parsed.jobs) ? parsed.jobs : [],
    };
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') {
      return { version: 1, jobs: [] };
    }
    throw err;
  }
}

/**
 * @param {{ version: number; jobs: object[] }} store
 */
async function writeStoreUnlocked(store) {
  const filePath = schedulerJobsPath();
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await writeFileAtomic(filePath, `${JSON.stringify(store, null, 2)}\n`);
}

/** List all jobs with decrypted prompts for the local settings UI. */
export async function listJobs() {
  const store = await readStoreUnlocked();
  const jobs = [];
  for (const stored of store.jobs) {
    jobs.push(await toPublicJob(stored));
  }
  return jobs;
}

/** Check relocation dependencies without decrypting job prompts. */
export async function hasJobsForWorkspace(matches) {
  const store = await readStoreUnlocked();
  return store.jobs.some(job => job.workspacePath && matches(job.workspacePath));
}

/** @param {string} id */
export async function getJobById(id) {
  const store = await readStoreUnlocked();
  const stored = store.jobs.find((job) => job.id === id);
  if (!stored) return null;
  return toPublicJob(stored);
}

/** @param {object} input */
export async function createJob(input) {
  return withWriteLock(async () => {
    const store = await readStoreUnlocked();
    if (store.jobs.length >= MAX_SCHEDULER_JOBS) {
      throw new Error(`Maximum of ${MAX_SCHEDULER_JOBS} scheduled jobs reached`);
    }
    const job = await normalizeJobInput(input);
    store.jobs.push(job);
    await writeStoreUnlocked(store);
    return toPublicJob(job);
  });
}

/** @param {string} id @param {object} input */
export async function updateJob(id, input) {
  return withWriteLock(async () => {
    const store = await readStoreUnlocked();
    const index = store.jobs.findIndex((job) => job.id === id);
    if (index < 0) {
      throw new Error('Job not found');
    }
    const existing = store.jobs[index];
    if (existing.githubWatch) {
      const watch = input.githubWatch === undefined ? existing.githubWatch : normalizeGithubWatch(input.githubWatch, input.workspacePath ?? existing.workspacePath);
      if (watch?.repository !== existing.githubWatch.repository || (input.workspacePath !== undefined && input.workspacePath !== existing.workspacePath)) {
        throw new Error('Create a new watcher to change its repository or workspace');
      }
    }
    const merged = {
      ...existing,
      ...input,
      id,
      createdAt: existing.createdAt,
      schedule: input.schedule ?? existing.schedule,
      prompt: input.prompt ?? (await decryptPrompt(existing.promptEnc)),
      running: existing.running,
      lastRunAt: existing.lastRunAt,
    };
    const job = await normalizeJobInput(merged, id);
    job.lastRunAt = existing.lastRunAt;
    job.running = existing.running;
    if (!input.schedule && existing.nextRunAt && !existing.running) {
      job.nextRunAt = existing.nextRunAt;
    }
    store.jobs[index] = job;
    await writeStoreUnlocked(store);
    return toPublicJob(job);
  });
}

/** @param {string} id */
export async function deleteJob(id) {
  return withWriteLock(async () => {
    const store = await readStoreUnlocked();
    const job = store.jobs.find(job => job.id === id);
    if (job?.githubWatch) {
      const ledger = await readWatchLedger(job.githubWatch.repository);
      if (job.running || ledger.issues.some(row => row.jobId === id && !['complete', 'blocked'].includes(row.phase))) {
        throw new Error('This watcher has active work. Disable it to pause polling; stop active work from its board.');
      }
    }
    const nextJobs = store.jobs.filter((job) => job.id !== id);
    if (nextJobs.length === store.jobs.length) {
      throw new Error('Job not found');
    }
    store.jobs = nextJobs;
    await writeStoreUnlocked(store);
    return { ok: true };
  });
}

/**
 * Internal raw job read for runner (includes encrypted prompt envelope).
 * @param {string} id
 */
export async function getStoredJobById(id) {
  const store = await readStoreUnlocked();
  return store.jobs.find((job) => job.id === id) ?? null;
}

/**
 * @param {string} id
 * @param {(stored: object) => object | Promise<object>} mutator
 */
export async function mutateStoredJob(id, mutator) {
  return withWriteLock(async () => {
    const store = await readStoreUnlocked();
    const index = store.jobs.findIndex((job) => job.id === id);
    if (index < 0) {
      throw new Error('Job not found');
    }
    const next = await mutator({ ...store.jobs[index] });
    store.jobs[index] = next;
    await writeStoreUnlocked(store);
    return next;
  });
}

/**
 * Clear run flags left by a previous server process before dispatch starts.
 * @param {Set<string>} [activeJobIds] jobs this process is running
 * @param {{ runHost?: string }} [options] this boot's id: jobs it stamped are its own
 */
export async function recoverInterruptedJobs(activeJobIds = new Set(), { runHost } = {}) {
  return withWriteLock(async () => {
    const store = await readStoreUnlocked();
    const now = new Date();
    const interrupted = [];
    store.jobs = store.jobs.map((job) => {
      if (!job.running || activeJobIds.has(job.id) || (runHost && job.runHost === runHost)) return job;
      interrupted.push(job.id);
      return {
        ...job,
        running: false,
        runHost: undefined,
        lastRunAt: now.toISOString(),
        nextRunAt: job.enabled ? computeNextRun(job, now) : job.nextRunAt,
        updatedAt: now.toISOString(),
      };
    });
    if (interrupted.length) await writeStoreUnlocked(store);
    return interrupted;
  });
}

/**
 * Recompute nextRunAt for all enabled jobs after server restart. Interval jobs
 * stay on their lastRunAt/createdAt cadence; runs missed while quit are skipped.
 * @param {Date} [now]
 */
export async function recomputeAllNextRuns(now = new Date()) {
  return withWriteLock(async () => {
    const store = await readStoreUnlocked();
    let changed = false;
    store.jobs = store.jobs.map((job) => {
      if (!job.enabled || job.running) {
        return job;
      }
      const nextRunAt = computeResumedNextRun(job, now);
      if (nextRunAt === job.nextRunAt) {
        return job;
      }
      changed = true;
      return { ...job, nextRunAt, updatedAt: now.toISOString() };
    });
    if (changed) {
      await writeStoreUnlocked(store);
    }
    return store.jobs.length;
  });
}
