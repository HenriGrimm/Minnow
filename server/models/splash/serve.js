/**
 * Start one Splash server for one checkpoint. serve.js owns the rows, events,
 * stop, restart and admission every engine shares; this module owns what is
 * Splash's: checking the checkpoint, its assistant, the arguments and readiness.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildSplashArgs, estimateSplashMemory, normalizeSplashSettings, resolveSplashSettings, splashSamplingDefaults,
} from '../../../src/models/splash-settings.mjs';
import { SPLASH_LOCAL_ID } from '../../../src/models/engine-ids.mjs';
import { MINNOW_LIBRARY_PROVIDER_ID } from '../../providers/store.js';
import { runProcess } from '../../process-runner.js';
import { getLaunchPrefs, recordLaunchLoadPrior } from '../launch-prefs.js';
import { waitForHealth } from '../wait-for-health.js';
import { fetchSplashStatus } from './activity.js';
import { findInstalledAssistant } from './assistants.js';
import { checkAssistantFits, inspectLocalModel } from './compat.js';
import { getSplashRoot, requireActiveSplash, splashEnvironment, splashLauncher, splashPython } from './runtime.js';

const LIVE = ['starting', 'running', 'unhealthy'];
/** The line that asks supervise.py to stop the server, and how long a stop may take. */
export const SPLASH_GRACEFUL_STOP = Object.freeze({ stdinText: 'stop\n', timeoutMs: 25_000 });

let supervisorSource = null;
function readSupervisorSource() {
  supervisorSource ??= fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), 'supervise.py'), 'utf8');
  return supervisorSource;
}

/**
 * The model id the API answers to. Chats store it, so it stays what llama.cpp would have
 * reported for a GGUF, and the repository for an MLX folder.
 */
export function splashModelLabel(body, modelPath) {
  const libraryId = typeof body.libraryId === 'string' ? body.libraryId : '';
  const raw = libraryId.startsWith('mlx:') ? libraryId.slice(4)
    : /\.gguf$/i.test(modelPath) ? path.basename(modelPath).replace(/\.gguf$/i, '') : path.basename(modelPath);
  return raw.replace(/[^\p{L}\p{N}._/@+-]+/gu, '-').replace(/^[/.]+|[/.]+$/g, '') || 'local-model';
}

/** A refusal Splash printed as it failed to start, for the failure card. */
export function diagnoseSplashFailure(logTail, exitCode = null) {
  const text = String(logTail ?? '');
  const error = text.split('\n').filter((line) => /(?:^|\s)(?:error:|Error ·|Engine stopped)/i.test(line)).at(-1)
    ?.replace(/^\d\d:\d\d:\d\d\s*/, '').replace(/^error:\s*/i, '').trim();
  const failure = (code, title, remediation, retryable = true) => ({
    code, title, detail: error || undefined, remediation, retryable, exitCode,
  });
  if (/not enough free memory|Insufficient Memory|memory budget|does not fit|holds at most|out of memory/i.test(text)) {
    return failure('oom_vram', 'Not enough free memory to load this model',
      'Close other apps, eject another model, lower the context length, or choose a smaller download of this model.');
  }
  if (/ModuleNotFoundError|ImportError|cannot run the engine|No such file or directory.*(?:engine|python)|Library not loaded/i.test(text)) {
    return failure('runtime_damaged', 'The Splash runtime is damaged', 'Repair Splash in Models → Engine, then load the model again.');
  }
  if (/cannot bind|Address already in use/i.test(text)) {
    return failure('port_conflict', 'The local port was taken', 'Load the model again.');
  }
  if (/cannot prepare|unsupported|is not a|missing .* in |incompatible/i.test(text)) {
    return failure('unsupported_model', 'Splash cannot load this model', 'Choose Automatic or llama.cpp as the engine for this model.', false);
  }
  return failure('unknown', exitCode == null ? 'Splash stopped responding' : 'Splash stopped unexpectedly', 'Load the model again. If it keeps failing, repair Splash in Models → Engine.');
}

/**
 * Everything a start needs, checked before anything is spawned.
 * @param {Record<string, any>} body
 */
