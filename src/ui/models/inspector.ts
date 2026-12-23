import {
  getLibrarySamplerForId,
  loadLibraryInferencePrefs,
  saveLibraryInferenceSampler,
} from '../../config/library-inference-meta';
import {
  estimateLoadDurationMs,
  getLibraryLaunchSettingsForId,
  llamaSettingsFromLaunchPrefs,
  loadLibraryLaunchPrefs,
  saveLibraryLaunchSettings,
} from '../../config/library-launch-meta';
import {
  fetchGgufGeometry,
  fetchLlamaRuntime,
  LLAMA_ENGINE_CHANGED_EVENT,
  type GgufGeometryFacts,
  type LlamaServeSettings,
  type ServeRecord,
} from '../../models/api-client';
import { resolveLlamaDeviceInventory, type LlamaGpuDevice } from '../../models/llama-devices.mjs';
import { mlxLoadedWithRows } from '../../models/mlx-loaded-with';
import { applyModelSamplerPreset, recommendedSamplerFamily } from '../../models/sampler-presets';
import type { SamplerPreset } from '../../agents/sampler-types';
import { buildSamplerFieldInputs } from '../settings-sampler-fields';
import { launchValidationError, migrateManualDraft, settingsForDraft } from './inspector-launch';
import { renderLoadConsole } from './load-console';
import type { LibraryModel } from '../../models/library';
import { ENGINE_LABELS, type EngineChoice } from '../../models/engine-ids.mjs';
import type { SplashSettings } from '../../models/splash-settings.mjs';
import { setStatus } from '../status';
import {
  chip,
  el,
  emptyState,
  formatBytes,
  icon,
  iconButton,
  textButton,
} from './dom';
import { setModelsInspectorOpen } from './inspector-visibility';
import { closeLoadSettingsPopover, openLoadSettingsPopover } from './load-settings-popover';
import { createLoadSettingsLayout } from './load-settings-layout';
import { appendInspectorConnection, appendInspectorOverview, inspectorDisclosure, inspectorEmpty, inspectorHead } from './inspector-details';
import { ensureRuntimeForModel } from './runtime-install-prompt';
import { renderSplashLoadSettings } from './splash-load-settings';
import { serveFailureBlock } from './serve-failure-view';
import {
  getInspectedServe,
  getModelsState,
  getSelectedModel,
  loadModel,
  engineForModel,
  refreshEngines,
  type LoadProgress,
  selectModel,
  selectServe,
  serveForModel,
  subscribeModelsStore,
  unloadServe,
} from './store';
import { isRetryableServeStatus, retryLabelForServe, settingsForServeRetry } from '../../models/serve-status';

type InspectorTab = 'info' | 'load' | 'inference';

const TAB_LABELS: Record<InspectorTab, { label: string; glyph: string }> = {
  info: { label: 'Overview', glyph: 'list' },
  load: { label: 'Load', glyph: 'inbox-in' },
  inference: { label: 'Inference', glyph: 'chart-simple' },
};

let activeTab: InspectorTab = 'info';
let tabBeforeLoad: InspectorTab = 'info';
let bound = false;
let inspectorRenderRaf: number | null = null;
let inspectorRenderRevision = 0;
let inspectorStoreKey = '';
/** Keep pending sampler edits visible when a runtime update rebuilds the inspector. */
const samplerDrafts = new Map<string, SamplerPreset | null>();
/** Store / GGUF / runtime updates that arrived while a launch slider still had focus. */
let inspectorRenderDeferred = false;
/** Per-model launch settings, kept while the app is open. Empty = auto (server planner). */
const draftSettings = new Map<string, LlamaServeSettings>();
/** Slider `input` fires every tick — debounce PUT so we do not hammer config.json. */
const launchSaveTimers = new Map<string, ReturnType<typeof setTimeout>>();
const LAUNCH_SAVE_DEBOUNCE_MS = 300;

let llamaVariant: string | null = null;
let llamaVariantFetched = false;
/** `--cache-type-k` values the active engine accepts beyond upstream's (turbo3 adds turbo2/3/4). */
let llamaExtraKvTypes: string[] = [];
let llamaEngineLabel = 'llama.cpp';
/** Active engine runs different K and V types without dropping prefill onto the CPU. */
let llamaAsymmetricKv = false;
/** GPU inventory from `--list-devices` or hardware fallback. */
let llamaDeviceInventory: LlamaGpuDevice[] = [];
/** `--cache-type-k/v` values, ordered largest to smallest. */
const KV_CACHE_TYPE_OPTIONS = [
  { value: 'f32', label: 'f32 — full float' },
  { value: 'f16', label: 'f16 — full precision' },
  { value: 'bf16', label: 'bf16' },
  { value: 'q8_0', label: 'q8_0 — balanced' },
  { value: 'q5_1', label: 'q5_1' },
  { value: 'q5_0', label: 'q5_0' },
  { value: 'q4_1', label: 'q4_1' },
  { value: 'q4_0', label: 'q4_0 — smaller' },
  { value: 'iq4_nl', label: 'iq4_nl' },
];

const ggufGeometry = new Map<string, GgufGeometryFacts | null>();
const ggufGeometryPending = new Set<string>();

/** Models → Engine switched binaries: re-read variant, devices and KV types on the next render. */
if (typeof window !== 'undefined') {
  window.addEventListener(LLAMA_ENGINE_CHANGED_EVENT, () => {
    llamaVariantFetched = false;
    scheduleInspectorRender();
  });
}

