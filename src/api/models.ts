import { setProviderCatalogResults } from '../providers/provider-health';
import { setModelCatalogEntries } from '../models/selection';
import { modelCache, modelsFetchAbort, setModelsFetchAbort } from '../app-state';
import { isServerStorageMode } from '../config/storage-mode';
import { buildTopBarModelOptionHtml, escapeHtml, formatModelLabel } from '../lib/format-model-label';
import { notifyModelInventory } from '../models/inventory-events';
import {
  applyModelSelectValueToChat,
  decodeModelSelectKey,
  encodeModelSelectKey,
  findFirstSelectKeyForCanonicalModelId,
  resolveModelSelectValueForChat,
} from '../lib/model-select-key';
import { contextLengthFromModelRow } from '../lib/context-length';
import {
  fetchModelsForAllProviders,
  type ProviderModelsResult,
} from '../providers/fetch-all-models';
import { fetchModelsForProvider, ModelCatalogPendingError } from '../providers/fetch-models';
import type { ProviderListResponse, ProviderPublic } from '../providers/types';
import {
  providerIdsForModelSelectValues,
  takeUnreachableProvidersToReport,
  unreachableProvidersMessage,
} from '../providers/reachability-notice';
import { noticesHeldForSetup } from '../onboarding/notice-hold';
import { providerSupportsModelLoadUnload } from '../providers/capabilities';
import { resolveProviderEndpoints } from '../providers/resolve';
import { listProviders } from '../providers/store';
import {
  getActiveChat,
  scheduleSaveSessions,
  sessionState,
  touchChat,
} from '../state/sessions';
import { isModelLoaded } from './model-loaded-state';
import type { ModelInfo } from '../types';

export { contextLengthFromModelRow } from '../lib/context-length';
import {
  beginModelLoadUnload,
  endModelLoadUnload,
  getModelLoadUnloadPhase,
  getModelLoadUnloadTargetSelectValue,
  isModelLoadUnloadBusy,
  setModelLoadUnloadButtonBusy,
  setModelLoadUnloadButtonIdle,
} from '../ui/model-load-unload-button';
import { updateModelStateDot } from '../ui/model-state-dot';
import { resolveModelHostFilterLoadUnloadValue } from '../ui/model-host-filter-context';
import {
  catalogCapabilitiesFromRow,
  fetchProviderCapabilities,
  mergeCapabilitiesIntoModelCache,
} from '../providers/model-capabilities';
import {
  scheduleCapabilityProbeForSelectValue,
  scheduleFirstLoadCapabilityProbes,
} from '../providers/first-load-probe';
import { syncComposerReasoningEffortFromActiveChat } from '../ui/composer-reasoning-effort';
import { syncModelSelectPicker } from '../ui/model-select-picker';
import {
  loadDefaultModelValue,
  readPersistedDefaultModelValue,
  resolveDefaultModelSelectValue,
} from '../ui/default-model';
import { loadModelReasoningDefaults } from '../config/model-reasoning-defaults';
import {
  decodeLibraryModelSelectKey,
  omitLocalRuntimeCatalogModels,
  fetchLibraryModelSelectMerge,
  LIBRARY_MODEL_PROVIDER_ID,
  loadLibraryModelFromPicker,
  unloadLibraryModelFromPicker,
} from '../models/model-select-library';
import { renderSidebar } from '../ui/sidebar';
import { setStatus } from '../ui/status';
import { refreshMetricsStripForChat, updateStrip } from '../ui/stats';

export { modelCache };
export { isModelLoaded } from './model-loaded-state';

import type { LmModelRecord } from '../types';

// ── Resolve ──────────────────────────────────────────────────────────────────

