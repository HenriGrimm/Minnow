import { ENGINES_CHANGED_EVENT, resolveModelEngines, type EngineResolution } from '../../models/engines';
import { selectProviderModel } from '../../api/models';
import {
  isLibraryModelProviderId,
  LIBRARY_MODEL_PROVIDER_ID,
} from '../../models/model-select-library';
import {
  getLibrarySamplerForId,
  saveLibraryInferenceSampler,
} from '../../config/library-inference-meta';
import { getLibraryLaunchSettingsForId, loadLibraryLaunchPrefs } from '../../config/library-launch-meta';
import {
  LLAMA_ENGINE_CHANGED_EVENT,
  cancelModelDownload,
  controlModelDownload,
  deleteLibraryModel,
  fetchCachedModels,
  fetchInstalledModels,
  fetchRuntimes,
  listModelServes,
  startModelDownload,
  fetchLlamaRuntime,
  startModelServe,
  stopModelServe,
  subscribeDownloadProgress,
  subscribeServeEvents,
  subscribeServeLog,
  type ServeActivity,
  type DownloadJob,
  type LlamaServeSettings,
  type ModelDownloadFormat,
  type RuntimeDetection,
  type ServeRecord,
} from '../../models/api-client';
import { fetchHardware } from '../../models/hardware-client';
import { subscribeServeActivityFeed } from '../../models/serve-activity-feed';
import { activeServeFor, buildLibrary, type LibraryModel } from '../../models/library';
import { isLiveServeStatus, isRetryableServeStatus, settingsForServeRetry } from '../../models/serve-status';
import { foldServeLogEvent, parseLoadProgress } from '../../models/serve-log';
import { computeLoadProgress, formatLoadPercentLabel, resolveBytesPerMs } from '../../models/load-progress.mjs';
import type { HardwareSnapshot } from '../../models/types';

/** Live loading state for a serve that started asynchronously. */
export interface LoadProgress {
  serveId: string;
  modelId: string | null;
  /** 0–100, monotonic. */
  percent: number | null;
  phase: string;
  /** Stable phase id (`weights`, `context`, …) for anything that must not match on prose. */
  phaseKey: string;
  /** Predicted milliseconds remaining, or null when no rate prior applies. */
  etaMs: number | null;
  /** Weights being loaded, when known — the denominator of the time model. */
  bytesTotal: number | null;
  startedAt: number;
  error: string | null;
}

export interface ModelsState {
  library: LibraryModel[];
  /** Which engine runs each library row, as the server resolved it. Missing until it answers. */
  engines: Map<string, EngineResolution>;
  serves: ServeRecord[];
  /** Live `/slots` telemetry by serve id. */
  activity: Map<string, ServeActivity>;
  downloads: DownloadJob[];
  runtimes: RuntimeDetection | null;
  hardware: HardwareSnapshot | null;
  selectedId: string | null;
  /** Local Server card under inspection; bind by serve id, not library path. */
  selectedServeId: string | null;
  loads: LoadProgress[];
  scanning: boolean;
  error: string | null;
}

const state: ModelsState = {
  library: [],
  engines: new Map(),
  serves: [],
  activity: new Map(),
  downloads: [],
  runtimes: null,
  hardware: null,
  selectedId: null,
  selectedServeId: null,
  loads: [],
  scanning: false,
  error: null,
};

type Listener = (snapshot: ModelsState) => void;
const listeners = new Set<Listener>();
const logUnsubs = new Map<string, () => void>();
/** Latest log text per tracked load — the ticker re-reads it without a new SSE event. */
const loadLogText = new Map<string, string>();
/** Elapsed ms on the last compute tick, for skipped-phase catch-up. */
const loadLastElapsedMs = new Map<string, number>();
/** Redraw cadence for in-flight loads. */
const LOAD_TICK_MS = 250;
/** @type {number | null} handle for the in-flight-load ticker. */
let loadTicker: number | null = null;
/** Rolling bytes-per-ms for the installed llama.cpp variant, from the runtime status. */
let variantLoadRate = 0;
let variantLoadRateFetched = false;
const downloadUnsubs = new Map<string, () => void>();
const deletingModels = new Set<string>();
let refreshInFlight: Promise<void> | null = null;
/** Batches high-frequency download byte updates to one store notification per frame. */
let emitRaf: number | null = null;
let serveEventsUnsub: (() => void) | null = null;
let pageWatching = false;
let popoverWatchers = 0;
let serveActivityUnsub: (() => void) | null = null;
/** RAF handle coalescing a burst of activity samples into one repaint. */
let activityEmitRaf: number | null = null;