/** Installed variant when known, else the hardware probe — see comment on `llamaVariant`. */
function ensureLlamaVariant(): string | null {
  if (!llamaVariantFetched) {
    llamaVariantFetched = true;
    void fetchLlamaRuntime()
      .then((status) => {
        llamaVariant = status.variant;
        llamaDeviceInventory = Array.isArray(status.devices) ? status.devices : [];
        const known = new Set(KV_CACHE_TYPE_OPTIONS.map((o) => o.value));
        llamaExtraKvTypes = (status.kvCacheTypes ?? []).filter((t) => !known.has(t));
        llamaEngineLabel = status.engineLabel ?? 'llama.cpp';
        llamaAsymmetricKv = status.asymmetricKv === true;
      })
      .catch(() => {
        llamaVariant = null;
      })
      .finally(() => {
        scheduleInspectorRender();
      });
  }
  return llamaVariant || getModelsState().hardware?.backend || null;
}

/** Read the header for a model's weights, re-rendering once it lands. */
function ensureGgufGeometry(model: LibraryModel): GgufGeometryFacts | null {
  const filePath = model.path;
  if (!filePath || model.format !== 'GGUF') return null;
  if (ggufGeometry.has(filePath)) return ggufGeometry.get(filePath) ?? null;
  if (ggufGeometryPending.has(filePath)) return null;

  ggufGeometryPending.add(filePath);
  void fetchGgufGeometry(filePath)
    .catch(() => null)
    .then((facts) => {
      ggufGeometryPending.delete(filePath);
      ggufGeometry.set(filePath, facts);
      scheduleInspectorRender();
    });
  return null;
}

/** Whether these weights can drive `--spec-type draft-mtp`. */
function mtpCapable(model: LibraryModel): boolean | null {
  const facts = ensureGgufGeometry(model);
  if (!facts) return null;
  return Number(facts.nextnPredictLayers) > 0;
}

/** Mixture-of-experts weights, from the GGUF header. */
function isMoeModel(model: LibraryModel): boolean {
  const facts = ensureGgufGeometry(model);
  return Number(facts?.expertBytes) > 0 || Number(facts?.nExperts) > 0;
}

function root(): HTMLElement | null {
  return document.getElementById('modelsInspector');
}

function isLaunchRange(node: EventTarget | null): node is HTMLInputElement {
  if (!node || typeof node !== 'object') return false;
  const candidate = node as HTMLInputElement;
  return (
    candidate.tagName === 'INPUT' &&
    candidate.type === 'range' &&
    Boolean(candidate.classList?.contains('models-field__range'))
  );
}

/** True while a Load-tab slider still has focus (mouse drag or arrow keys). */
function launchRangeHasFocus(): boolean {
  const host = root();
  const active = document.activeElement;
  return Boolean(host && isLaunchRange(active) && host.contains(active));
}

/** After a deferred full render, wait a frame so the click that blurred the slider still hits the existing tab or footer button. */
function bindLaunchRangeLifecycle(range: HTMLInputElement): void {
  range.addEventListener('blur', () => {
    if (!inspectorRenderDeferred) return;
    window.requestAnimationFrame(() => {
      if (launchRangeHasFocus()) return;
      render();
    });
  });
}

/** Label/value row — the definition-list pattern from the Info tab. */
function infoRow(label: string, value: Node | string): HTMLElement {
  const row = el('div', 'models-info-row');
  row.append(el('dt', 'models-info-row__label', label));
  const dd = el('dd', 'models-info-row__value');
  dd.append(typeof value === 'string' ? chip(value) : value);
  row.appendChild(dd);
  return row;
}

/** Launch payload for Load. */
export function settingsFor(model: LibraryModel): LlamaServeSettings {
  return settingsForDraft(draftFor(model.id));
}

/** In-memory draft, or the saved row after a reload. Always Auto plus pins. */
function draftFor(modelId: string): LlamaServeSettings | undefined {
  if (draftSettings.has(modelId)) return draftSettings.get(modelId);
  const saved = migrateManualDraft(llamaSettingsFromLaunchPrefs(getLibraryLaunchSettingsForId(modelId)));
  if (!saved) return undefined;
  draftSettings.set(modelId, saved);
  return saved;
}

function persistDraft(model: LibraryModel, next: LlamaServeSettings): void {
  draftSettings.set(model.id, next);
  const payload = settingsForDraft(next);
  const pending = launchSaveTimers.get(model.id);
  if (pending) clearTimeout(pending);

  launchSaveTimers.set(
    model.id,
    setTimeout(() => {
      launchSaveTimers.delete(model.id);
      // The whole row: llama settings plus the engine choice and load timing kept beside them.
      const saved = getLibraryLaunchSettingsForId(model.id);
      void saveLibraryLaunchSettings({
        libraryId: model.id,
        settings: {
          engine: saved?.engine,
          splash: saved?.splash,
          lastLoadMs: saved?.lastLoadMs,
          lastWeightsBytes: saved?.lastWeightsBytes,
          ...payload,
        },
        // A setting only llama.cpp has can change which engine Automatic picks.
      }).then(() => refreshEngines([model.id])).catch(() => undefined);
    }, LAUNCH_SAVE_DEBOUNCE_MS),
  );
}