/** Resolve a cached row for the top-bar value (composite key) or canonical id + chat provider. */
export function getModelRowForSelectOrCanonicalId(modelIdOrKey: string): LmModelRecord | undefined {
  const trimmed = modelIdOrKey.trim();
  if (!trimmed) return undefined;
  const direct = modelCache.get(trimmed);
  if (direct) return direct;
  const decoded = decodeModelSelectKey(trimmed);
  if (decoded) {
    return modelCache.get(encodeModelSelectKey(decoded.providerId, decoded.modelId));
  }
  try {
    const pid = getActiveChat().providerId?.trim();
    if (pid) {
      const byChat = modelCache.get(encodeModelSelectKey(pid, trimmed));
      if (byChat) return byChat;
    }
  } catch {}
  const k = findFirstSelectKeyForCanonicalModelId(modelCache.keys(), trimmed);
  return k ? modelCache.get(k) : undefined;
}

/** Merge cached model row with optional fields from a chat completion response. */
export function resolveModelInfo(modelIdOrKey: string, fromResponse?: ModelInfo | null): ModelInfo {
  const cached = getModelRowForSelectOrCanonicalId(modelIdOrKey);
  const fromCache: ModelInfo = cached
    ? {
        arch: cached.arch,
        quant: cached.quantization,
        context_length: contextLengthFromModelRow(cached),
      }
    : {};
  const merged = { ...fromCache, ...(fromResponse || {}) };
  if (fromCache.context_length != null) {
    merged.context_length = fromCache.context_length;
  }
  return merged;
}

/**
 * Refresh model-info cells on the metrics strip without wiping last-turn tokens/timing.
 * Catalog and capability probes used to call `updateStrip({}, {})`, which blanked the strip
 * whenever models refreshed even though the chat still had usage.
 */
export function showCachedModelInfo(): void {
  const modelIdOrKey = (document.getElementById('modelSelect') as HTMLSelectElement | null)?.value;
  if (!modelIdOrKey) return;
  try {
    refreshMetricsStripForChat(getActiveChat());
  } catch {
    updateStrip({}, {}, resolveModelInfo(modelIdOrKey));
  }
}

function optionForModelSelectValue(
  sel: HTMLSelectElement,
  selectValue: string,
): HTMLOptionElement | undefined {
  const key = selectValue.trim();
  if (!key) return undefined;
  return [...sel.options].find((o) => o.value === key);
}

/** True when load/unload is available for this catalog row (server mode + provider). */
export function supportsLoadUnloadForSelectValue(
  sel: HTMLSelectElement,
  selectValue: string,
): boolean {
  if (!isServerStorageMode()) return false;
  const libraryId = decodeLibraryModelSelectKey(selectValue);
  if (libraryId) return true;
  const opt = optionForModelSelectValue(sel, selectValue);
  return opt?.getAttribute('data-supports-load-unload') === '1';
}

/** Sync the menu-level Load/Unload action against the model it targets. */
export function syncModelMenuLoadUnloadAction(btn: HTMLButtonElement): void {
  const sel = document.getElementById('modelSelect') as HTMLSelectElement | null;
  const raw = sel ? resolveModelHostFilterLoadUnloadValue(btn) : '';
  if (!sel || !raw) {
    btn.hidden = true;
    return;
  }

  if (isModelLoadUnloadBusy() && getModelLoadUnloadTargetSelectValue() === raw) {
    btn.hidden = false;
    setModelLoadUnloadButtonBusy(btn, getModelLoadUnloadPhase());
    return;
  }

  if (!supportsLoadUnloadForSelectValue(sel, raw)) {
    btn.hidden = true;
    return;
  }

  btn.hidden = false;
  const row = getModelRowForSelectOrCanonicalId(raw);
  const loaded = row ? isModelLoaded(row.state) : false;
  setModelLoadUnloadButtonIdle(btn, loaded, true);
  btn.disabled = isModelLoadUnloadBusy();
}

// ── Buttons ──────────────────────────────────────────────────────────────────

/** Update the Load/Unload action in every open model menu. */
export function updateModelLoadUnloadButtons(): void {
  // Deferred picker refreshes can finish after the UI has been torn down.
  if (typeof document === 'undefined') return;
  for (const btn of document.querySelectorAll<HTMLButtonElement>(
    '.model-menu-action--load-unload',
  )) {
    syncModelMenuLoadUnloadAction(btn);
  }
}