function scheduleActivityEmit(): void {
  if (activityEmitRaf != null) return;
  activityEmitRaf = requestAnimationFrame(() => {
    activityEmitRaf = null;
    emit();
  });
}
let serveReconcileTimer: number | null = null;
let serveReconcileController: AbortController | null = null;
/** Fallback when SSE drops — keep this slow; live updates come from commitServes. */
const SERVE_RECONCILE_MS = 15_000;

function scheduleEmit(): void {
  if (emitRaf != null) return;
  emitRaf = window.requestAnimationFrame(() => {
    emitRaf = null;
    emit();
  });
}

function emitNow(): void {
  if (emitRaf != null) {
    window.cancelAnimationFrame(emitRaf);
    emitRaf = null;
  }
  emit();
}

/** Current snapshot. Treat as read-only. */
export function getModelsState(): ModelsState {
  return state;
}

export function subscribeModelsStore(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function emit(): void {
  for (const listener of [...listeners]) listener(state);
}

/** Currently selected library row. */
export function getSelectedModel(): LibraryModel | null {
  if (!state.selectedId) return null;
  return state.library.find((m) => m.id === state.selectedId) ?? null;
}

export function selectModel(id: string | null): void {
  if (state.selectedId === id) return;
  state.selectedId = id;
  if (id) {
    const model = state.library.find((m) => m.id === id);
    const serve = model ? serveForModel(model) : undefined;
    state.selectedServeId = serve?.id ?? null;
  } else {
    state.selectedServeId = null;
  }
  emit();
}

export function libraryModelForServe(serve: ServeRecord): LibraryModel | undefined {
  if (serve.modelPath) {
    const want = normalizeServePath(serve.modelPath);
    const byPath = state.library.find((m) => m.path && normalizeServePath(m.path) === want);
    if (byPath) return byPath;
  }
  if (serve.libraryId) {
    const byLibraryId = state.library.find((m) => m.id === serve.libraryId);
    if (byLibraryId) return byLibraryId;
  }
  const load = state.loads.find((l) => l.serveId === serve.id);
  if (load?.modelId) {
    const byId = state.library.find((m) => m.id === load.modelId);
    if (byId) return byId;
  }
  return undefined;
}

function normalizeServePath(path: string): string {
  return path.replace(/\\/g, '/').toLowerCase();
}

/** Serve the inspector is bound to (Local Server card click). */
export function getInspectedServe(): ServeRecord | undefined {
  if (!state.selectedServeId) return undefined;
  return state.serves.find((s) => s.id === state.selectedServeId);
}

/** Select a serve for the inspector. Repeat clicks keep the inspector open. */
export function selectServe(serveId: string): void {
  state.selectedServeId = serveId;
  const serve = state.serves.find((s) => s.id === serveId);
  const model = serve ? libraryModelForServe(serve) : undefined;
  state.selectedId = model?.id ?? null;
  emit();
}

/** Serve currently holding a library row (live, or crashed/error for Retry). */
export function serveForModel(model: LibraryModel): ServeRecord | undefined {
  return (
    activeServeFor(model, state.serves) ??
    state.serves.find(
      (s) =>
        (s.status === 'crashed' || s.status === 'unhealthy' || s.status === 'error') &&
        (model.path
          ? s.modelPath === model.path
          : s.modelLabel === model.repoId || s.modelLabel === model.name),
    )
  );
}

/** In-flight load for a library row, if any. */
export function loadForModel(model: LibraryModel): LoadProgress | undefined {
  const serve = serveForModel(model);
  return state.loads.find((l) => l.modelId === model.id || (serve && l.serveId === serve.id));
}

export function runningServes(): ServeRecord[] {
  return state.serves.filter((s) => isLiveServeStatus(s.status));
}

/** Models header copy while a local serve is starting. */
export function formatModelsHeaderLoadingLabel(loads: LoadProgress[] = state.loads): string {
  const live = loads.filter((l) => !l.error);
  for (const load of live) {
    const pct = formatLoadPercentLabel(load.percent);
    if (pct) return `Loading ${pct}`;
  }
  return 'Loading';
}

/** Switch to Local Server when the user is already in Models. */
function revealLocalServerIfModelsActive(): void {
  void import('../../os/instances').then(({ getForegroundAppId }) => {
    if (getForegroundAppId() !== 'models') return;
    void import('../models-page').then((m) => m.openModels('server'));
  });
}

/** Crashed / error / unhealthy rows the Local Server list should still show. */
export function attentionServes(): ServeRecord[] {
  return state.serves.filter(
    (s) => s.status === 'crashed' || s.status === 'unhealthy' || s.status === 'error',
  );
}

// ── Engines ──────────────────────────────────────────────────────────────────

let engineRevision = 0;

/** Ask the server which engine runs these rows (all of them by default) and repaint. */
export async function refreshEngines(ids?: string[]): Promise<void> {
  const revision = ++engineRevision;
  const wanted = ids ?? state.library.filter((m) => m.servable && !m.incomplete && m.source !== 'ollama').map((m) => m.id);
  const engines: Record<string, EngineResolution> = {};
  for (let start = 0; start < wanted.length; start += 200) {
    const batch = await resolveModelEngines(wanted.slice(start, start + 200)).catch(() => null);
    if (!batch) return;
    Object.assign(engines, batch);
  }
  // A newer request covers everything this one asked, unless this one was for a single row.
  if (!engines || (!ids && revision !== engineRevision)) return;
  if (!ids) state.engines.clear();
  for (const [id, resolution] of Object.entries(engines)) state.engines.set(id, resolution);
  emit();
}

export function engineForModel(model: LibraryModel): EngineResolution | undefined {
  return state.engines.get(model.id);
}

let engineEventsBound = false;
function watchEngineChanges(): void {
  if (engineEventsBound) return;
  engineEventsBound = true;
  for (const event of [ENGINES_CHANGED_EVENT, LLAMA_ENGINE_CHANGED_EVENT]) {
    window.addEventListener(event, () => { if (state.library.length) void refreshEngines(); });
  }
}

/** Refresh library, serves, downloads, and runtimes. */
export function refreshModels(options?: { hardware?: boolean; fresh?: boolean; transient?: boolean }): Promise<void> {
  if (!options?.transient) pageWatching = true;
  if (refreshInFlight && !options?.fresh) return refreshInFlight;

  state.scanning = true;
  state.error = null;
  emit();

  refreshInFlight = (async () => {
    try {
      const [cached, installed, serves, runtimes] = await Promise.all([
        fetchCachedModels(),
        fetchInstalledModels().catch(() => ({ artifacts: [], downloads: [] as DownloadJob[] })),
        listModelServes().catch((err) => {
          if (options?.transient) throw err; // Never offer Load against an unknown server state.
          return [] as ServeRecord[];
        }),
        fetchRuntimes().catch(() => null),
      ]);

      await loadLibraryLaunchPrefs();
      state.library = await buildLibrary(cached);
      state.downloads = installed.downloads;
      state.serves = serves;
      state.runtimes = runtimes;
      state.error = null;
      if (pageWatching) ensureServeListWatch();
      watchEngineChanges();
      void refreshEngines();

      if (state.selectedId) {
        const selected = state.library.find((m) => m.id === state.selectedId);
        if (!selected) {
          state.selectedId = null;
          state.selectedServeId = null;
        }
      }
      if (!pageWatching) return;
      for (const serve of serves) {
        if (serve.status === 'starting' && !logUnsubs.has(serve.id)) {
          trackLoad(serve, null);
        }
      }
      for (const job of state.downloads) {
        if (job.status === 'queued' || job.status === 'running') trackDownload(job);
      }
    } catch (err) {
      state.error = err instanceof Error ? err.message : 'Failed to scan local models.';
    } finally {
      state.scanning = false;
      emit();
    }
  })();

  const settled = refreshInFlight.finally(() => {
    refreshInFlight = null;
  });

  if (options?.hardware !== false && !state.hardware) {
    void fetchHardware({ fresh: options?.fresh })
      .then((hw) => {
        state.hardware = hw;
        emit();
      })
      .catch(() => {
      });
  }

  return settled;
}

/** Re-probe hardware (used by the Discover rescan control). */
export async function refreshHardware(): Promise<void> {
  try {
    state.hardware = await fetchHardware({ fresh: true });
  } catch {
  }
  emit();
}

function stopTracking(serveId: string): void {
  logUnsubs.get(serveId)?.();
  logUnsubs.delete(serveId);
  loadLogText.delete(serveId);
  loadLastElapsedMs.delete(serveId);
  releaseIdleServeWatch();
}

function updateLoad(serveId: string, patch: Partial<LoadProgress>): void {
  const entry = state.loads.find((l) => l.serveId === serveId);
  if (!entry) return;
  Object.assign(entry, patch);
  emit();
}

function applyServes(serves: ServeRecord[]): void {
  state.serves = serves;
  for (const serve of serves) {
    if (pageWatching && serve.status === 'starting' && !logUnsubs.has(serve.id)) {
      trackLoad(serve, null);
    }
    void settleTrackedLoad(serve);
  }
  emit();
}

function upsertServe(serve: ServeRecord): void {
  const index = state.serves.findIndex((s) => s.id === serve.id);
  if (index >= 0) state.serves[index] = serve;
  else state.serves.unshift(serve);
}

function ensureServeListWatch(): void {
  if (!serveEventsUnsub) {
    serveEventsUnsub = subscribeServeEvents((payload) => {
      applyServes(payload.serves);
    });
  }
  if (pageWatching && !serveActivityUnsub) {
    serveActivityUnsub = subscribeServeActivityFeed((activity) => {
      state.activity.set(activity.serveId, activity);
      scheduleActivityEmit();
    });
  }
  if (serveReconcileTimer == null) {
    serveReconcileTimer = window.setInterval(() => {
      if (document.hidden || serveReconcileController) return;
      const controller = new AbortController();
      serveReconcileController = controller;
      void listModelServes(AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]))
        .then(serves => { if (!controller.signal.aborted) applyServes(serves); })
        .catch(() => {
        }).finally(() => { if (serveReconcileController === controller) serveReconcileController = null; });
    }, SERVE_RECONCILE_MS);
  }
}