/** Save part of a model's launch row now, keeping the rest. */
async function saveLaunchPatch(model: LibraryModel, patch: { engine?: EngineChoice; splash?: SplashSettings }): Promise<void> {
  const { engine: savedEngine, ...saved } = getLibraryLaunchSettingsForId(model.id) ?? {};
  const engine = 'engine' in patch ? (patch.engine === 'auto' ? undefined : patch.engine) : savedEngine;
  await saveLibraryLaunchSettings({
    libraryId: model.id,
    settings: { ...saved, engine, ...('splash' in patch ? { splash: patch.splash } : {}) },
  });
  render();
  await refreshEngines([model.id]);
}

/** Which engine this model uses, and why. */
function renderEngineChoice(model: LibraryModel, host: HTMLElement): void {
  const resolution = engineForModel(model);
  const saved = getLibraryLaunchSettingsForId(model.id)?.engine as EngineChoice | undefined;
  const field = el('label', 'models-field');
  const select = el('select', 'models-field__input') as HTMLSelectElement;
  select.id = 'modelsLoadEngine';
  const format = model.format === 'MLX' ? 'mlx-lm' : 'llama-cpp';
  const splashHere = getModelsState().runtimes?.splash?.available === true;
  const add = (value: EngineChoice, label: string, disabled = false): void => {
    const option = el('option', undefined, label);
    option.value = value;
    option.disabled = disabled;
    select.append(option);
  };
  add('auto', 'Automatic (Recommended)');
  if (splashHere) {
    const refused = resolution?.splash.state === 'unsupported';
    add('splash', refused ? 'Splash (not for this model)' : 'Splash', refused && saved !== 'splash');
  }
  add(format, ENGINE_LABELS[format]);
  select.value = saved && [...select.options].some((option) => option.value === saved) ? saved : 'auto';
  select.addEventListener('change', () => {
    void saveLaunchPatch(model, { engine: select.value as EngineChoice }).catch((err: unknown) => {
      setStatus('err', err instanceof Error ? err.message : 'Could not change the engine');
    });
  });
  field.append(el('span', 'models-field__label', 'Inference engine'), select);
  host.replaceChildren(field);
  if (!resolution) return;
  // Splash's own sentence already names it.
  const using = resolution.requested === 'auto' && resolution.engine && resolution.engine !== 'splash' ? `Uses ${ENGINE_LABELS[resolution.engine]}. ` : '';
  const note = el('p', `models-load-popover__engine-note${resolution.engine ? '' : ' is-warning'}`, `${using}${resolution.reason}`);
  note.id = 'modelsLoadEngineNote';
  select.setAttribute('aria-describedby', note.id);
  host.append(note);
  if (!resolution.engine) {
    const back = el('button', 'lc-link', 'Use Automatic');
    back.type = 'button';
    back.addEventListener('click', () => void saveLaunchPatch(model, { engine: 'auto' }));
    note.append(' ', back);
  }
}

/** Load time predicted from the last successful load, in ms; `null` before the first. */
function loadDurationMs(model: LibraryModel): number | null {
  const saved = getLibraryLaunchSettingsForId(model.id);
  if (!saved) return null;
  return estimateLoadDurationMs(model.sizeBytes, Number(saved.lastLoadMs), Number(saved.lastWeightsBytes));
}

/** Other GGUF weights on this machine that could act as a draft model. */
function draftModelOptions(model: LibraryModel): Array<{ value: string; label: string }> {
  return getModelsState()
    .library.filter(
      (row) =>
        row.id !== model.id &&
        row.format === 'GGUF' &&
        row.servable &&
        Boolean(row.path) &&
        row.sizeBytes > 0 &&
        (model.sizeBytes <= 0 || row.sizeBytes < model.sizeBytes),
    )
    .sort((a, b) => a.sizeBytes - b.sizeBytes)
    .map((row) => ({
      value: row.path as string,
      label: `${row.name} · ${formatBytes(row.sizeBytes)}`,
    }));
}

interface LoadChrome {
  tabsHost: HTMLElement;
  engineHost: HTMLElement;
  tabCount: HTMLElement;
  footerNote: HTMLElement;
  resetButton: HTMLButtonElement;
}