export async function planSplashLaunch(body, deps = {}) {
  const runtime = await (deps.runtime ?? requireActiveSplash)();
  const answer = await (deps.inspect ?? inspectLocalModel)(body.modelPath);
  if (!answer.supported) throw Object.assign(new Error(`Splash cannot run this model. ${answer.reason}`), { code: 'unsupported_model' });
  const assistantRepo = answer.facts?.draft_repo;
  const assistant = await (deps.assistant ?? findInstalledAssistant)(assistantRepo);
  if (!assistant) {
    throw Object.assign(new Error(`Splash needs the assistant for ${answer.family} (${assistantRepo}). Download it from the model's page in Models.`), { code: 'assistant_missing' });
  }
  const refusal = await (deps.checkAssistant ?? checkAssistantFits)(body.modelPath, assistant.dir);
  if (refusal) throw Object.assign(new Error(`This assistant cannot draft for ${answer.family}: ${refusal}`), { code: 'assistant_incompatible' });
  const saved = body.libraryId ? (await getLaunchPrefs()).byLibraryId[body.libraryId] : undefined;
  const requested = { ...portableSettings(saved), ...normalizeSplashSettings(saved?.splash), ...normalizeSplashSettings(body.splash) };
  const weightBytes = Number(answer.weight_bytes?.original) || 0;
  const settings = resolveSplashSettings({
    settings: requested, family: answer.family, facts: answer.facts, weightBytes,
    assistantBytes: assistant.sizeBytes, budgetBytes: Number(answer.memory_budget_bytes) || 0,
  });
  return { runtime, answer, assistant, settings, weightBytes };
}

/**
 * Load settings a person made for llama.cpp that mean the same thing here. A context they
 * pinned, an idle time and a vision switch carry over; flags and tuning do not.
 * @param {Record<string, any> | undefined} saved
 */
export function portableSettings(saved) {
  if (!saved || saved.splash) return {};
  return normalizeSplashSettings({
    ...(saved.ctx_pin ? { context: saved.ctx_pin } : {}),
    ...(saved.idle_ttl_ms != null ? { idle_minutes: Math.min(1440, Math.round(saved.idle_ttl_ms / 60_000)) } : {}),
    ...(saved.no_mmproj === true ? { vision: false } : {}),
  });
}

/**
 * @param {Record<string, any>} body `startServe` input
 * @param {Record<string, any>} deps What serve.js shares with every engine, and test seams.
 */