/** A short-lived menu needs live serve status, not the page's download and telemetry feeds. */
export function watchPopoverServes(): () => void {
  popoverWatchers++;
  ensureServeListWatch();
  return () => {
    popoverWatchers--;
    releaseIdleServeWatch();
  };
}

/** When an async load leaves `starting`, bind the picker (running) or surface the error/crash on the load card. */
async function settleTrackedLoad(next: ServeRecord): Promise<void> {
  const load = state.loads.find((l) => l.serveId === next.id);
  if (!load || next.status === 'starting') return;

  if (next.status === 'running') {
    const modelId = load.modelId;
    const logText = loadLogText.get(next.id) ?? '';
    const elapsedMs = Date.now() - load.startedAt;
    const done = computeLoadProgress({
      logText,
      elapsedMs,
      weightsBytes: load.bytesTotal ?? 0,
      bytesPerMs: bytesPerMsForLoad(load.modelId, next),
      previousPercent: load.percent,
      lastElapsedMs: loadLastElapsedMs.get(next.id) ?? null,
      reportedPercent: parseLoadProgress(logText),
      runtime: next.runtime,
      healthy: true,
    });
    updateLoad(next.id, {
      percent: done.percent,
      phase: done.label,
      phaseKey: done.phaseKey,
      etaMs: 0,
    });
    stopTracking(next.id);
    state.loads = state.loads.filter((l) => l.serveId !== next.id);
    if (isLibraryModelProviderId(next.providerId) && modelId?.trim()) {
      await selectProviderModel(LIBRARY_MODEL_PROVIDER_ID, modelId).catch(() => false);
    } else {
      await selectProviderModel(next.providerId, next.modelLabel).catch(() => false);
    }
    emit();
    return;
  }

  if (isRetryableServeStatus(next.status)) {
    stopTracking(next.id);
    updateLoad(next.id, {
      error:
        next.failure?.title ??
        next.error ??
        (next.status === 'crashed' ? 'Runtime crashed' : 'Model failed to load'),
    });
  }
}