function renderLoadTab(model: LibraryModel, body: HTMLElement, chrome: LoadChrome): void {
  if (!model.servable) {
    body.appendChild(
      emptyState({
        glyph: 'triangle-warning',
        title: 'Not loadable here',
        body:
          model.unavailableReason ?? (model.format === 'GGUF'
            ? 'Minnow could not resolve a file path for these weights.'
            : `${model.format} weights need their own runtime. Minnow's local server loads GGUF through llama.cpp.`),
      }),
    );
    return;
  }

  if (model.source === 'ollama') {
    const block = el('section', 'models-inspector__block');
    block.append(
      el('h3', 'models-block__label', 'Runtime'),
      el('p', 'models-muted', 'Ollama manages this model. Minnow registers it as the active provider.'),
    );
    body.appendChild(block);
    return;
  }

  const { basic, advanced } = createLoadSettingsLayout(body, model.id, {
    tabsHost: chrome.tabsHost,
    advancedBadge: chrome.tabCount,
  });
  renderEngineChoice(model, chrome.engineHost);
  const serve = serveForModel(model);
  const load = getModelsState().loads.find((l) => l.modelId === model.id && !l.error);
  if (load) basic.appendChild(loadProgressBlock(load));
  else if (serve && (serve.status === 'error' || serve.status === 'crashed')) {
    const failure = serveFailureBlock(serve);
    if (failure) basic.appendChild(failure);
  }

  const resolution = engineForModel(model);
  if (resolution?.engine === 'splash') {
    renderSplashLoadSettings({
      resolution,
      settings: getLibraryLaunchSettingsForId(model.id)?.splash ?? {},
      onChange: (next) => {
        void saveLaunchPatch(model, { splash: Object.keys(next).length ? next : undefined }).catch((err: unknown) => {
          setStatus('err', err instanceof Error ? err.message : 'Could not save load settings');
        });
      },
      serve,
      onReload: serve?.status === 'running' ? () => reloadServe(serve, model) : undefined,
    }, basic, advanced);
    return;
  }

  if (model.format === 'MLX') {
    basic.append(el('p', 'models-muted', 'MLX loads this snapshot with its runtime defaults.'));
    advanced.append(el('p', 'models-muted', 'This engine uses its runtime defaults.'));
    return;
  }
  ensureLlamaVariant();
  const facts = ensureGgufGeometry(model);
  renderLoadConsole(
    {
      model,
      getDraft: () => draftFor(model.id),
      setDraft: (next) => persistDraft(model, next),
      hardware: getModelsState().hardware,
      trainCtx: Number(facts?.trainCtx) > 0 ? Number(facts?.trainCtx) : null,
      mtpCapable: mtpCapable(model),
      isMoe: isMoeModel(model) || model.isMoe === true,
      engine: {
        label: llamaEngineLabel,
        asymmetricKv: llamaAsymmetricKv,
        extraKvTypes: llamaExtraKvTypes,
        devices: resolveLlamaDeviceInventory(
          llamaDeviceInventory,
          getModelsState().hardware as unknown as Record<string, unknown>,
          llamaVariant,
        ),
      },
      draftModels: draftModelOptions(model),
      loadDurationMs: loadDurationMs(model),
      serve,
      tabCount: chrome.tabCount,
      footerNote: chrome.footerNote,
      resetButton: chrome.resetButton,
      onReload: serve?.status === 'running'
        ? () => reloadServe(serve, model)
        : undefined,
    },
    basic,
    advanced,
  );
  const range = basic.querySelector<HTMLInputElement>('input[type="range"]');
  if (range) bindLaunchRangeLifecycle(range);
}

/** Load a running model again, so that changed settings apply. */
function reloadServe(serve: ServeRecord, model: LibraryModel): void {
  void (async () => {
    try {
      if (!await ensureRuntimeForModel(model)) return;
      await unloadServe(serve.id);
      await loadModel(model, { ...settingsFor(model) });
    } catch (err) {
      setStatus('err', err instanceof Error ? err.message : 'Reload failed');
    }
  })();
}

/** A load in progress: its phase, a real percentage when the server reports one, and the ETA. */
function loadProgressBlock(load: LoadProgress): HTMLElement {
  const block = el('div', 'lc-progress');
  block.setAttribute('role', 'status');
  const head = el('div', 'lc-progress__head');
  const percent = load.percent != null ? `${Math.round(load.percent)}%` : '';
  const eta = load.etaMs != null && load.etaMs > 0 ? ` · about ${Math.max(1, Math.round(load.etaMs / 1000))} s left` : '';
  head.append(el('span', 'lc-progress__phase', load.phase || 'Loading'), el('span', 'lc-mono lc-muted', `${percent}${eta}`));
  const bar = el('div', 'lc-progress__bar');
  const fill = el('div', 'lc-progress__fill');
  if (load.percent != null) fill.style.width = `${Math.max(2, Math.min(100, load.percent))}%`;
  else bar.classList.add('is-indeterminate');
  bar.append(fill);
  block.append(head, bar, el('p', 'lc-help lc-help--quiet', 'Changes you make now apply to the next load.'));
  return block;
}

/** Flags the running (or failed) process was actually started with. */
function appendLoadedWithBlock(
  body: HTMLElement,
  settings: LlamaServeSettings | null | undefined,
  emptyHint: string,
): void {
  const block = el('section', 'models-inspector__block');
  block.appendChild(el('h3', 'models-block__label', 'Loaded with'));

  if (!settings) {
    block.appendChild(el('p', 'models-muted', emptyHint));
    body.appendChild(block);
    return;
  }

  const list = el('dl', 'models-info-list');
  list.append(
    infoRow('Context', settings.ctx != null ? String(settings.ctx) : '—'),
    infoRow(
      'GPU layers',
      settings.n_gpu_layers === 0
        ? 'CPU only'
        : settings.n_gpu_layers != null
          ? String(settings.n_gpu_layers)
          : settings.fit_mode === 'manual'
            ? '—'
            : 'Auto',
    ),
    infoRow(
      'KV cache',
      settings.cache_type_k || settings.cache_type_v
        ? `K ${settings.cache_type_k ?? settings.cache_type ?? 'f16'} / V ${settings.cache_type_v ?? settings.cache_type ?? 'f16'}`
        : (settings.cache_type ?? '—'),
    ),
    infoRow('Fit', settings.fit_mode === 'manual' ? 'Manual' : 'Auto'),
    infoRow('Parallel', String(settings.parallel ?? 1)),
  );
  const extras: Array<[string, string]> = [];
  if (settings.flash_attn) extras.push(['Flash attention', settings.flash_attn]);
  if (settings.threads != null) extras.push(['Threads', String(settings.threads)]);
  if (settings.batch_size != null) extras.push(['Batch', String(settings.batch_size)]);
  if (settings.ubatch_size != null) extras.push(['Micro-batch', String(settings.ubatch_size)]);
  if (settings.kv_unified != null) extras.push(['Unified KV', settings.kv_unified ? 'On' : 'Off']);
  if (settings.kv_offload === false) extras.push(['KV offload', 'Off']);
  if (settings.ctx_checkpoints != null) {
    extras.push(['Context checkpoints', String(settings.ctx_checkpoints)]);
  }
  if (settings.swa_full) extras.push(['SWA cache', 'Full size']);
  if (settings.context_shift != null) {
    extras.push(['Context shift', settings.context_shift ? 'On' : 'Off']);
  }
  if (settings.n_cpu_moe != null) extras.push(['MoE on CPU', String(settings.n_cpu_moe)]);
  if (settings.seed != null) extras.push(['Seed', String(settings.seed)]);
  if (settings.rope_freq_base != null) {
    extras.push(['RoPE base', String(settings.rope_freq_base)]);
  }
  if (settings.rope_freq_scale != null) {
    extras.push(['RoPE scale', String(settings.rope_freq_scale)]);
  }
  if (settings.spec_type && settings.spec_type !== 'none') {
    extras.push(['Speculative', settings.spec_type]);
    if (settings.spec_draft_model) {
      extras.push(['Draft model', settings.spec_draft_model.split(/[\/]/).pop() ?? '']);
    }
  }
  if (settings.device) extras.push(['Devices', settings.device]);
  if (settings.split_mode) extras.push(['Split', settings.split_mode]);
  if (settings.tensor_split) extras.push(['Tensor split', settings.tensor_split]);
  for (const [label, value] of extras) list.appendChild(infoRow(label, value));
  block.appendChild(list);
  body.appendChild(block);
}