async function postModelAction(url: string, body: Record<string, string>): Promise<void> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    cache: 'no-store',
  });
  if (!res.ok) {
    const text = await res.text();
    let message = `HTTP ${res.status}`;
    try {
      const json = JSON.parse(text) as { error?: string };
      if (json.error) message = json.error;
    } catch {
      if (text.trim()) message = text.slice(0, 200);
    }
    throw new Error(message);
  }
}

// ── Load ─────────────────────────────────────────────────────────────────────

/** Load a model via the given provider (v1 REST, proxied or direct). */
export async function loadModel(modelId: string, providerId: string): Promise<void> {
  const { providers } = await listProviders();
  const provider = providers.find((p) => p.id === providerId && p.enabled !== false);
  if (!provider) {
    throw new Error('Unknown provider');
  }
  if (!providerSupportsModelLoadUnload(provider)) {
    throw new Error('Provider does not support model load/unload');
  }
  if (!modelId.trim()) {
    throw new Error('No model selected');
  }

  const endpoints = resolveProviderEndpoints(provider);
  if (!endpoints.modelsLoadUrl) {
    throw new Error('Provider does not support model load/unload');
  }

  await postModelAction(endpoints.modelsLoadUrl, { model: modelId.trim() });
  notifyModelInventory();
  await fetchModels();
}

/** Unload a model instance via the given provider. */
export async function unloadModel(modelId: string, providerId: string): Promise<void> {
  const { providers } = await listProviders();
  const provider = providers.find((p) => p.id === providerId && p.enabled !== false);
  if (!provider) {
    throw new Error('Unknown provider');
  }
  if (!providerSupportsModelLoadUnload(provider)) {
    throw new Error('Provider does not support model load/unload');
  }
  if (!modelId.trim()) {
    throw new Error('No model selected');
  }

  const endpoints = resolveProviderEndpoints(provider);
  if (!endpoints.modelsUnloadUrl) {
    throw new Error('Provider does not support model load/unload');
  }

  await postModelAction(endpoints.modelsUnloadUrl, { instance_id: modelId.trim() });
  notifyModelInventory();
  await fetchModels();
}

/** Load a model for a specific #modelSelect option value (composite key or canonical id). */
export async function loadModelForSelectValue(selectValue: string): Promise<void> {
  if (isModelLoadUnloadBusy()) return;
  const raw = selectValue.trim();
  if (!raw) return;

  const libraryId = decodeLibraryModelSelectKey(raw);
  if (libraryId) {
    beginModelLoadUnload('load', raw);
    updateModelLoadUnloadButtons();
    updateModelStateDot(raw);
    syncModelSelectPicker();
    try {
      await loadLibraryModelFromPicker(libraryId);
      await fetchModels();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setStatus('err', message);
    } finally {
      endModelLoadUnload();
      updateModelLoadUnloadButtons();
      updateModelStateDot(raw);
      syncModelSelectPicker();
    }
    return;
  }

  const decoded = decodeModelSelectKey(raw);
  const modelId = decoded?.modelId ?? raw;
  const chat = getActiveChat();
  const providerId = decoded?.providerId ?? chat.providerId;
  if (!providerId) return;

  beginModelLoadUnload('load', raw);
  updateModelLoadUnloadButtons();
  updateModelStateDot(raw);
  syncModelSelectPicker();
  try {
    await loadModel(modelId, providerId);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    setStatus('err', message);
  } finally {
    endModelLoadUnload();
    updateModelLoadUnloadButtons();
    updateModelStateDot(raw);
    syncModelSelectPicker();
  }
}

/** Load the model currently selected in the topbar picker. */
export async function loadSelectedModel(): Promise<void> {
  const sel = document.getElementById('modelSelect') as HTMLSelectElement;
  await loadModelForSelectValue(sel.value);
}