/** Follow an async serve start: stream the log for progress, and let serve SSE (plus a 15s fallback poll) tell us when the row leaves `starting`. */
function trackLoad(serve: ServeRecord, modelId: string | null): void {
  const mlx = serve.runtime === 'mlx-lm' || serve.runtime === 'splash';
  if (!state.loads.some((l) => l.serveId === serve.id)) {
    state.loads.push({
      serveId: serve.id,
      modelId,
      percent: null,
      phase: mlx ? 'Loading weights' : 'Starting runtime',
      phaseKey: mlx ? 'mlx-weights' : 'spawning',
      etaMs: null,
      bytesTotal: weightsBytesForLoad(serve, modelId),
      startedAt: serve.startedAt || Date.now(),
      error: null,
    });
  }

  if (!logUnsubs.has(serve.id)) {
    logUnsubs.set(
      serve.id,
      subscribeServeLog(serve.id, (event) => {
        loadLogText.set(serve.id, foldServeLogEvent(loadLogText.get(serve.id) ?? '', event));
        recomputeLoad(serve.id);
      }),
    );
  }

  ensureLoadTicker();
  ensureServeListWatch();
  emit();
}

function recomputeLoad(serveId: string): void {
  const entry = state.loads.find((l) => l.serveId === serveId);
  if (!entry || entry.error) return;
  const logText = loadLogText.get(serveId) ?? '';
  const elapsedMs = Date.now() - entry.startedAt;
  const serve = state.serves.find((s) => s.id === serveId);
  const next = computeLoadProgress({
    logText,
    elapsedMs,
    weightsBytes: entry.bytesTotal ?? 0,
    bytesPerMs: bytesPerMsForLoad(entry.modelId, serve),
    previousPercent: entry.percent,
    lastElapsedMs: loadLastElapsedMs.get(serveId) ?? null,
    reportedPercent: parseLoadProgress(logText),
    runtime: serve?.runtime,
  });
  loadLastElapsedMs.set(serveId, elapsedMs);
  updateLoad(serveId, {
    percent: next.percent,
    phase: next.label,
    phaseKey: next.phaseKey,
    etaMs: next.etaMs,
  });
}