/**
 * mlx-lm has no llamaSettings. Empty llamaSettings must not read as a broken serve.
 */
function appendMlxLoadedWithBlock(
  body: HTMLElement,
  serve: ServeRecord,
  model: LibraryModel | null | undefined,
): void {
  const block = el('section', 'models-inspector__block');
  block.appendChild(el('h3', 'models-block__label', 'Loaded with'));
  const rows = mlxLoadedWithRows(serve.mlxSettings, {
    quant: model?.quant ?? null,
    contextLength: model?.contextLength ?? null,
  });
  if (!rows.length) {
    block.appendChild(
      el('p', 'models-muted', 'Load the model to see the snapshot this serve is running.'),
    );
    body.appendChild(block);
    return;
  }
  const list = el('dl', 'models-info-list');
  for (const row of rows) list.appendChild(infoRow(row.label, row.value));
  block.appendChild(list);
  body.appendChild(block);
}

/** What a Splash session runs with, as its server reported it. */
function appendSplashLoadedWithBlock(body: HTMLElement, serve: ServeRecord): void {
  const settings = serve.splashSettings;
  const block = el('section', 'models-inspector__block');
  block.appendChild(el('h3', 'models-block__label', 'Loaded with'));
  if (!settings) {
    block.appendChild(el('p', 'models-muted', 'No settings were recorded for this session.'));
    body.appendChild(block);
    return;
  }
  const list = el('dl', 'models-info-list');
  list.append(
    infoRow('Splash', settings.version ?? '—'),
    infoRow('Model family', settings.family ?? '—'),
    infoRow('Assistant', settings.assistant?.split('/').pop() ?? '—'),
    infoRow('Context', settings.context ? `${settings.context.toLocaleString('en-US')} tokens` : '—'),
    infoRow('Context memory', (settings.kv_format ?? '—').toUpperCase()),
    infoRow('Images', settings.vision ? 'On' : 'Off'),
    infoRow('Requests at once', String(settings.concurrent ?? 1)),
  );
  block.appendChild(list);
  body.appendChild(block);
}

function appendRuntimeSnapshot(body: HTMLElement, serve: ServeRecord, model: LibraryModel | null): void {
  const details = inspectorDisclosure(`${serve.id}:runtime`, 'Runtime snapshot');
  details.appendChild(el('p', 'models-details__help', 'Values used for this session. Load settings apply the next time you load the model.'));
  if (serve.runtime === 'mlx-lm') {
    appendMlxLoadedWithBlock(details, serve, model);
  } else if (serve.runtime === 'splash') {
    appendSplashLoadedWithBlock(details, serve);
  } else {
    appendLoadedWithBlock(
      details,
      serve.llamaSettings as LlamaServeSettings | null | undefined,
      'No launch flags were recorded for this session.',
    );
  }
  body.appendChild(details);
}