/** Unload a model for a specific #modelSelect option value (composite key or canonical id). */
export async function unloadModelForSelectValue(selectValue: string): Promise<void> {
  if (isModelLoadUnloadBusy()) return;
  const raw = selectValue.trim();
  if (!raw) return;

  const libraryId = decodeLibraryModelSelectKey(raw);
  if (libraryId) {
    beginModelLoadUnload('unload', raw);
    updateModelLoadUnloadButtons();
    updateModelStateDot(raw);
    syncModelSelectPicker();
    try {
      await unloadLibraryModelFromPicker(libraryId);
      await fetchModels();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setStatus('err', message);
    } finally {
      endModelLoadUnload();
      updateModelLoadUnloadButtons();
      updateModelStateDot(raw);
      syncModelSelectPicker();
    }
    return;
  }

  const decoded = decodeModelSelectKey(raw);
  const modelId = decoded?.modelId ?? raw;
  const chat = getActiveChat();
  const providerId = decoded?.providerId ?? chat.providerId;
  if (!providerId) return;

  beginModelLoadUnload('unload', raw);
  updateModelLoadUnloadButtons();
  updateModelStateDot(raw);
  syncModelSelectPicker();
  try {
    await unloadModel(modelId, providerId);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    setStatus('err', message);
  } finally {
    endModelLoadUnload();
    updateModelLoadUnloadButtons();
    updateModelStateDot(raw);
    syncModelSelectPicker();
  }
}

/** Unload the model currently selected in the topbar picker. */
export async function unloadSelectedModel(): Promise<void> {
  const sel = document.getElementById('modelSelect') as HTMLSelectElement;
  await unloadModelForSelectValue(sel.value);
}

/** Load or unload the model for a specific #modelSelect option value. */
export async function toggleModelLoadForSelectValue(selectValue: string): Promise<void> {
  const raw = selectValue.trim();
  if (!raw) return;
  const row = getModelRowForSelectOrCanonicalId(raw);
  const loaded = row ? isModelLoaded(row.state) : false;
  if (loaded) {
    await unloadModelForSelectValue(raw);
  } else {
    await loadModelForSelectValue(raw);
  }
}

/** Load or unload the model currently selected in the topbar picker. */
export async function toggleSelectedModelLoad(): Promise<void> {
  const sel = document.getElementById('modelSelect') as HTMLSelectElement;
  await toggleModelLoadForSelectValue(sel.value);
}

// ── Select ───────────────────────────────────────────────────────────────────

/** Build optgroup HTML for all providers that returned at least one model. */
/** Subscriptions run by a model's own maker: their name for a model id wins everywhere. */
const MAKER_SUBSCRIPTIONS = new Set(['codex-cli', 'claude-code-cli']);

function makerModelNames(results: ProviderModelsResult[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const { provider, models } of results) {
    if (!MAKER_SUBSCRIPTIONS.has(provider.id)) continue;
    for (const model of models) {
      const name = model.display_name?.trim();
      if (name) names.set(model.id.toLowerCase(), name);
    }
  }
  return names;
}

function buildMultiProviderModelSelectInnerHtml(results: ProviderModelsResult[]): string {
  const chunks: string[] = [];
  const makerNames = makerModelNames(results);
  for (const { provider, models } of results) {
    if (models.length === 0) continue;
    const opts = models
      .map((m) =>
        buildTopBarModelOptionHtml({
          value: encodeModelSelectKey(provider.id, m.id),
          providerId: provider.id,
          providerLabel: provider.label,
          providerBaseUrl: provider.baseUrl,
          supportsModelLoadUnload: providerSupportsModelLoadUnload(provider),
          hidden: Boolean(m.alias_of),
          model: { id: m.id, display_name: makerNames.get(m.id.toLowerCase()) ?? m.display_name, quantization: m.quantization, state: m.state },
        }),
      )
      .join('');
    chunks.push(`<optgroup label="${escapeHtml(provider.label)}">${opts}</optgroup>`);
  }
  return chunks.join('');
}

/** Options for {@link populateMultiProviderModelSelect}. */
export interface PopulateMultiProviderModelSelectOptions {
  refresh?: boolean;
  selectedProviderId?: string;
  selectedModelId?: string;
  includeEmptyOption?: boolean;
  emptyLabel?: string;
  signal?: AbortSignal;
}