function libraryRowForLoad(serve: ServeRecord, modelId: string | null): LibraryModel | undefined {
  const id = modelId?.trim() || serve.libraryId?.trim() || '';
  if (id) {
    const byId = state.library.find((m) => m.id === id);
    if (byId) return byId;
  }
  if (!serve.modelPath) return undefined;
  const want = normalizeServePath(serve.modelPath);
  return state.library.find((m) => m.path && normalizeServePath(m.path) === want);
}

/** Weights size for the time model. */
function weightsBytesForLoad(serve: ServeRecord, modelId: string | null): number | null {
  const row = libraryRowForLoad(serve, modelId);
  return row && row.sizeBytes > 0 ? row.sizeBytes : null;
}

/** Fetch the installed runtime's rolling load rate once. */
function ensureVariantLoadRate(): void {
  if (variantLoadRate > 0 || variantLoadRateFetched) return;
  variantLoadRateFetched = true;
  void fetchLlamaRuntime()
    .then((status) => {
      variantLoadRate = Number(status.loadRateBytesPerMs) || 0;
    })
    .catch(() => {
    });
}

/** Per-model prior first, then the rolling per-variant rate from the installed runtime. */
function bytesPerMsForLoad(modelId: string | null, serve?: ServeRecord | null): number {
  const row = serve ? libraryRowForLoad(serve, modelId) : undefined;
  const id = row?.id ?? modelId;
  const saved = id ? getLibraryLaunchSettingsForId(id) : null;
  return resolveBytesPerMs({
    lastLoadMs: saved?.lastLoadMs,
    lastWeightsBytes: saved?.lastWeightsBytes,
    variantBytesPerMs: variantLoadRate,
  });
}