function renderInferenceTab(model: LibraryModel, body: HTMLElement): void {
  const serve = getInspectedServe() ?? serveForModel(model);
  const samplerBlock = el('section', 'models-inspector__block models-inspector__sampler');
  samplerBlock.append(
    el('h3', 'models-details__section-title', 'Response sampling'),
    el(
      'p',
      'models-muted',
      'Saved for this model. Empty fields use your global sampler.',
    ),
  );

  const aliases = [
    serve?.modelLabel,
    serve?.modelPath,
    model.id,
    model.path ?? undefined,
    model.name,
    model.fileName ?? undefined,
  ].filter((value): value is string => Boolean(value?.trim()));

  const stored = samplerDrafts.has(model.id) ? samplerDrafts.get(model.id) : getLibrarySamplerForId(model.id);
  const samplerFields = buildSamplerFieldInputs(stored, {
    includeMaxTokens: true,
    emptyPlaceholder: 'Inherit',
    idPrefix: 'models-inference',
  });
  samplerBlock.appendChild(samplerFields.root);

  let skipAutoSave = true;
  const persistSampler = (): void => {
    if (skipAutoSave) return;
    const fields = samplerFields.readPatch();
    // Stop sequences have no inspector input and must survive edits here.
    const patch = stored?.stop ? { ...fields, stop: stored.stop } : fields;
    samplerDrafts.set(model.id, patch);
    void saveLibraryInferenceSampler({
      libraryId: model.id,
      sampler: patch,
      aliases,
    })
      .then(() => {
        if (samplerDrafts.get(model.id) === patch) samplerDrafts.delete(model.id);
      })
      .catch((err: unknown) => {
        setStatus('err', err instanceof Error ? err.message : 'Could not save sampling settings');
      });
  };
  samplerFields.root.addEventListener('change', persistSampler);
  queueMicrotask(() => {
    skipAutoSave = false;
  });

  const family = recommendedSamplerFamily(model.repoId, model.name, model.fileName);
  if (family) {
    const presets = el('div', 'models-sampler-presets');
    const label = el('label', 'settings-field-label', 'Recommended preset');
    const select = el('select', 'settings-sampler-field__input');
    select.id = 'models-sampler-preset';
    select.setAttribute('aria-describedby', 'models-sampler-preset-hint');
    label.htmlFor = select.id;
    for (const preset of family.presets) {
      const option = el('option', '', preset.label);
      option.value = preset.id;
      select.appendChild(option);
    }
    const controls = el('div', 'models-sampler-presets__controls');
    const apply = textButton('Apply preset', () => {
      const preset = family.presets.find((entry) => entry.id === select.value);
      if (!preset) return;
      samplerFields.setValues(applyModelSamplerPreset(samplerFields.readPatch(), preset));
      skipAutoSave = false;
      persistSampler();
    });
    controls.append(select, apply);
    const hint = el('p', 'models-muted', 'Apply a preset, then adjust any field.');
    hint.id = 'models-sampler-preset-hint';
    const source = el('a', 'models-muted', 'Model guidance');
    source.href = family.source;
    source.target = '_blank';
    source.rel = 'noopener noreferrer';
    presets.append(label, controls, hint, source);
    samplerBlock.insertBefore(presets, samplerFields.root);
  } else {
    samplerBlock.insertBefore(
      el('p', 'models-muted', 'No recommended preset for this model. Set your own values below.'),
      samplerFields.root,
    );
  }

  const links = el('div', 'models-link-row');
  links.append(
    textButton('Global sampler', () => openSection('sampler')),
    textButton('Thinking', () => openSection('thinking')),
  );
  samplerBlock.appendChild(links);
  body.appendChild(samplerBlock);
}

function openSection(section: string): void {
  void import('../models-page').then((m) => {
    m.openModels(section as import('../models-page').ModelsSectionId);
  });
}

function renderFooter(model: LibraryModel, footer: HTMLElement): void {
  const serve = serveForModel(model);
  const state = getModelsState();
  const load = state.loads.find((l) => l.modelId === model.id);

  if (load && !load.error) {
    const btn = textButton('Cancel load', () => {
      void unloadServe(load.serveId).catch((err: unknown) => {
        setStatus('err', err instanceof Error ? err.message : 'Could not stop the runtime');
      });
    });
    footer.appendChild(btn);
    return;
  }

  if (serve && (serve.status === 'running' || serve.status === 'starting' || serve.status === 'unhealthy')) {
    footer.appendChild(
      textButton(
        'Eject',
        () => {
          void unloadServe(serve.id).catch((err: unknown) => {
            setStatus('err', err instanceof Error ? err.message : 'Eject failed');
          });
        },
        'danger',
      ),
    );
    return;
  }

  if (!model.servable) return;

  const blocked = model.format === 'GGUF' && engineForModel(model)?.engine !== 'splash'
    ? launchValidationError(draftFor(model.id), mtpCapable(model)) : null;
  if (blocked) {
    footer.appendChild(el('p', 'models-hint models-hint--warning', blocked));
  }

  const retry = Boolean(serve && isRetryableServeStatus(serve.status));
  const retryLabel = serve && retry ? retryLabelForServe(serve) : 'Try again';
  const loadBtn = textButton(
    retry ? retryLabel : 'Load model',
    () => {
      loadBtn.disabled = true;
      loadBtn.textContent = 'Starting…';
      void (async () => {
        try {
          if (!(await ensureRuntimeForModel(model))) {
            loadBtn.disabled = false;
            loadBtn.textContent = retry ? retryLabel : 'Load model';
            return;
          }
          const base = model.source === 'ollama' ? undefined : settingsFor(model);
          const payload =
            retry && serve ? settingsForServeRetry(serve, base ?? {}) : base;
          await loadModel(model, payload);
        } catch (err) {
          setStatus('err', err instanceof Error ? err.message : 'Load failed');
          loadBtn.disabled = false;
          loadBtn.textContent = retry ? retryLabel : 'Load model';
        }
      })();
    },
    'primary',
  );
  if (blocked) {
    loadBtn.disabled = true;
    loadBtn.title = blocked;
  }
  footer.appendChild(loadBtn);
}