export async function startSplashServe(body, deps) {
  const { modelPath } = body;
  // The same checkpoint is never loaded twice.
  const existing = deps.rows.find((row) => row.runtime === 'splash' && row.modelPath === modelPath && LIVE.includes(row.status));
  if (existing) return existing;

  const { runtime, answer, assistant, settings, weightBytes } = await planSplashLaunch(body, deps);
  const vision = settings.vision !== false && answer.vision === true;
  const label = splashModelLabel(body, modelPath);
  const port = await deps.findPort(body.port ?? 0);
  const estimateBytes = Number(body.footprintBytes)
    || estimateSplashMemory({ weightBytes, assistantBytes: assistant.sizeBytes, contextTokens: (settings.context ?? 32_768) * settings.concurrent, kvFormat: settings.kv_format });
  const buildArgs = (onPort) => buildSplashArgs({
    settings, facts: answer.facts, port: onPort, modelPath, assistantDir: assistant.dir,
    projector: vision ? answer.projector : null, label, languageOnly: !vision, sampling: splashSamplingDefaults(answer.family),
  });

  const now = Date.now();
  const row = {
    id: crypto.randomUUID(), runtime: 'splash', modelPath, modelLabel: label, port, baseUrl: `http://127.0.0.1:${port}`,
    providerId: MINNOW_LIBRARY_PROVIDER_ID, status: 'starting', startedAt: now, lastUsedAt: now,
    restartCount: Number.isInteger(body.restartCount) ? body.restartCount : 0,
    ...(body.libraryId ? { libraryId: body.libraryId } : {}),
    ...(body.engineReason ? { engineReason: body.engineReason } : {}),
    splashSettings: {
      ...settings, vision, version: runtime.version, family: answer.family, format: answer.format,
      assistant: assistant.repo, assistantRevision: assistant.revision,
      ...(answer.vision_note && settings.vision !== false ? { visionNote: answer.vision_note } : {}),
    },
    launchPlan: { variant: 'metal', hardware: body.hardware ?? {}, estimateGb: estimateBytes / 1024 ** 3, weightsBytes: weightBytes },
  };
  // Make room first: another resident model is ejected here if both would not fit.
  await deps.admit(row.launchPlan);
  deps.rows.unshift(row);
  await deps.commit('splash-starting');

  const stopped = () => row.status !== 'starting' || deps.stopRequested(row);
  const launch = async () => {
    const run = await deps.createRun({
      command: splashPython(runtime.root),
      args: ['-I', '-B', '-c', readSupervisorSource(), splashLauncher(runtime.root), ...buildArgs(row.port)],
      cwd: getSplashRoot(), env: splashEnvironment({ HF_HUB_OFFLINE: '1' }),
      source: 'agent', sandbox: false, logSubdir: 'models', gracefulStop: SPLASH_GRACEFUL_STOP,
    });
    row.runId = run.runId;
    row.pid = run.pid;
    await deps.commit('splash-spawned');
    return run;
  };
  const fail = async (failure) => {
    if (row.runId) await deps.stopRun(row.runId, row).catch(() => {});
    if (stopped()) return row;
    Object.assign(row, { status: 'error', error: failure.title, failure, exitCode: failure.exitCode ?? undefined, stoppedAt: Date.now() });
    await deps.commit('splash-error');
    throw new Error(failure.detail ? `${failure.title}. ${failure.detail}` : failure.title);
  };

  const settle = async () => {
    for (let attempt = 0; ; attempt += 1) {
      await launch();
      if (stopped()) { await deps.stopRun(row.runId, row).catch(() => {}); return row; }
      const health = await (deps.wait ?? waitForHealth)({
        baseUrl: row.baseUrl, healthPath: '/ready', runId: row.runId, getRun: deps.getRun, readLogTail: deps.readLogTail, label: 'Splash',
      });
      if (stopped()) return row;
      if (health.ok) break;
      const failure = diagnoseSplashFailure(health.logTail, health.exitCode ?? null);
      if (failure.code !== 'port_conflict' || attempt > 0) return fail(failure);
      await deps.stopRun(row.runId, row).catch(() => {});
      row.port = await deps.findPort(0);
      row.baseUrl = `http://127.0.0.1:${row.port}`;
    }
    // Take the id and context the server reports, not the ones it was asked for.
    const reported = await (deps.models ?? readServedModel)(row.baseUrl);
    if (!reported?.id) throw new Error('Splash started without reporting a model id.');
    row.modelLabel = reported.id;
    if (reported?.context) row.splashSettings.context = reported.context;
    if (reported) row.splashSettings.vision = reported.vision;
    if (reported?.efforts?.length) {
      row.splashSettings.reasoning = { efforts: reported.efforts, default: reported.defaultEffort ?? null };
    }
    const status = await (deps.status ?? fetchSplashStatus)(row.baseUrl).catch(() => null);
    const footprint = Number(status?.memory_governor?.host_telemetry?.phys_footprint_bytes) || 0;
    if (footprint) row.launchPlan.estimateGb = Math.max(row.launchPlan.estimateGb, footprint / 1024 ** 3);
    await deps.upsert({ id: SPLASH_LOCAL_ID, label: 'Splash (local)', baseUrl: row.baseUrl, enabled: true });
    if (stopped()) return row;
    row.status = 'running';
    row.lastHealthyAt = Date.now();
    row.lastUsedAt = Date.now();
    deps.watch(row);
    if (body.libraryId) {
      await recordLaunchLoadPrior(body.libraryId, { lastLoadMs: Date.now() - row.startedAt, lastWeightsBytes: weightBytes })
        .catch((err) => console.warn('[splash] load time was not saved:', err.message));
    }
    await deps.commit('splash-running');
    return row;
  };

  // Spawn, readiness and catalog errors must all release the same reservation.
  const pending = settle().catch((err) => {
    if (row.status !== 'starting') throw err;
    return fail(diagnoseSplashFailure(`error: ${err instanceof Error ? err.message : String(err)}`));
  });
  if (body.async === true) {
    void pending.catch(() => { /* The row carries the failure. */ });
    return row;
  }
  return pending;
}

/** The first entry of `/v1/models` is the name responses report. */
export async function readServedModel(baseUrl) {
  const res = await fetch(`${baseUrl}/v1/models`, { signal: AbortSignal.timeout(5_000) });
  if (!res.ok) return null;
  const model = (await res.json()).data?.[0];
  return model ? {
    id: String(model.id ?? '').trim(), context: Number(model.context_length) || null, vision: model.vision === true,
    efforts: Array.isArray(model.reasoning?.efforts) ? model.reasoning.efforts : [], defaultEffort: model.reasoning?.default,
  } : null;
}

/**
 * Stop a Splash process a previous Minnow left behind. supervise.py normally does this
 * itself; this covers a machine that lost power to one of them. The command line must name
 * this Minnow's runtime, so another Splash on this Mac is never touched.
 * @param {{ pid?: number | null, port?: number }} row
 */
export async function stopOrphanedSplash(row) {
  if (process.platform === 'win32' || !row?.port) return false;
  const { stdout } = await runProcess('/bin/ps', ['-axo', 'pid=,command='], { timeout: 5_000, signal: null }).catch(() => ({ stdout: '' }));
  let found = false;
  for (const line of stdout.split('\n')) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!match || !match[2].includes(getSplashRoot()) || !new RegExp(`--port[= ]${row.port}\\b`).test(match[2])) continue;
    try { process.kill(Number(match[1]), 'SIGTERM'); found = true; } catch { /* Already gone. */ }
  }
  return found;
}