/** ~250 ms redraw while any load is in flight. */
function ensureLoadTicker(): void {
  ensureVariantLoadRate();
  if (loadTicker != null) return;
  loadTicker = window.setInterval(() => {
    const live = state.loads.filter((l) => !l.error);
    if (!live.length) {
      window.clearInterval(loadTicker as number);
      loadTicker = null;
      return;
    }
    for (const entry of live) recomputeLoad(entry.serveId);
  }, LOAD_TICK_MS);
}

/** Remove a failed load row and stop the underlying serve session. */
export async function dismissLoad(serveId: string): Promise<void> {
  await unloadServe(serveId);
}

/** Start a model. */
export async function loadModel(
  model: LibraryModel,
  settings?: LlamaServeSettings,
  options?: { profile?: string },
): Promise<ServeRecord> {
  if (isDeletingModel(model)) throw new Error('Wait for model deletion to finish.');
  const saved = getLibraryLaunchSettingsForId(model.id);
  if (!model.servable && model.source !== 'ollama') throw new Error(model.unavailableReason || 'This model cannot be loaded.');
  if (model.source === 'ollama') {
    const serve = await startModelServe({
      modelPath: model.path ?? model.repoId,
      runtime: 'ollama',
      modelLabel: model.repoId,
    });
    upsertServe(serve);
    await selectProviderModel(serve.providerId, serve.modelLabel).catch(() => false);
    const sampler = getLibrarySamplerForId(model.id);
    if (sampler) {
      void saveLibraryInferenceSampler({
        libraryId: model.id,
        sampler,
        aliases: [serve.modelLabel, model.name, model.fileName ?? undefined].filter(
          (value): value is string => Boolean(value?.trim()),
        ),
      }).catch(() => undefined);
    }
    emit();
    return serve;
  }

  if (model.format === 'MLX') {
    if (!model.path) throw new Error('No MLX snapshot directory resolved for this model.');
    const serve = await startModelServe({
      modelPath: model.path,
      // The server resolves the engine, from this model's saved choice or Automatic.
      runtime: 'auto',
      modelLabel: model.path,
      libraryId: model.id,
      quant: model.quant || undefined,
      weightsGb: model.sizeBytes / 1024 ** 3,
      splash: saved?.splash,
      async: true,
    });
    upsertServe(serve);
    trackLoad(serve, model.id);
    revealLocalServerIfModelsActive();
    ensureServeListWatch();
    const mlxSampler = getLibrarySamplerForId(model.id);
    if (mlxSampler) {
      void saveLibraryInferenceSampler({
        libraryId: model.id,
        sampler: mlxSampler,
        aliases: [serve.modelLabel, model.repoId, model.name].filter((value): value is string =>
          Boolean(value?.trim()),
        ),
      }).catch(() => undefined);
    }
    return serve;
  }

  if (!model.path) throw new Error('No weights file resolved for this model.');

  const serve = await startModelServe({
    modelPath: model.path,
    runtime: 'auto',
    modelLabel: model.name,
    profile: options?.profile,
    quant: model.quant || undefined,
    paramsB: model.paramsB ?? undefined,
    isMoe: model.isMoe,
    weightsGb: model.sizeBytes / 1024 ** 3,
    hardware: (state.hardware as unknown as Record<string, unknown>) ?? undefined,
    llama: settings,
    splash: saved?.splash,
    libraryId: model.id,
    async: true,
  });

  upsertServe(serve);
  trackLoad(serve, model.id);
  revealLocalServerIfModelsActive();
  ensureServeListWatch();
  const sampler = getLibrarySamplerForId(model.id);
  if (sampler) {
    void saveLibraryInferenceSampler({
      libraryId: model.id,
      sampler,
      aliases: [serve.modelLabel, model.name, model.fileName ?? undefined].filter(
        (value): value is string => Boolean(value?.trim()),
      ),
    }).catch(() => undefined);
  }
  return serve;
}