export async function populateMultiProviderModelSelect(
  select: HTMLSelectElement,
  options?: PopulateMultiProviderModelSelectOptions,
): Promise<ProviderModelsResult[] | null> {
  const signal = options?.signal;
  const emptyLabel = options?.emptyLabel ?? '(use menubar default)';
  const sync = () => { if (select.isConnected) syncModelSelectPicker(); };

  select.innerHTML = '<option value="">Loading models…</option>';
  sync();

  try {
    const { providers } = await listProviders();
    const { loadRouterConfig, routerOptions } = await import('../models/routers');
    const routerConfig = await loadRouterConfig().catch(() => null);
    signal?.throwIfAborted();
    const enabled = providers.filter((p) => p.enabled !== false);

    if (enabled.length === 0) {
      select.innerHTML = '<option value="">No providers configured</option>';
      if (routerConfig) routerOptions(select, routerConfig);
      sync();
      return null;
    }

    let results = await fetchModelsForAllProviders(enabled, signal ?? new AbortController().signal, { refresh: options?.refresh });
    signal?.throwIfAborted();
    // Unreachable providers stay listed, dimmed, with what to do about them.
    setProviderCatalogResults(results);
    // Never list llama.cpp / mlx-lm catalogs — My Models is the only picker surface.
    results = omitLocalRuntimeCatalogModels(results);

    const libraryMerge = await fetchLibraryModelSelectMerge(signal).catch(() => null);
    signal?.throwIfAborted();

    const withModels = results.filter((r) => r.models.length > 0);
    const providerModelCount = withModels.reduce((n, r) => n + r.models.length, 0);
    const libraryCount = libraryMerge?.cacheEntries.length ?? 0;
    const totalModels = providerModelCount + libraryCount;

    if (totalModels === 0) {
      select.innerHTML = results.some(result => result.retryAfterMs !== undefined)
        ? '<option value="">Waiting for Codex models…</option>'
        : '<option value="">No models found</option>';
      if (routerConfig) routerOptions(select, routerConfig);
      sync();
      return results;
    }

    let innerHtml = buildMultiProviderModelSelectInnerHtml(results);
    if (libraryMerge?.optgroupHtml) {
      innerHtml = `${innerHtml}${libraryMerge.optgroupHtml}`;
    }
    if (options?.includeEmptyOption) {
      innerHtml = `<option value="">${escapeHtml(emptyLabel)}</option>${innerHtml}`;
    }
    select.innerHTML = innerHtml;
    sync();

    modelCache.clear();
    for (const { provider, models } of results) {
      for (const m of models) {
        const key = encodeModelSelectKey(provider.id, m.id);
        modelCache.set(key, { ...m, capabilities: catalogCapabilitiesFromRow(m, provider.apiKind) });
      }
    }
    if (libraryMerge) {
      for (const { key, row } of libraryMerge.cacheEntries) {
        modelCache.set(key, {
          ...row,
          capabilities: catalogCapabilitiesFromRow(row),
        });
      }
    }

    for (const { provider, error, retryAfterMs } of results) {
      if (error || retryAfterMs !== undefined || provider.enabled === false || signal?.aborted) continue;
      try {
        const capsFile = await fetchProviderCapabilities(provider.id, signal);
        signal?.throwIfAborted();
        mergeCapabilitiesIntoModelCache(capsFile);
      } catch {}
    }
    signal?.throwIfAborted();

    scheduleFirstLoadCapabilityProbes(
      results,
      collectInUseModelBindings(
        options?.selectedProviderId && options?.selectedModelId
          ? [{ providerId: options.selectedProviderId, modelId: options.selectedModelId }]
          : undefined,
      ),
    );

    const pid = options?.selectedProviderId?.trim();
    const mid = options?.selectedModelId?.trim();
    if (pid && mid) {
      const want = encodeModelSelectKey(pid, mid);
      if ([...select.options].some((opt) => opt.value === want)) {
        select.value = want;
      } else if (options?.includeEmptyOption) {
        select.value = '';
      }
    } else if (options?.includeEmptyOption) {
      select.value = '';
    }

    if (routerConfig) {
      routerOptions(select, routerConfig);
      if (pid === 'minnow-router' && mid) select.value = encodeModelSelectKey(pid, mid);
    }
    sync();
    return results;
  } catch (err) {
    const e = err as { name?: string };
    if (e && e.name === 'AbortError') return null;
    select.innerHTML = '<option value="">Cannot reach providers</option>';
    sync();
    return null;
  }
}