/** Redraw the inspector from current store state. */
export function render(): void {
  const host = root();
  if (!host) return;
  // An explicit selection already reads current state. Do not let its queued store
  // redraw replace the newly focused tab or the control returned from the popover.
  inspectorRenderRevision += 1;
  if (inspectorRenderRaf != null) {
    window.cancelAnimationFrame(inspectorRenderRaf);
    inspectorRenderRaf = null;
  }

  if (launchRangeHasFocus()) {
    inspectorRenderDeferred = true;
    return;
  }
  inspectorRenderDeferred = false;
  inspectorStoreKey = storeRenderKey();

  const inspected = getInspectedServe();
  const model = getSelectedModel();
  host.classList.toggle('models-inspector--details', activeTab !== 'load' || !model);

  if (!model && host.closest('.models-load-popover')) {
    closeLoadSettingsPopover();
    return;
  }

  if (activeTab === 'load' && model) {
    openLoadSettingsPopover(host, () => {
      activeTab = tabBeforeLoad;
      render();
    });
    host.classList.remove('is-empty');
    const head = el('header', 'models-load-popover__head');
    const top = el('div', 'models-load-popover__top');
    const heading = el('div', 'models-load-popover__heading');
    const title = el('h2', 'models-load-popover__title', 'Load settings');
    title.id = 'modelsLoadSettingsTitle';
    heading.append(title, el('p', 'models-load-popover__model', `${model.name} · ${model.quant || model.format} · ${formatBytes(model.sizeBytes)}`));
    top.append(heading, iconButton('cross-small', 'Close load settings', closeLoadSettingsPopover));
    const strip = el('div', 'models-load-popover__strip');
    const engineHost = el('div', 'models-load-popover__engine');
    strip.append(engineHost);
    head.append(top, strip);
    const scrollTop = host.querySelector('.models-inspector__body')?.scrollTop ?? 0;
    const body = el('div', 'models-inspector__body');
    const footer = el('footer', 'models-inspector__footer');
    const footerNote = el('p', 'models-load-popover__save-note', 'Changes save automatically and apply on your next load.');
    footer.appendChild(footerNote);
    const defaults = textButton('Use defaults', () => {
      const timer = launchSaveTimers.get(model.id);
      if (timer) clearTimeout(timer);
      launchSaveTimers.delete(model.id);
      draftSettings.delete(model.id);
      const saved = getLibraryLaunchSettingsForId(model.id);
      defaults.disabled = true;
      const settings = engineForModel(model)?.engine === 'splash'
        ? { ...saved, splash: undefined }
        : { engine: saved?.engine, splash: saved?.splash, lastLoadMs: saved?.lastLoadMs, lastWeightsBytes: saved?.lastWeightsBytes };
      void saveLibraryLaunchSettings({ libraryId: model.id, settings })
        .then(() => { render(); return refreshEngines([model.id]); })
        .catch((err: unknown) => {
          setStatus('err', err instanceof Error ? err.message : 'Could not restore defaults');
          defaults.disabled = false;
        });
    });
    defaults.title = 'Put every setting back on Auto';
    renderLoadTab(model, body, {
      tabsHost: strip,
      engineHost,
      tabCount: el('span'),
      footerNote,
      resetButton: defaults,
    });
    strip.append(engineHost);
    footer.appendChild(defaults);
    renderFooter(model, footer);
    host.replaceChildren(head, body, footer);
    body.scrollTop = scrollTop;
    return;
  }

  if (!model && inspected) {
    host.classList.remove('is-empty');
    renderServeOnlyInspector(host, inspected);
    return;
  }

  host.classList.toggle('is-empty', !model);

  if (!model) {
    host.replaceChildren(inspectorHead(null), inspectorEmpty());
    return;
  }

  const serve = serveForModel(model);
  const loading = getModelsState().loads.some((load) => load.modelId === model.id && !load.error);
  const head = inspectorHead(model, serve, loading);

  const tabs = el('div', 'models-inspector__tabs');
  tabs.setAttribute('role', 'tablist');
  tabs.setAttribute('aria-label', 'Model details');
  const sideTabs: InspectorTab[] = ['info', 'inference'];
  for (const id of sideTabs) {
    const meta = TAB_LABELS[id];
    const tab = el('button', 'models-tab', meta.label);
    tab.type = 'button';
    tab.id = `modelsInspectorTab-${id}`;
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-selected', String(activeTab === id));
    tab.setAttribute('aria-controls', 'modelsInspectorPanel');
    tab.tabIndex = activeTab === id ? 0 : -1;
    tab.addEventListener('click', () => {
      showModelInInspector(model.id, id);
    });
    tab.addEventListener('keydown', (event) => {
      const index = sideTabs.indexOf(id);
      const next = event.key === 'ArrowRight' ? sideTabs[(index + 1) % sideTabs.length]
        : event.key === 'ArrowLeft' ? sideTabs[(index + sideTabs.length - 1) % sideTabs.length]
          : event.key === 'Home' ? sideTabs[0] : event.key === 'End' ? sideTabs[sideTabs.length - 1] : null;
      if (!next) return;
      event.preventDefault();
      showModelInInspector(model.id, next);
    });
    tabs.appendChild(tab);
  }

  const body = el('div', 'models-inspector__body');
  body.id = 'modelsInspectorPanel';
  body.setAttribute('role', 'tabpanel');
  body.setAttribute('aria-labelledby', `modelsInspectorTab-${activeTab}`);
  body.tabIndex = 0;
  if (activeTab === 'info') {
    appendInspectorOverview(body, model, serve);
    if (serve) appendRuntimeSnapshot(body, serve, model);
  } else renderInferenceTab(model, body);

  const footer = el('footer', 'models-inspector__footer');
  if (model.servable) {
    const settings = textButton('Load settings', () => showModelInInspector(model.id, 'load'));
    settings.id = 'modelsInspectorLoadSettings';
    settings.prepend(icon('settings-sliders'));
    footer.appendChild(settings);
  }
  renderFooter(model, footer);

  host.replaceChildren(head, tabs, body, footer);
}