export function isDeletingModel(model: LibraryModel): boolean {
  return deletingModels.has(model.id);
}

/** Remove weights, then reconcile the library and shared model pickers. */
export async function deleteModel(model: LibraryModel): Promise<void> {
  if (!model.path || deletingModels.has(model.id)) return;
  deletingModels.add(model.id);
  emit();
  try {
    await deleteLibraryModel(model.id, model.path);
    state.engines.delete(model.id);
    if (state.selectedId === model.id) selectModel(null);
  } finally {
    // Finish any older scan before starting the post-delete scan.
    await refreshInFlight;
    await refreshModels({ hardware: false, fresh: true });
    deletingModels.delete(model.id);
    emit();
    if (document.getElementById('modelSelect')) {
      const { fetchModels } = await import('../../api/models');
      await fetchModels();
    }
  }
}

/** Stop a serve and drop its provider binding. */
export async function unloadServe(serveId: string): Promise<void> {
  stopTracking(serveId);
  state.loads = state.loads.filter((l) => l.serveId !== serveId);
  const next = await stopModelServe(serveId);
  const index = state.serves.findIndex((s) => s.id === next.id);
  if (index >= 0) state.serves[index] = next;
  emit();
  try {
    const { fetchModels } = await import('../../api/models');
    await fetchModels();
  } catch {
  }
}

/** Reload weights after a crash or failed load. */
export async function retryServe(serve: ServeRecord): Promise<ServeRecord> {
  const model = state.library.find((m) => m.path === serve.modelPath);
  if (model) return loadModel(model, settingsForServeRetry(serve));
  const next = await startModelServe({
    modelPath: serve.modelPath,
    runtime: (serve.runtime as 'splash' | 'llama-cpp' | 'mlx-lm' | 'ollama' | 'lm-studio') || 'llama-cpp',
    modelLabel: serve.modelLabel,
    ...(serve.libraryId ? { libraryId: serve.libraryId } : {}),
    ...(serve.splashSettings ? { splash: serve.splashSettings } : {}),
    llama: settingsForServeRetry(
      serve,
      (serve.llamaSettings as LlamaServeSettings | null | undefined) ?? {},
    ),
    async: true,
  });
  upsertServe(next);
  if (next.status === 'starting') {
    trackLoad(next, null);
    if (next.runtime === 'llama-cpp' || next.runtime === 'mlx-lm' || next.runtime === 'splash') {
      revealLocalServerIfModelsActive();
    }
  }
  emit();
  return next;
}

/** Active downloads, newest first. */
export function activeDownloads(): DownloadJob[] {
  return state.downloads.filter(
    (j) => j.status === 'queued' || j.status === 'running' || j.status === 'interrupted',
  );
}

/** Repo ids (and `repo#file` keys) that already exist on disk. */
export function downloadedRepos(): Set<string> {
  const set = new Set<string>();
  for (const model of state.library) {
    set.add(model.repoId);
    const tail = model.repoId.split('/').pop();
    if (tail) set.add(tail);
    if (model.fileName) set.add(`${model.repoId}#${model.fileName}`);
  }
  return set;
}