function collectInUseModelBindings(
  extra?: Array<{ providerId?: string; modelId?: string }>,
): Array<{ providerId: string; modelId: string }> {
  const out: Array<{ providerId: string; modelId: string }> = [];
  const seen = new Set<string>();
  const add = (providerId?: string, modelId?: string) => {
    const pid = providerId?.trim();
    const mid = modelId?.trim();
    if (!pid || !mid) return;
    const key = `${pid}\0${mid}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ providerId: pid, modelId: mid });
  };
  const addSelectValue = (raw: string | undefined) => {
    const trimmed = raw?.trim();
    if (!trimmed) return;
    const decoded = decodeModelSelectKey(trimmed);
    if (decoded) add(decoded.providerId, decoded.modelId);
  };

  addSelectValue((document.getElementById('modelSelect') as HTMLSelectElement | null)?.value);
  addSelectValue(readPersistedDefaultModelValue());
  if (sessionState) {
    for (const chat of sessionState.chats) {
      add(chat.providerId, chat.modelId);
    }
  }
  for (const binding of extra ?? []) {
    add(binding.providerId, binding.modelId);
  }
  return out;
}

/** Pick initial <select> value: chat binding, else first loaded model, else first option. */
function pickInitialSelectValue(
  results: ProviderModelsResult[],
  chat: ReturnType<typeof getActiveChat>,
): string {
  const flat: { providerId: string; modelId: string; key: string; loaded: boolean }[] = [];
  for (const { provider, models } of results) {
    for (const m of models) {
      flat.push({
        providerId: provider.id,
        modelId: m.id,
        key: encodeModelSelectKey(provider.id, m.id),
        loaded: isModelLoaded(m.state),
      });
    }
  }
  for (const key of modelCache.keys()) {
    const libraryId = decodeLibraryModelSelectKey(key);
    if (!libraryId) continue;
    const row = modelCache.get(key);
    flat.push({
      providerId: LIBRARY_MODEL_PROVIDER_ID,
      modelId: libraryId,
      key,
      loaded: row ? isModelLoaded(row.state) : false,
    });
  }
  if (flat.length === 0) return '';

  const pid = chat.providerId?.trim();
  const mid = chat.modelId?.trim();
  if (pid && mid) {
    const want = encodeModelSelectKey(pid, mid);
    if (flat.some((x) => x.key === want)) return want;
    const sameModel = flat.filter((x) => x.modelId === mid);
    if (sameModel.length === 1) return sameModel[0].key;
    if (sameModel.length > 1) return sameModel[0].key;
  }

  const loaded = flat.find((x) => x.loaded);
  if (loaded) return loaded.key;
  return flat[0].key;
}

// ── Fetch ────────────────────────────────────────────────────────────────────

/** Keep the chosen default visible while its provider's catalog is missing. */
function restoreDefaultModelOption(select: HTMLSelectElement, pendingProviderId?: string): void {
  const value = readPersistedDefaultModelValue();
  if (!value) return;
  if (![...select.options].some((option) => option.value === value)) {
    const option = document.createElement('option');
    option.value = value;
    const selected = decodeModelSelectKey(value);
    const pending = selected && selected.providerId === pendingProviderId;
    const name = formatModelLabel({ id: selected?.modelId ?? value }).primary;
    option.textContent = `${name} · ${pending ? 'checking availability' : 'not connected'}`;
    option.title = value;
    select.append(option);
  }
  select.value = value;
}

async function retryPendingModelCatalog(provider: ProviderPublic, delay: number, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    await new Promise<void>(resolve => setTimeout(resolve, delay));
    if (signal.aborted) return;
    try {
      await fetchModelsForProvider(provider, signal);
    } catch (error) {
      if (error instanceof ModelCatalogPendingError) {
        delay = error.retryAfterMs;
        continue;
      }
    }
    if (!signal.aborted) await fetchModels();
    return;
  }
}

/**
 * Error card for providers the user relies on that did not answer. Seeded,
 * unused local providers stay quiet (Models → Providers shows their state),
 * and an outage is named once until that provider answers again.
 */
function reportUnreachableProviders(
  results: ProviderModelsResult[],
  list: ProviderListResponse,
  select: HTMLSelectElement,
): void {
  const chat = sessionState ? getActiveChat() : null;
  const chatPid = chat?.providerId?.trim();
  const chatMid = chat?.modelId?.trim();
  const selectedProviderIds = providerIdsForModelSelectValues([
    select.value,
    readPersistedDefaultModelValue(),
    chatPid && chatMid ? encodeModelSelectKey(chatPid, chatMid) : '',
  ]);
  const unreachable = takeUnreachableProvidersToReport(
    results,
    {
      activeProviderId: list.activeProviderId,
      activeProviderChosen: list.activeProviderChosen === true,
      selectedProviderIds,
    },
    noticesHeldForSetup(),
  );
  if (unreachable.length > 0) setStatus('err', unreachableProvidersMessage(unreachable));
}

/** Load models from every enabled provider and populate the model select. */
export async function fetchModels(options: { refresh?: boolean; background?: boolean } = {}): Promise<void> {
  const sel = document.getElementById('modelSelect') as HTMLSelectElement;
  if (!sel) return;

  // Don't interrupt startup, a manual refresh, or a provider's pending retry loop.
  if (options.background && modelsFetchAbort && !modelsFetchAbort.signal.aborted) return;
  if (modelsFetchAbort) modelsFetchAbort.abort();
  const controller = new AbortController();
  setModelsFetchAbort(controller);
  const { signal } = controller;
  let pendingCatalog = false;

  if (!options.background) sel.innerHTML = '<option value="">Loading models…</option>';
  sel.setAttribute('aria-busy', 'true');
  syncModelSelectPicker();
  updateModelLoadUnloadButtons();
  if (isModelLoadUnloadBusy()) {
    updateModelStateDot();
  }

  try {
    await Promise.all([
      loadDefaultModelValue(),
      loadModelReasoningDefaults().catch(() => undefined),
    ]);
    if (signal.aborted) return;
    const providerList = await listProviders({ refresh: options.refresh });
    if (signal.aborted) return;
    const enabled = providerList.providers.filter((p) => p.enabled !== false);

    if (enabled.length === 0) {
      const { loadRouterConfig, routerOptions } = await import('../models/routers');
      const routers = await loadRouterConfig().catch(() => null);
      if (signal.aborted) return;
      sel.innerHTML = '<option value="">No providers enabled</option>';
      if (routers) routerOptions(sel, routers);
      restoreDefaultModelOption(sel);
      syncModelSelectPicker();
      setStatus('err', 'Open Models → Providers to enable or add a provider.');
      updateModelLoadUnloadButtons();
      return;
    }

    // Opening a picker must not blank the live options while discovery runs.
    const target = options.background ? document.createElement('select') : sel;
    const results = await populateMultiProviderModelSelect(target, { signal, refresh: options.refresh });
    if (signal.aborted || !sel.isConnected) return;
    if (!results) {
      if (!options.background) restoreDefaultModelOption(sel);
      const { providers: listed } = await listProviders();
      if (signal.aborted) return;
      const enabledCount = listed.filter((p) => p.enabled !== false).length;
      if (enabledCount === 0) {
        setStatus('err', 'Open Models → Providers to enable or add a provider.');
      } else {
        setStatus('err', 'Cannot reach one or more providers. Check Models → Providers.');
      }
      updateModelLoadUnloadButtons();
      return;
    }

    const current = sel.value;
    if (target !== sel) {
      if (results.every(r => r.error) && ![...target.options].some(o => o.value)) {
        reportUnreachableProviders(results, providerList, sel);
        return;
      }
      sel.replaceChildren(...target.childNodes);
    }
    const pending = results.find(result => result.retryAfterMs !== undefined);
    if (pending?.retryAfterMs !== undefined) {
      pendingCatalog = true;
      void retryPendingModelCatalog(pending.provider, pending.retryAfterMs, signal);
    }
    restoreDefaultModelOption(sel, pending?.provider.id);
    const failures = results.filter((r) => r.error);
    const catalogCount = [...sel.options].filter((o) => o.value.trim()).length;
    reportUnreachableProviders(results, providerList, sel);

    if (catalogCount === 0) {
      if (pendingCatalog && failures.length === 0) return;
      if (failures.length < results.length) setStatus('err', 'No models returned from any provider.');
      updateModelLoadUnloadButtons();
      return;
    }

    const optionValues = [...sel.options].map((o) => o.value);

    const savedDefault = options.background && current && optionValues.includes(current)
      ? current : resolveDefaultModelSelectValue(optionValues);
    if (savedDefault) {
      sel.value = savedDefault;
    } else {
      sel.value = '';
    }

    updateModelStateDot(sel.value);
    showCachedModelInfo();
    syncModelSelectPicker();
    void import('../ui/composer-model-trigger').then((m) => m.syncComposerModelTriggers());
    syncComposerReasoningEffortFromActiveChat();
    renderSidebar();
    if (!options.background) scheduleSaveSessions();
    scheduleCapabilityProbeForSelectValue(sel.value);
    void import('../ui/context-usage-ring').then((m) => m.refreshContextUsageRing());
    void import('../ui/benchmark/roster-picker.ts').then((m) => m.refreshBenchmarkRosterPicker());
  } catch (err) {
    const e = err as { name?: string };
    if (signal.aborted || e?.name === 'AbortError') return;
    if (!options.background) {
      sel.innerHTML = '<option value="">Cannot reach providers</option>';
      restoreDefaultModelOption(sel);
    }
    syncModelSelectPicker();
    setStatus('err', err instanceof Error ? err.message : 'Cannot reach providers. Check the host connection and retry.');
  } finally {
    if (modelsFetchAbort && modelsFetchAbort.signal === signal) {
      setModelCatalogEntries([...sel.options].map((option) => ({ value: option.value, label: option.label })));
      if (!pendingCatalog) setModelsFetchAbort(null);
      sel.removeAttribute('aria-busy');
      updateModelLoadUnloadButtons();
      updateModelStateDot(sel.value);
      syncModelSelectPicker();
    }
  }
}

/**
 * After an explicit serve action, bind an unconfigured chat to the served model.
 * @returns true when a matching option was found and selected.
 */
export async function selectProviderModel(
  providerId: string,
  modelIdHint: string,
): Promise<boolean> {
  await fetchModels();
  if (readPersistedDefaultModelValue()) return false;
  const sel = document.getElementById('modelSelect') as HTMLSelectElement;
  const hint = modelIdHint.trim().toLowerCase();
  if (!hint) return false;

  for (const opt of [...sel.options]) {
    const decoded = decodeModelSelectKey(opt.value);
    if (!decoded || decoded.providerId !== providerId) continue;
    const mid = decoded.modelId.toLowerCase();
    if (mid.includes(hint) || hint.includes(mid) || mid.endsWith(hint) || hint.endsWith(mid)) {
      sel.value = opt.value;
      const chat = getActiveChat();
      applyModelSelectValueToChat(chat, opt.value);
      touchChat(chat);
      scheduleSaveSessions();
      scheduleCapabilityProbeForSelectValue(opt.value);
      syncModelSelectPicker();
      updateModelLoadUnloadButtons();
      showCachedModelInfo();
      renderSidebar();
      return true;
    }
  }
  return false;
}