/** Inspector for a serve that has no matching library row (JIT / path mismatch). */
function renderServeOnlyInspector(host: HTMLElement, serve: ServeRecord): void {
  const head = inspectorHead(null, serve);
  const body = el('div', 'models-inspector__body');
  appendInspectorConnection(body, serve);
  body.appendChild(el('p', 'models-details__notice', 'This session has no matching model in My Models.'));
  if (serve.modelPath) body.append(el('p', 'models-details__field-label', 'Local path'),
    // Keep unregistered sessions inspectable even when their source folder is no longer scanned.
    el('p', 'models-details__filename', serve.modelPath));
  appendRuntimeSnapshot(body, serve, null);

  const footer = el('footer', 'models-inspector__footer');
  if (serve.status === 'running' || serve.status === 'starting' || serve.status === 'unhealthy') {
    footer.appendChild(
      textButton(
        'Eject',
        () => {
          void unloadServe(serve.id).catch((err: unknown) => {
            setStatus('err', err instanceof Error ? err.message : 'Eject failed');
          });
        },
        'danger',
      ),
    );
  }
  host.replaceChildren(head, body, footer);
}

/** Coalesce re-renders onto the next frame. */
function inspectorServeView(serve: ServeRecord | undefined): object | undefined {
  return serve && {
    id: serve.id,
    status: serve.status,
    runtime: serve.runtime,
    modelLabel: serve.modelLabel,
    modelPath: serve.modelPath,
    baseUrl: serve.baseUrl,
    llamaSettings: serve.llamaSettings,
    mlxSettings: serve.mlxSettings,
    splashSettings: serve.splashSettings,
    failure: serve.failure,
    error: serve.error,
    exitCode: serve.exitCode,
  };
}

/** Telemetry and load percentages do not change inspector controls. */
function storeRenderKey(): string {
  const state = getModelsState();
  const model = getSelectedModel();
  return JSON.stringify({
    model,
    engine: model ? engineForModel(model) : undefined,
    selectedServeId: state.selectedServeId,
    inspectedServe: inspectorServeView(getInspectedServe()),
    modelServe: inspectorServeView(model ? serveForModel(model) : undefined),
    loads: state.loads.filter((load) => load.modelId === model?.id)
      .map((load) => [load.serveId, load.error]),
    hardware: activeTab === 'load' ? state.hardware : undefined,
    draftModels: model && activeTab === 'load' ? draftModelOptions(model) : undefined,
  });
}

function onModelsStoreUpdate(): void {
  if (storeRenderKey() !== inspectorStoreKey) scheduleInspectorRender();
}

function scheduleInspectorRender(): void {
  if (inspectorRenderRaf != null) return;
  const revision = inspectorRenderRevision;
  inspectorRenderRaf = window.requestAnimationFrame(() => {
    if (revision !== inspectorRenderRevision) return;
    inspectorRenderRaf = null;
    render();
  });
}

/** Wire the inspector to the store (idempotent). */
export function initInspector(): void {
  // Fire-and-forget, as in main.ts: a failed read (server unreachable) leaves the
  // sync getters on localStorage instead of raising an unhandled rejection.
  void loadLibraryInferencePrefs().catch(() => undefined);
  void loadLibraryLaunchPrefs().then(() => {
    scheduleInspectorRender();
  }, () => undefined);
  if (bound) {
    render();
    return;
  }
  bound = true;
  subscribeModelsStore(onModelsStoreUpdate);
  render();
}

/** Select a library row and show the inspector (opens the panel when hidden). */
export function showModelInInspector(modelId: string, tab: InspectorTab = 'info'): void {
  if (tab === 'load' && activeTab !== 'load') {
    tabBeforeLoad = getSelectedModel()?.id === modelId ? activeTab : 'info';
  }
  if (tab !== 'load') closeLoadSettingsPopover();
  selectModel(modelId);
  activeTab = tab;
  if (tab !== 'load' || !getSelectedModel()) setModelsInspectorOpen(true);
  render();
  queueMicrotask(() => {
    if (activeTab !== tab) return;
    const host = root();
    if (!host) return;
    host.querySelector<HTMLButtonElement>(activeTab === 'load' ? '[aria-label="Close load settings"]' : '[role="tab"][aria-selected="true"]')?.focus();
  });
}

/** Open the inspector on a Local Server card. */
export function showServeInInspector(serveId: string): void {
  closeLoadSettingsPopover();
  selectServe(serveId);
  activeTab = 'info';
  document.getElementById('modelsView')?.classList.add('is-runtime-inspector');
  setModelsInspectorOpen(true);
  render();
  queueMicrotask(() => {
    const host = root();
    if (!host) return;
    host.querySelector<HTMLButtonElement>('[role="tab"][aria-selected="true"], [aria-label="Close model details"]')?.focus();
  });
}

/** Open the inspector on a specific tab for the current selection. */
export function showInspectorTab(tab: InspectorTab): void {
  const id = getModelsState().selectedId;
  if (!id) {
    activeTab = tab;
    setModelsInspectorOpen(true);
    render();
    return;
  }
  showModelInInspector(id, tab);
}