function trackDownload(job: DownloadJob): void {
  if (downloadUnsubs.has(job.id)) return;
  downloadUnsubs.set(
    job.id,
    subscribeDownloadProgress(job.id, (event) => {
      const row = state.downloads.find((j) => j.id === event.jobId);
      if (row) {
        row.status = event.status;
        row.bytesReceived = event.bytesReceived;
        row.totalBytes = event.totalBytes;
        row.error = event.error ?? null;
        row.errorCode = event.errorCode ?? null;
        row.stage = event.stage ?? null;
        row.note = event.note ?? null;
        if (event.bytesPerSec != null) row.bytesPerSec = event.bytesPerSec;
        if (event.etaMs != null) row.etaMs = event.etaMs;
        if (event.interrupted != null) row.interrupted = event.interrupted;
        if (event.resumeAt != null) row.resumeAt = event.resumeAt;
      }
      if (event.status === 'completed') {
        downloadUnsubs.get(job.id)?.();
        downloadUnsubs.delete(job.id);
        void refreshModels({ fresh: true, hardware: false });
        window.dispatchEvent(new CustomEvent(ENGINES_CHANGED_EVENT));
        emitNow();
        return;
      }
      if (event.status === 'failed' || event.status === 'cancelled' || event.status === 'paused') {
        downloadUnsubs.get(job.id)?.();
        downloadUnsubs.delete(job.id);
        emitNow();
        return;
      }
      scheduleEmit();
    }),
  );
}

/** Queue a Hugging Face download and follow its progress. */
export async function downloadModel(
  repoId: string,
  quant?: string,
  options?: { format?: ModelDownloadFormat; sizeBytes?: number; filename?: string; accelerate?: boolean; quote?: import('../../models/engines').DownloadPlan },
): Promise<DownloadJob> {
  const job = await startModelDownload({
    repoId,
    quant,
    format: options?.format,
    sizeBytes: options?.sizeBytes,
    filename: options?.filename,
    accelerate: options?.accelerate,
    quote: options?.quote,
  });
  const existing = state.downloads.findIndex((j) => j.id === job.id);
  if (existing >= 0) state.downloads[existing] = job;
  else state.downloads.unshift(job);
  trackDownload(job);
  emit();
  return job;
}

/** Cancel a queued or running download. */
export async function cancelDownload(jobId: string): Promise<void> {
  const job = await cancelModelDownload(jobId);
  const index = state.downloads.findIndex((j) => j.id === job.id);
  if (index >= 0) state.downloads[index] = job;
  downloadUnsubs.get(jobId)?.();
  downloadUnsubs.delete(jobId);
  emit();
}

export async function controlDownload(jobId: string, action: 'pause' | 'resume'): Promise<void> {
  const job = await controlModelDownload(jobId, action);
  const index = state.downloads.findIndex((row) => row.id === job.id);
  if (index >= 0) state.downloads[index] = job;
  downloadUnsubs.get(jobId)?.();
  downloadUnsubs.delete(jobId);
  if (job.status === 'queued' || job.status === 'running') trackDownload(job);
  emit();
}

/** Tear down every poller and stream (called when the app closes). */
export function teardownModelsStore(): void {
  pageWatching = false;
  for (const serveId of [...logUnsubs.keys()]) stopTracking(serveId);
  if (loadTicker != null) {
    window.clearInterval(loadTicker);
    loadTicker = null;
  }
  for (const unsub of downloadUnsubs.values()) unsub();
  downloadUnsubs.clear();
  serveActivityUnsub?.();
  serveActivityUnsub = null;
  if (activityEmitRaf != null) {
    cancelAnimationFrame(activityEmitRaf);
    activityEmitRaf = null;
  }
  state.activity.clear();
  releaseIdleServeWatch();
}

function releaseIdleServeWatch(): void {
  if (pageWatching || popoverWatchers || logUnsubs.size) return;
  serveEventsUnsub?.();
  serveEventsUnsub = null;
  if (serveReconcileTimer != null) {
    window.clearInterval(serveReconcileTimer);
    serveReconcileTimer = null;
  }
  serveReconcileController?.abort();
  serveReconcileController = null;
}
