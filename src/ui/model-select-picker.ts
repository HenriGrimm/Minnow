import { getUnreachableProviders } from '../providers/provider-health';
import { modelCache } from '../app-state';
import { isServerStorageMode } from '../config/storage-mode';
import { decodeModelSelectKey, encodeModelSelectKey } from '../lib/model-select-key';
import {
  isKnownLocalProviderId,
} from '../providers/provider-host';
import {
  formatCapabilityBadges,
  formatCapabilityTooltip,
} from '../providers/capability-badges';
import { getLastCapabilitiesProbedAt } from '../providers/model-capabilities';
import { resolveModelProducer } from '../providers/model-producer';
import { applyModelLogo } from './provider-logo';
import {
  readModelPickerPreferences,
  recordModelPickerUse,
  toggleModelPickerFavorite,
} from '../models/model-picker-preferences';
import {
  handleModelProviderBrowserKeydown,
  renderModelProviderBrowser,
  resetModelProviderBrowser,
  type ModelBrowserGroup,
} from './model-provider-browser';
import { positionAnchoredModelPicker } from './model-picker-position';
import { isModelLoaded, resolveModelState, type ModelLoadState } from './model-state-dot';
import {
  getModelLoadUnloadTargetSelectValue,
  isModelLoadUnloadBusy,
} from './model-load-unload-button';
import { markPreviewOccluder, unmarkPreviewOccluder } from './preview-occlusion';
import { activitySuffixForModelId } from '../models/serve-activity-feed';
import { iconHtml } from './icon';
import { createComposerModelButton, syncComposerModelButtonLabel } from './composer-model-button';
import { MINNOW_GLYPH_HEADER_HTML } from './minnow-glyph';
import {
  resolveModelHostFilterLoadUnloadValue,
  setModelHostFilterLoadUnloadResolver,
  setModelMenuActionResolver,
} from './model-host-filter-context';
import {
  isLibraryModelProviderId,
  resolveLibraryModelIdForChatBinding,
} from '../models/model-select-library';
import {
  defaultComposerReasoningLevel,
  formatReasoningEffortLabel,
  getComposerReasoningLevelOptions,
} from '../lib/reasoning-effort';
import { resolveSendCapabilities } from '../providers/model-capabilities';
import {
  getModelReasoningDefault,
  saveModelReasoningDefault,
} from '../config/model-reasoning-defaults';
import type { ReasoningEffortOption } from '../types';
import { cursorVariantFamilyKey, cursorVariantParts } from '../models/cursor-variants.mjs';
import { leaveModelPoolPicker, mountModelPoolPickerHost, refreshModelPoolPicker } from './model-pool-picker-host';

/** Refresh icon reused for compact refresh controls in model picker filter bars. */
const MODEL_REFRESH_ICON_HTML = iconHtml('refresh');

const HOST_FILTER_STORAGE_KEY = 'minnow-model-host-filter';
const LOCAL_LOAD_FILTER_STORAGE_KEY = 'minnow-model-local-load-filter';
const LIBRARY_FILTER_STORAGE_KEY = 'minnow-model-library-filter';
const MODEL_SEARCH_DEBOUNCE_MS = 150;

/** Filter models by provider host: all, loopback/local, or remote/cloud APIs. */
export type ModelHostFilter = 'all' | 'local' | 'cloud';

/** Icon for the loaded-only toggle (matches model load indicator). */
const MODEL_LOADED_TOGGLE_ICON_HTML = iconHtml('statusPass');

/** When host is Local: show only models loaded in memory. */
export type ModelLocalLoadFilter = 'all' | 'loaded';

/** When on: show only My Models (minnow-library) rows in the picker. */
export type ModelLibraryFilter = 'all' | 'library';

const HOST_FILTER_CHOICES: { id: ModelHostFilter; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'local', label: 'Local' },
  { id: 'cloud', label: 'Cloud' },
];

let pickerBound = false;
let open = false;
let menuSyncQueued = false;
let hostFilter: ModelHostFilter = loadModelHostFilter();
let localLoadFilter: ModelLocalLoadFilter = loadModelLocalLoadFilter();
let libraryFilter: ModelLibraryFilter = loadModelLibraryFilter();
let modelSearchQuery = '';
let modelSearchDebounceTimer: ReturnType<typeof setTimeout> | null = null;
let modelMenuActiveIndex = -1;

/** List selectable model rows, excluding provider navigation and stars. */
function listModelMenuOptions(menu: HTMLUListElement): HTMLElement[] {
  return [...menu.querySelectorAll<HTMLElement>('.model-select-option[role="option"]')];
}

function syncModelMenuActiveOption(menu: HTMLUListElement, index: number, scroll = true): void {
  const options = listModelMenuOptions(menu);
  if (options.length === 0) {
    modelMenuActiveIndex = -1;
    menu.removeAttribute('aria-activedescendant');
    return;
  }
  const clamped = Math.max(0, Math.min(index, options.length - 1));
  modelMenuActiveIndex = clamped;
  for (let i = 0; i < options.length; i += 1) {
    const selected = i === clamped;
    options[i].classList.toggle('model-select-option--active', selected);
    if (!options[i].id) {
      options[i].id = `model-opt-${i}-${options[i].dataset.value ?? 'x'}`;
    }
  }
  menu.setAttribute('aria-activedescendant', options[clamped].id);
  if (scroll) options[clamped].scrollIntoView({ block: 'nearest' });
}

/** Index of the highlighted row in a rendered model menu, or -1. */
export function activeModelMenuRowIndex(menu: HTMLElement): number {
  return listModelMenuOptions(menu as HTMLUListElement).findIndex(row => row.classList.contains('model-select-option--active'));
}

function handleTopBarModelMenuKeydown(event: KeyboardEvent): void {
  if (!open) return;
  const { menu, sel } = getElements();
  if (!menu || !sel) return;
  if (menu.closest('.is-browsing-pools')) return;
  if (event.defaultPrevented || handleModelProviderBrowserKeydown(menu, event)) return;
  if ((event.target as HTMLElement).closest('button, select, .model-menu-actions')) return;

  const options = listModelMenuOptions(menu);
  if (options.length === 0) return;

  if (event.key === 'ArrowDown') {
    event.preventDefault();
    const start = modelMenuActiveIndex < 0 ? 0 : modelMenuActiveIndex + 1;
    syncModelMenuActiveOption(menu, start);
    return;
  }
  if (event.key === 'ArrowUp') {
    event.preventDefault();
    const start = modelMenuActiveIndex < 0 ? options.length - 1 : modelMenuActiveIndex - 1;
    syncModelMenuActiveOption(menu, start);
    return;
  }
  // Space types into the search field; it only picks from the list itself.
  if (event.key === 'Enter' || (event.key === ' ' && !(event.target instanceof HTMLInputElement))) {
    if (modelMenuActiveIndex < 0) return;
    event.preventDefault();
    const opt = options[modelMenuActiveIndex];
    const value = opt.dataset.value?.trim();
    if (value) pickModel(value);
    return;
  }
  if (event.key === 'Home') {
    event.preventDefault();
    syncModelMenuActiveOption(menu, 0);
    return;
  }
  if (event.key === 'End') {
    event.preventDefault();
    syncModelMenuActiveOption(menu, options.length - 1);
  }
}

/** Optional close hooks for composer / OS model menus that share the #modelSelect catalog. */
const externalModelMenuClosers = new Set<() => boolean | void>();

/** Register a handler that closes a secondary model menu when the top-bar picker opens. */
export function registerModelSelectExternalCloser(close: () => boolean | void): () => void {
  externalModelMenuClosers.add(close);
  return () => externalModelMenuClosers.delete(close);
}

function closeExternalModelMenus(): boolean {
  for (const close of externalModelMenuClosers) {
    try {
      if (close() === false) return false;
    } catch {
    }
  }
  return true;
}

function getElements() {
  const root = document.querySelector('.model-select-inner');
  const sel = document.getElementById('modelSelect') as HTMLSelectElement | null;
  const trigger = document.getElementById('modelSelectTrigger') as HTMLButtonElement | null;
  const triggerText = document.getElementById('modelSelectTriggerText');
  const menu = document.getElementById('modelSelectMenu') as HTMLUListElement | null;
  return { root, sel, trigger, triggerText, menu };
}

function loadModelHostFilter(): ModelHostFilter {
  try {
    const raw = localStorage.getItem(HOST_FILTER_STORAGE_KEY);
    if (raw === 'all' || raw === 'local' || raw === 'cloud') return raw;
  } catch {
  }
  return 'all';
}

function loadModelLocalLoadFilter(): ModelLocalLoadFilter {
  try {
    const raw = localStorage.getItem(LOCAL_LOAD_FILTER_STORAGE_KEY);
    if (raw === 'loaded') return 'loaded';
    if (raw === 'unloaded') return 'all';
  } catch {
  }
  return 'all';
}

function loadModelLibraryFilter(): ModelLibraryFilter {
  try {
    const raw = localStorage.getItem(LIBRARY_FILTER_STORAGE_KEY);
    if (raw === 'library') return 'library';
  } catch {
  }
  return 'all';
}

/** Active local/cloud filter for model picker menus (persisted in localStorage). */
export function getModelHostFilter(): ModelHostFilter {
  return hostFilter;
}

export function setModelHostFilter(filter: ModelHostFilter): void {
  hostFilter = filter;
  try {
    localStorage.setItem(HOST_FILTER_STORAGE_KEY, filter);
  } catch {
  }
  syncAllModelHostFilterBars();
}

/** Active loaded-only filter when browsing local models (persisted in localStorage). */
export function getModelLocalLoadFilter(): ModelLocalLoadFilter {
  return localLoadFilter;
}

export function setModelLocalLoadFilter(filter: ModelLocalLoadFilter): void {
  localLoadFilter = filter;
  try {
    localStorage.setItem(LOCAL_LOAD_FILTER_STORAGE_KEY, filter);
  } catch {
  }
  syncAllModelHostFilterBars();
}

export function toggleModelLocalLoadFilter(): ModelLocalLoadFilter {
  const next: ModelLocalLoadFilter = localLoadFilter === 'loaded' ? 'all' : 'loaded';
  setModelLocalLoadFilter(next);
  return next;
}

/** Active My Models-only filter for model picker menus (persisted in localStorage). */
export function getModelLibraryFilter(): ModelLibraryFilter {
  return libraryFilter;
}

export function setModelLibraryFilter(filter: ModelLibraryFilter): void {
  libraryFilter = filter;
  try {
    localStorage.setItem(LIBRARY_FILTER_STORAGE_KEY, filter);
  } catch {
  }
  syncAllModelHostFilterBars();
}

export function toggleModelLibraryFilter(): ModelLibraryFilter {
  const next: ModelLibraryFilter = libraryFilter === 'library' ? 'all' : 'library';
  setModelLibraryFilter(next);
  return next;
}

/** Current model name search query (ephemeral; shared across picker menus). */
export function getModelSearchQuery(): string {
  return modelSearchQuery;
}

export function setModelSearchQuery(query: string): void {
  modelSearchQuery = query;
  syncAllModelHostFilterSearchInputs();
}

/** Clear search when a model menu closes. */
export function clearModelSearchQuery(): void {
  if (!modelSearchQuery) return;
  modelSearchQuery = '';
  if (modelSearchDebounceTimer) {
    clearTimeout(modelSearchDebounceTimer);
    modelSearchDebounceTimer = null;
  }
  syncAllModelHostFilterSearchInputs();
}

/** Focus the search field in the first visible host filter bar. */
export function focusModelHostFilterSearch(): void {
  for (const input of document.querySelectorAll<HTMLInputElement>(
    '.model-select-host-filter .model-host-filter-search',
  )) {
    if (!input.closest('.hidden')) {
      input.focus({ preventScroll: true });
      input.select();
      return;
    }
  }
}

function syncAllModelHostFilterSearchInputs(): void {
  const query = getModelSearchQuery();
  for (const input of document.querySelectorAll<HTMLInputElement>(
    '.model-select-host-filter .model-host-filter-search:not([data-model-search-isolated])',
  )) {
    if (input.value !== query) input.value = query;
  }
}

function syncAllModelHostFilterBars(): void {
  const currentHost = getModelHostFilter();
  const loadedOnly = getModelLocalLoadFilter() === 'loaded';
  const libraryOnly = getModelLibraryFilter() === 'library';
  for (const bar of document.querySelectorAll('.model-select-host-filter')) {
    for (const btn of bar.querySelectorAll<HTMLButtonElement>('.model-host-filter-segment')) {
      const id = btn.dataset.filter as ModelHostFilter | undefined;
      if (id) btn.setAttribute('aria-checked', id === currentHost ? 'true' : 'false');
    }
    const loadedToggle = bar.querySelector<HTMLButtonElement>(
      '.model-host-filter-loaded-toggle',
    );
    if (loadedToggle) {
      loadedToggle.hidden = currentHost !== 'local';
      loadedToggle.setAttribute('aria-pressed', loadedOnly ? 'true' : 'false');
      loadedToggle.title = loadedOnly
        ? 'Showing loaded models only'
        : 'Show loaded models only';
    }
    const libraryToggle = bar.querySelector<HTMLButtonElement>(
      '.model-host-filter-library-toggle',
    );
    if (libraryToggle) {
      libraryToggle.setAttribute('aria-pressed', libraryOnly ? 'true' : 'false');
      libraryToggle.title = libraryOnly
        ? 'Showing My Models only'
        : 'Show My Models only';
    }
  }
}

function providerIdForOption(opt: HTMLOptionElement): string {
  const fromAttr = opt.getAttribute('data-provider-id')?.trim();
  if (fromAttr) return fromAttr;
  return decodeModelSelectKey(opt.value)?.providerId ?? '';
}

function modelIdForOption(opt: HTMLOptionElement): string {
  return opt.dataset.modelId || decodeModelSelectKey(opt.value)?.modelId || opt.value;
}

function isLocalProviderId(providerId: string, opt?: HTMLOptionElement): boolean {
  const hostAttr = opt?.getAttribute('data-provider-host');
  if (hostAttr === 'local') return true;
  if (hostAttr === 'cloud') return false;

  const id = providerId.trim();
  if (!id) return true;
  if (isKnownLocalProviderId(id)) return true;
  return false;
}

function optionMatchesHostFilter(opt: HTMLOptionElement, filter: ModelHostFilter): boolean {
  if (filter === 'all') return true;
  const isLocal = isLocalProviderId(providerIdForOption(opt), opt);
  return filter === 'local' ? isLocal : !isLocal;
}

function filterOptionsByHost(
  options: HTMLOptionElement[],
  filter: ModelHostFilter,
): HTMLOptionElement[] {
  if (filter === 'all') return options;
  return options.filter((opt) => optionMatchesHostFilter(opt, filter));
}

function optionMatchesLocalLoadFilter(
  opt: HTMLOptionElement,
  filter: ModelLocalLoadFilter,
): boolean {
  if (filter === 'all') return true;
  if (!isLocalProviderId(providerIdForOption(opt), opt)) return true;
  const cached = modelCache.get(opt.value.trim())
    ?? modelCache.get(encodeModelSelectKey(providerIdForOption(opt), opt.value));
  return cached ? resolveModelState(cached) === 'loaded' : false;
}

function filterOptionsByLocalLoad(
  options: HTMLOptionElement[],
  filter: ModelLocalLoadFilter,
): HTMLOptionElement[] {
  if (filter === 'all') return options;
  return options.filter((opt) => optionMatchesLocalLoadFilter(opt, filter));
}

function optionMatchesLibraryFilter(
  opt: HTMLOptionElement,
  filter: ModelLibraryFilter,
): boolean {
  if (filter === 'all') return true;
  return isLibraryModelProviderId(providerIdForOption(opt));
}

function filterOptionsByLibrary(
  options: HTMLOptionElement[],
  filter: ModelLibraryFilter,
): HTMLOptionElement[] {
  if (filter === 'all') return options;
  return options.filter((opt) => optionMatchesLibraryFilter(opt, filter));
}

function optionMatchesSearch(opt: HTMLOptionElement, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const canonicalId = modelIdForOption(opt);
  const producer = producerForOptionValue(opt.value).displayName.toLowerCase();
  const haystack = [
    opt.text,
    opt.value,
    canonicalId,
    opt.title ?? '',
    producer,
    providerLabelForOption(opt),
  ]
    .join(' ')
    .toLowerCase();
  return q.split(/\s+/).every(term => haystack.includes(term));
}

function filterOptionsBySearch(
  options: HTMLOptionElement[],
  query: string,
): HTMLOptionElement[] {
  if (!query.trim()) return options;
  return options.filter((opt) => optionMatchesSearch(opt, query));
}

function emptyFilterMessage(
  hostFilter: ModelHostFilter,
  loadFilter: ModelLocalLoadFilter,
  libraryFilter: ModelLibraryFilter,
  searchQuery: string,
): string {
  if (searchQuery.trim()) return 'No matching models';
  if (libraryFilter === 'library') return 'No My Models';
  if (hostFilter === 'local' && loadFilter === 'loaded') return 'No loaded local models';
  if (hostFilter === 'local') return 'No local models';
  if (hostFilter === 'cloud') return 'No cloud models';
  return 'No models';
}

/** Optional hooks after refresh from a host-filter action row. */
export interface ModelHostFilterBarOptions {
  onFilterChange: () => void;
  onAfterRefresh?: () => void;
  /** When set, Load/Unload in this bar targets this value instead of #modelSelect. */
  resolveLoadUnloadValue?: () => string;
}

function normalizeHostFilterBarOptions(
  callbacks: ModelHostFilterBarOptions | (() => void),
): ModelHostFilterBarOptions {
  return typeof callbacks === 'function' ? { onFilterChange: callbacks } : callbacks;
}

/** Only shared catalog pickers opt in; auxiliary selects own their option lists. */
export function refreshModelCatalogOnOpen(select: HTMLSelectElement): void {
  if (isModelLoadUnloadBusy()) return; // The operation refreshes on completion.
  void import('../api/models').then(({ fetchModels }) => {
    if (select.isConnected && document.getElementById('modelSelect') === select) {
      return fetchModels({ refresh: true, background: true });
    }
  }).catch(() => { /* Keep the cached list and manual retry available. */ });
}

async function refreshModelsFromHostFilterBar(
  refreshBtn: HTMLButtonElement,
  onAfterRefresh?: () => void,
): Promise<void> {
  if (refreshBtn.disabled || isModelLoadUnloadBusy()) return;
  refreshBtn.disabled = true;
  try {
    const { fetchModels } = await import('../api/models');
    await fetchModels({ refresh: true });
    onAfterRefresh?.();
  } finally {
    refreshBtn.disabled = false;
  }
}

function mountModelHostFilterActions(
  toolbarEnd: HTMLDivElement,
  options: ModelHostFilterBarOptions,
): void {
  const actions = document.createElement('div');
  actions.className = 'model-host-filter-actions';
  actions.setAttribute('role', 'group');
  actions.setAttribute('aria-label', 'Model actions');

  const refreshBtn = document.createElement('button');
  refreshBtn.type = 'button';
  refreshBtn.className = 'model-host-filter-action model-host-filter-action--refresh';
  refreshBtn.innerHTML = MODEL_REFRESH_ICON_HTML;
  refreshBtn.setAttribute('aria-label', 'Refresh models');
  refreshBtn.title = 'Refresh model list';
  refreshBtn.addEventListener('mousedown', (e) => e.preventDefault());
  refreshBtn.addEventListener('click', async (e) => {
    e.stopPropagation();
    await refreshModelsFromHostFilterBar(refreshBtn, options.onAfterRefresh);
  });

  actions.append(refreshBtn);
  toolbarEnd.appendChild(actions);
}

function scheduleModelSearchRerender(onFilterChange: () => void): void {
  if (modelSearchDebounceTimer) clearTimeout(modelSearchDebounceTimer);
  modelSearchDebounceTimer = setTimeout(() => {
    modelSearchDebounceTimer = null;
    onFilterChange();
  }, MODEL_SEARCH_DEBOUNCE_MS);
}

function mountModelHostFilterSearch(
  bar: HTMLDivElement,
  onFilterChange: () => void,
): void {
  const searchWrap = document.createElement('div');
  searchWrap.className = 'model-host-filter-search-wrap';

  const searchInput = document.createElement('input');
  searchInput.type = 'search';
  searchInput.className = 'model-host-filter-search';
  searchInput.placeholder = 'Search models or providers…';
  searchInput.setAttribute('aria-label', 'Search models or providers');
  searchInput.autocomplete = 'off';
  searchInput.spellcheck = false;
  searchInput.value = getModelSearchQuery();

  searchInput.addEventListener('mousedown', (e) => e.stopPropagation());
  searchInput.addEventListener('click', (e) => e.stopPropagation());
  searchInput.addEventListener('input', () => {
    setModelSearchQuery(searchInput.value);
    scheduleModelSearchRerender(onFilterChange);
  });
  searchInput.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      if (searchInput.value) {
        setModelSearchQuery('');
        onFilterChange();
      }
    }
  });

  searchWrap.appendChild(searchInput);
  bar.appendChild(searchWrap);
}

function mountModelHostFilterLibraryToggle(
  toolbarEnd: HTMLDivElement,
  onFilterChange: () => void,
): void {
  const libraryToggle = document.createElement('button');
  libraryToggle.type = 'button';
  libraryToggle.className =
    'model-host-filter-action model-host-filter-library-toggle';
  libraryToggle.innerHTML = MINNOW_GLYPH_HEADER_HTML;
  libraryToggle.setAttribute('aria-label', 'My Models only');
  libraryToggle.setAttribute('aria-pressed', 'false');
  libraryToggle.title = 'Show My Models only';
  libraryToggle.addEventListener('mousedown', (e) => e.preventDefault());
  libraryToggle.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleModelLibraryFilter();
    onFilterChange();
  });
  toolbarEnd.appendChild(libraryToggle);
}

function mountModelHostFilterLoadedToggle(
  toolbarEnd: HTMLDivElement,
  onFilterChange: () => void,
): void {
  const loadedToggle = document.createElement('button');
  loadedToggle.type = 'button';
  loadedToggle.className =
    'model-host-filter-action model-host-filter-loaded-toggle';
  loadedToggle.innerHTML = MODEL_LOADED_TOGGLE_ICON_HTML;
  loadedToggle.setAttribute('aria-label', 'Loaded models only');
  loadedToggle.setAttribute('aria-pressed', 'false');
  loadedToggle.hidden = getModelHostFilter() !== 'local';
  loadedToggle.title = 'Show loaded models only';
  loadedToggle.addEventListener('mousedown', (e) => e.preventDefault());
  loadedToggle.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleModelLocalLoadFilter();
    onFilterChange();
  });
  toolbarEnd.appendChild(loadedToggle);
}

/** Mount search, All / Local / Cloud segments, loaded toggle, and action icons. */
export function mountModelHostFilterBar(
  parent: HTMLElement,
  callbacks: ModelHostFilterBarOptions | (() => void),
  extraClass = '',
): HTMLDivElement {
  const options = normalizeHostFilterBarOptions(callbacks);
  const bar = document.createElement('div');
  bar.className = ['model-select-host-filter', extraClass].filter(Boolean).join(' ');
  bar.setAttribute('role', 'group');
  bar.setAttribute('aria-label', 'Model filters');

  mountModelHostFilterSearch(bar, options.onFilterChange);

  const controls = document.createElement('div');
  controls.className = 'model-host-filter-controls';

  const segments = document.createElement('div');
  segments.className = 'model-host-filter-segmented';

  for (const { id, label } of HOST_FILTER_CHOICES) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'model-host-filter-segment';
    btn.textContent = label;
    btn.dataset.filter = id;
    btn.setAttribute('role', 'radio');
    btn.setAttribute('aria-checked', getModelHostFilter() === id ? 'true' : 'false');
    btn.addEventListener('mousedown', (e) => e.preventDefault());
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      setModelHostFilter(id);
      options.onFilterChange();
    });
    segments.appendChild(btn);
  }

  const toolbarEnd = document.createElement('div');
  toolbarEnd.className = 'model-host-filter-toolbar-end';

  controls.appendChild(segments);
  controls.appendChild(toolbarEnd);
  mountModelHostFilterLibraryToggle(toolbarEnd, options.onFilterChange);
  mountModelHostFilterLoadedToggle(toolbarEnd, options.onFilterChange);
  mountModelHostFilterActions(toolbarEnd, options);
  bar.appendChild(controls);
  if (options.resolveLoadUnloadValue) {
    setModelHostFilterLoadUnloadResolver(bar, options.resolveLoadUnloadValue);
  }
  parent.appendChild(bar);
  syncAllModelHostFilterBars();
  return bar;
}

// ── Menu actions ─────────────────────────────────────────────────────────────

/** Options for the shared menu action row. */
export interface ModelMenuActionsOptions {
  /** Model select value the Load / Open settings actions target. */
  resolveSelectValue: () => string;
  /** Close the owning menu before the Models app takes over. */
  closeMenu?: () => void;
  /** Let the owning surface immediately adopt a changed per-model default. */
  onReasoningDefaultChange?: (
    selectValue: string,
    effort: ReasoningEffortOption | null,
  ) => void;
  /** Board menus keep their run-specific reasoning control in the board header. */
  showReasoningDefault?: boolean;
  /** Isolated settings pickers must not edit an unrelated global model when inheriting. */
  fallbackToGlobal?: boolean;
}

function reasoningLevelsForSelectValue(selectValue: string): {
  levels: ReasoningEffortOption[];
  catalogDefault?: ReasoningEffortOption;
} {
  const value = selectValue.trim();
  const decoded = decodeModelSelectKey(value);
  const cached = modelCache.get(value);
  const caps = decoded
    ? resolveSendCapabilities(decoded.providerId, decoded.modelId, cached?.api)
    : cached?.capabilities;
  const levels = getComposerReasoningLevelOptions(caps?.reasoningAllowedOptions ?? []);
  return { levels, catalogDefault: defaultComposerReasoningLevel(caps) };
}

/** Refresh the reasoning-default control in one shared model-menu footer. */
export function syncModelMenuReasoningDefaultAction(row: HTMLElement): void {
  const wrap = row.querySelector<HTMLElement>('.model-menu-reasoning-default');
  const hint = row.querySelector<HTMLElement>('.model-menu-reasoning-default__hint');
  const choices = row.querySelector<HTMLElement>('.model-menu-reasoning-default__choices');
  if (!wrap || !hint || !choices) return;
  if (wrap.dataset.disabled === 'true') {
    wrap.hidden = true;
    return;
  }
  const value = resolveModelHostFilterLoadUnloadValue(row);
  const { levels, catalogDefault } = reasoningLevelsForSelectValue(value);
  wrap.hidden = levels.length === 0;
  if (levels.length === 0) {
    hint.textContent = '';
    choices.replaceChildren();
    return;
  }

  const saved = getModelReasoningDefault(value);
  const validSaved = saved && levels.includes(saved) ? saved : undefined;
  const catalogLabel = catalogDefault
    ? formatReasoningEffortLabel(catalogDefault)
    : null;
  hint.textContent = catalogLabel ? `Model default: ${catalogLabel}` : 'Provider default';
  choices.replaceChildren();

  const entries: Array<{ effort: ReasoningEffortOption | null; label: string }> = [
    { effort: null, label: 'Default' },
    ...levels.map((level) => ({
      effort: level,
      label: formatReasoningEffortLabel(level),
    })),
  ];
  for (const entry of entries) {
    const selected = entry.effort === (validSaved ?? null);
    const choice = document.createElement('button');
    choice.type = 'button';
    choice.className = 'model-menu-reasoning-default__choice';
    if (entry.effort === null) {
      choice.classList.add('model-menu-reasoning-default__choice--model');
    }
    choice.dataset.effort = entry.effort ?? '';
    choice.textContent = entry.label;
    choice.setAttribute('role', 'radio');
    choice.setAttribute('aria-checked', selected ? 'true' : 'false');
    choice.tabIndex = selected ? 0 : -1;
    choice.title = entry.effort === null
      ? catalogLabel ? `Use model default: ${catalogLabel}` : 'Use provider default'
      : `Make ${entry.label} your favorite reasoning for this model`;
    choices.appendChild(choice);
  }
}

/** Refresh every mounted model-menu footer after a target or catalog change. */
export function syncAllModelMenuReasoningDefaults(): void {
  for (const row of document.querySelectorAll<HTMLElement>('.model-menu-actions')) {
    syncModelMenuReasoningDefaultAction(row);
  }
}

/**
 * Open Models → My Models load settings for the model behind a picker select value.
 * Values with no My Models row (cloud providers) just land on the list.
 */
export async function openModelLoadSettings(selectValue: string): Promise<void> {
  const decoded = decodeModelSelectKey(selectValue.trim());

  const { openModels } = await import('./models-page');
  openModels('installed');

  const { getModelsState, refreshModels } = await import('./models/store');
  await refreshModels().catch(() => undefined);

  const target = decoded
    ? resolveLibraryModelIdForChatBinding(
        decoded.providerId,
        decoded.modelId,
        getModelsState().library,
      )
    : null;
  if (!target) return;

  const { showModelInInspector } = await import('./models/inspector');
  showModelInInspector(target, 'load');
}

/**
 * Mount the menu action row: Load / Unload for the targeted model, and a hand-off
 * into that model's My Models load settings. Rows never carry their own Load button.
 */
export function mountModelMenuActions(
  parent: HTMLElement,
  options: ModelMenuActionsOptions,
): HTMLDivElement {
  const row = document.createElement('div');
  row.className = 'model-menu-actions';
  row.setAttribute('role', 'group');
  row.setAttribute('aria-label', 'Model actions');
  setModelMenuActionResolver(row, options.resolveSelectValue, options.fallbackToGlobal);

  const reasoningWrap = document.createElement('div');
  reasoningWrap.className = 'model-menu-reasoning-default';
  reasoningWrap.hidden = true;
  if (options.showReasoningDefault === false) reasoningWrap.dataset.disabled = 'true';

  const reasoningHeader = document.createElement('div');
  reasoningHeader.className = 'model-menu-reasoning-default__header';

  const reasoningLabel = document.createElement('span');
  reasoningLabel.className = 'model-menu-reasoning-default__label';
  reasoningLabel.textContent = 'Reasoning';

  const reasoningHint = document.createElement('span');
  reasoningHint.className = 'model-menu-reasoning-default__hint';
  reasoningHeader.append(reasoningLabel, reasoningHint);

  const reasoningChoices = document.createElement('div');
  reasoningChoices.className = 'model-menu-reasoning-default__choices';
  reasoningChoices.setAttribute('role', 'radiogroup');
  reasoningChoices.setAttribute('aria-label', 'Favorite reasoning for this model');
  reasoningChoices.addEventListener('mousedown', (e) => e.stopPropagation());
  reasoningChoices.addEventListener('click', (event) => {
    const choice = (event.target as HTMLElement).closest<HTMLButtonElement>(
      '.model-menu-reasoning-default__choice',
    );
    if (!choice || !reasoningChoices.contains(choice)) return;
    event.stopPropagation();
    event.preventDefault();
    const value = resolveModelHostFilterLoadUnloadValue(reasoningChoices);
    const effort = choice.dataset.effort
      ? choice.dataset.effort as ReasoningEffortOption
      : null;
    const saving = saveModelReasoningDefault(value, effort);
    syncModelMenuReasoningDefaultAction(row);
    options.onReasoningDefaultChange?.(value, effort);
    void saving
      .then(() => reasoningChoices.removeAttribute('aria-invalid'))
      .catch(() => {
        reasoningChoices.title = 'Could not save reasoning default';
        reasoningChoices.setAttribute('aria-invalid', 'true');
      });
  });
  reasoningChoices.addEventListener('keydown', (event) => {
    if (!['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown', 'Home', 'End'].includes(event.key)) {
      return;
    }
    const choices = [...reasoningChoices.querySelectorAll<HTMLButtonElement>(
      '.model-menu-reasoning-default__choice',
    )];
    const current = (event.target as HTMLElement).closest<HTMLButtonElement>(
      '.model-menu-reasoning-default__choice',
    );
    const currentIndex = current ? choices.indexOf(current) : -1;
    if (currentIndex < 0 || choices.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    const nextIndex = event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? choices.length - 1
        : (currentIndex + (event.key === 'ArrowLeft' || event.key === 'ArrowUp' ? -1 : 1)
          + choices.length) % choices.length;
    const nextEffort = choices[nextIndex].dataset.effort ?? '';
    choices[nextIndex].click();
    [...reasoningChoices.querySelectorAll<HTMLButtonElement>(
      '.model-menu-reasoning-default__choice',
    )].find((choice) => (choice.dataset.effort ?? '') === nextEffort)?.focus();
  });
  reasoningWrap.append(reasoningHeader, reasoningChoices);

  const loadBtn = document.createElement('button');
  loadBtn.type = 'button';
  loadBtn.className = 'model-menu-action model-menu-action--load-unload';
  loadBtn.textContent = 'Load';
  loadBtn.hidden = true;
  loadBtn.addEventListener('mousedown', (e) => e.stopPropagation());
  loadBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    e.preventDefault();
    const value = resolveModelHostFilterLoadUnloadValue(loadBtn);
    if (!value) return;
    void import('../api/models').then((m) => m.toggleModelLoadForSelectValue(value));
  });

  const settingsBtn = document.createElement('button');
  settingsBtn.type = 'button';
  settingsBtn.className = 'model-menu-action model-menu-action--settings';
  settingsBtn.innerHTML = iconHtml('appSettings', { size: 16 });
  settingsBtn.setAttribute('aria-label', 'Open model settings');
  settingsBtn.title = 'Open this model in Models → My models load settings';
  settingsBtn.addEventListener('mousedown', (e) => e.stopPropagation());
  settingsBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    e.preventDefault();
    const value = resolveModelHostFilterLoadUnloadValue(settingsBtn);
    options.closeMenu?.();
    void openModelLoadSettings(value);
  });

  row.append(reasoningWrap, loadBtn, settingsBtn);
  parent.appendChild(row);
  if (options.showReasoningDefault !== false) syncModelMenuReasoningDefaultAction(row);
  return row;
}

function getTopBarModelPopover(): HTMLElement | null {
  return document.querySelector('.model-select-inner .model-select-popover');
}

/** Close the model list popover. */
export function closeModelSelectMenu(): boolean {
  if (!leaveModelPoolPicker(getTopBarModelPopover(), () => { closeModelSelectMenu(); })) return false;
  closeAuxiliaryModelSelectMenu();
  clearModelSearchQuery();
  const { root, trigger, menu } = getElements();
  open = false;
  modelMenuActiveIndex = -1;
  menu?.removeAttribute('aria-activedescendant');
  if (menu) resetModelProviderBrowser(menu);
  root?.classList.remove('is-open');
  const topBarPopover = getTopBarModelPopover();
  topBarPopover?.classList.add('hidden');
  if (topBarPopover) unmarkPreviewOccluder(topBarPopover);
  menu?.classList.add('hidden');
  if (menu) unmarkPreviewOccluder(menu);
  trigger?.setAttribute('aria-expanded', 'false');
  return true;
}

function openModelSelectMenu(): void {
  const { root, trigger, menu, sel } = getElements();
  if (!root || !trigger || !menu || !sel || trigger.disabled) return;
  closeAuxiliaryModelSelectMenu();
  if (!closeExternalModelMenus()) return;
  resetModelProviderBrowser(menu);
  renderModelSelectMenuRows(menu, sel);
  open = true;
  root.classList.add('is-open');
  const topBarPopover = getTopBarModelPopover();
  topBarPopover?.classList.remove('hidden');
  // The popover wrapper is taller than the list (it holds the filter bar), so tag both.
  if (topBarPopover) markPreviewOccluder(topBarPopover, 'menu');
  menu.classList.remove('hidden');
  markPreviewOccluder(menu, 'menu');
  trigger.setAttribute('aria-expanded', 'true');
  void import('../api/models').then(({ updateModelLoadUnloadButtons }) => {
    updateModelLoadUnloadButtons();
  });
  focusModelHostFilterSearch();
  const selectedIndex = listModelMenuOptions(menu).findIndex(
    (li) => li.classList.contains('model-select-option--selected'),
  );
  syncModelMenuActiveOption(menu, selectedIndex >= 0 ? selectedIndex : 0);
  refreshModelCatalogOnOpen(sel);
}

function toggleModelSelectMenu(): void {
  if (open) closeModelSelectMenu();
  else openModelSelectMenu();
}

function resolveSelectOption(
  sel: HTMLSelectElement,
  modelIdOrKey: string,
): HTMLOptionElement | undefined {
  const key = modelIdOrKey.trim();
  if (!key) return sel.options[sel.selectedIndex];
  return [...sel.options].find((o) => o.value === key) ?? sel.options[sel.selectedIndex];
}

/** Keep the model popover open after pick when the provider supports load/unload and the model is not loaded yet (Load is the expected next action). */
export function shouldKeepModelMenuOpenAfterSelect(modelIdOrKey: string): boolean {
  if (!isServerStorageMode()) return false;
  const sel = document.getElementById('modelSelect') as HTMLSelectElement | null;
  if (!sel) return false;

  const key = modelIdOrKey.trim();
  if (!key) return false;

  const opt = resolveSelectOption(sel, key);
  if (opt?.getAttribute('data-supports-load-unload') !== '1') return false;

  const direct = modelCache.get(key);
  if (direct) return !isModelLoaded(direct);

  const decoded = decodeModelSelectKey(key);
  if (decoded) {
    const compositeKey = encodeModelSelectKey(decoded.providerId, decoded.modelId);
    const row = modelCache.get(compositeKey);
    if (row) return !isModelLoaded(row);
  }

  return true;
}

/** Select a model in the native picker and notify listeners (top bar or OS menubar). */
export function selectModelInPicker(modelId: string): void {
  const { sel } = getElements();
  if (!sel || !modelId) return;
  const keepOpen = shouldKeepModelMenuOpenAfterSelect(modelId);
  if (!keepOpen && !closeModelSelectMenu()) return;
  if (sel.value === modelId) {
    syncModelSelectPicker();
    return;
  }
  sel.value = modelId;
  sel.dispatchEvent(new Event('change', { bubbles: true }));
}

function pickModel(modelId: string): void {
  selectModelInPicker(modelId);
}

type ModelSelectPickHandler = (modelId: string) => void;

interface AuxiliaryModelSelectPicker {
  root: HTMLDivElement;
  trigger: HTMLButtonElement;
  triggerText: HTMLSpanElement;
  menu: HTMLUListElement;
  composerButton?: ReturnType<typeof createComposerModelButton>;
  panel: HTMLElement;
  search?: HTMLInputElement;
  hostFilter: ModelHostFilter;
  position: () => void;
  stopPositioning?: () => void;
  pick: (value: string) => void;
  onClose?: () => void;
  keepOpenOnPick?: boolean;
}

const auxiliaryPickers = new WeakMap<HTMLSelectElement, AuxiliaryModelSelectPicker>();
let openAuxiliaryPicker: AuxiliaryModelSelectPicker | null = null;
let auxiliaryPickerGlobalsBound = false;
let auxiliaryPickerId = 0;

function closeAuxiliaryModelSelectMenu(): void {
  if (!openAuxiliaryPicker) return;
  const onClose = openAuxiliaryPicker.onClose;
  resetModelProviderBrowser(openAuxiliaryPicker.menu);
  openAuxiliaryPicker.stopPositioning?.();
  openAuxiliaryPicker.stopPositioning = undefined;
  const panel = openAuxiliaryPicker.panel;
  if (typeof panel.hidePopover === 'function' && panel.matches(':popover-open')) panel.hidePopover();
  openAuxiliaryPicker.root.classList.remove('is-open');
  openAuxiliaryPicker.panel.classList.add('hidden');
  unmarkPreviewOccluder(openAuxiliaryPicker.panel);
  openAuxiliaryPicker.trigger.setAttribute('aria-expanded', 'false');
  openAuxiliaryPicker.search?.setAttribute('aria-expanded', 'false');
  if (openAuxiliaryPicker.search) openAuxiliaryPicker.search.value = '';
  openAuxiliaryPicker = null;
  onClose?.();
}

function ensureAuxiliaryPickerGlobals(): void {
  if (auxiliaryPickerGlobalsBound) return;
  auxiliaryPickerGlobalsBound = true;

  document.addEventListener('mousedown', (e) => {
    if (!openAuxiliaryPicker) return;
    const target = e.target as Node;
    if (!openAuxiliaryPicker.root.contains(target)) closeAuxiliaryModelSelectMenu();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && openAuxiliaryPicker) closeAuxiliaryModelSelectMenu();
  });
}

/** Resolve the active option for a native model select (value is authoritative). */
function selectedOptionForSelect(select: HTMLSelectElement): HTMLOptionElement | undefined {
  const value = select.value.trim();
  if (value) {
    const match = [...select.options].find((o) => o.value === value);
    if (match) return match;
  }
  return select.options[select.selectedIndex];
}

/** Sync trigger label and custom menu rows for a mounted auxiliary model combobox. */
export function syncAuxiliaryModelSelectCombobox(select: HTMLSelectElement): void {
  const picker = auxiliaryPickers.get(select);
  if (!picker) return;

  const selectedOpt = selectedOptionForSelect(select);
  if (picker.composerButton) {
    syncComposerModelButtonLabel(picker.composerButton, select.value, selectedOpt);
  } else {
    picker.triggerText.textContent =
      selectedOpt?.text?.trim() || selectedOpt?.label?.trim() || 'Choose a model';
    const triggerTitle = selectedOpt?.title?.trim() || select.value.trim() || '';
    if (triggerTitle) picker.triggerText.title = triggerTitle;
    else picker.triggerText.removeAttribute('title');
  }

  const hasSelectable =
    [...select.options].some((o) =>
      !o.disabled && (o.value.trim() !== '' || o.dataset.modelSelectReset === 'true'),
    ) && !select.disabled;
  picker.trigger.disabled = !hasSelectable;

  picker.pick = (modelId) => {
    if (!picker.keepOpenOnPick) closeModelSelectMenu();
    const resetting = modelId === '' && [...select.options].some((option) =>
      option.value === '' && option.dataset.modelSelectReset === 'true',
    );
    if (select.value === modelId && !resetting) {
      syncAuxiliaryModelSelectCombobox(select);
      return;
    }
    select.value = modelId;
    select.dispatchEvent(new Event('change', { bubbles: true }));
    if (picker.trigger.isConnected && !picker.trigger.hidden) picker.trigger.focus();
  };
  renderModelSelectMenuRows(picker.menu, select, picker.pick, undefined,
    { isolated: true, searchQuery: picker.search?.value ?? '', hostFilter: picker.hostFilter });
  syncModelMenuReasoningDefaultAction(picker.panel.querySelector('.model-menu-actions')!);
  if (openAuxiliaryPicker === picker) picker.position();
}

/** Wrap a native model &lt;select&gt; with the same custom list UI as the top-bar picker. */
export function mountAuxiliaryModelSelectCombobox(
  select: HTMLSelectElement,
  options: 'select' | 'composer' | { appearance?: 'select' | 'composer'; searchable?: boolean; anchor?: HTMLElement; onClose?: () => void; keepOpenOnPick?: boolean; showReasoningDefault?: boolean } = 'select',
): void {
  const appearance = typeof options === 'string' ? options : options.appearance ?? 'select';
  if (auxiliaryPickers.has(select)) return;
  ensureAuxiliaryPickerGlobals();

  const root = document.createElement('div');
  root.className = appearance === 'composer' ? 'composer-model-trigger-wrap' : 'model-select-inner';

  const parent = select.parentElement;
  if (!parent) return;
  parent.insertBefore(root, select);
  root.appendChild(select);

  select.classList.add('model-select-native');
  select.tabIndex = -1;
  select.setAttribute('aria-hidden', 'true');

  const composerButton = appearance === 'composer'
    ? createComposerModelButton(select.getAttribute('aria-label') || 'Active model')
    : undefined;
  const trigger = composerButton?.trigger ?? document.createElement('button');
  trigger.type = 'button';
  if (!composerButton) trigger.className = 'model-select-trigger';
  trigger.setAttribute('aria-haspopup', 'dialog');
  trigger.setAttribute('aria-expanded', 'false');

  const triggerText = composerButton?.labelEl ?? document.createElement('span');
  if (!composerButton) {
    triggerText.className = 'model-select-trigger-text';
    triggerText.textContent = 'Choose a model';
    trigger.appendChild(triggerText);
  }

  const menu = document.createElement('ul');
  menu.className = 'model-select-menu hidden';
  menu.setAttribute('role', 'listbox');

  const labelledBy = select.getAttribute('aria-label')?.trim();
  if (labelledBy) {
    menu.setAttribute('aria-label', labelledBy);
    trigger.setAttribute('aria-label', labelledBy);
  }
  menu.id = `auxiliary-model-menu-${++auxiliaryPickerId}`;
  menu.tabIndex = -1;
  trigger.setAttribute('aria-controls', menu.id);

  root.appendChild(trigger);
  const panel = document.createElement('div');
  panel.className = 'model-select-popover auxiliary-model-popover hidden';
  // A pick can rebuild its row before the document's outside-click check runs.
  panel.addEventListener('mousedown', event => event.stopPropagation());
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', labelledBy || 'Choose a model');
  // Top-layer rendering escapes scroll/transform clipping while retaining dialog ownership.
  if (typeof panel.showPopover === 'function') panel.setAttribute('popover', 'manual');
  const filters = document.createElement('div');
  filters.className = 'model-select-host-filter';
  filters.setAttribute('role', 'group');
  filters.setAttribute('aria-label', 'Model filters');
  const searchWrap = document.createElement('div');
  searchWrap.className = 'model-host-filter-search-wrap';
  const search = document.createElement('input');
  search.dataset.modelSearchIsolated = 'true';
  search.type = 'search';
  search.className = 'model-host-filter-search model-host-filter-search-input';
  search.placeholder = 'Search models or providers…';
  search.setAttribute('aria-label', `Search ${labelledBy || 'models'}`);
  search.setAttribute('role', 'combobox');
  search.setAttribute('aria-autocomplete', 'list');
  search.setAttribute('aria-controls', menu.id);
  search.setAttribute('aria-expanded', 'false');
  menu.classList.remove('hidden');
  searchWrap.append(search);
  filters.append(searchWrap);
  const segments = document.createElement('div');
  segments.className = 'model-host-filter-segmented';
  for (const { id, label } of HOST_FILTER_CHOICES) {
    const button = document.createElement('button');
    button.type = 'button'; button.className = 'model-host-filter-segment';
    button.textContent = label; button.setAttribute('aria-pressed', String(id === 'all'));
    button.addEventListener('click', () => {
      picker.hostFilter = id;
      segments.querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', String(b === button)));
      resetModelProviderBrowser(menu);
      syncAuxiliaryModelSelectCombobox(select);
    });
    segments.append(button);
  }
  filters.append(segments);
  panel.append(filters, menu);
  search.addEventListener('input', () => syncAuxiliaryModelSelectCombobox(select));
  root.appendChild(panel);

  const position = () => {
    const anchor = typeof options === 'object' && options.anchor || trigger;
    positionAnchoredModelPicker(panel, anchor, 'below', 4, 620);
  };
  const picker: AuxiliaryModelSelectPicker = { root, trigger, triggerText, menu, panel, search, hostFilter: 'all', position, composerButton, pick: () => {} };
  if (typeof options === 'object') {
    picker.onClose = options.onClose;
    picker.keepOpenOnPick = options.keepOpenOnPick;
  }
  auxiliaryPickers.set(select, picker);
  mountModelMenuActions(panel, {
    showReasoningDefault: typeof options === 'object' ? options.showReasoningDefault : undefined,
    fallbackToGlobal: false,
    resolveSelectValue: () => {
      const selected = selectedOptionForSelect(select);
      return selected && providerIdForOption(selected) && !decodeModelSelectKey(selected.value)
        ? encodeModelSelectKey(providerIdForOption(selected), modelIdForOption(selected)) : select.value;
    },
    closeMenu: closeAuxiliaryModelSelectMenu,
  });

  select.addEventListener('change', () => {
    syncAuxiliaryModelSelectCombobox(select);

  });

  let activeIndex = -1;
  trigger.addEventListener('click', () => {
    if (trigger.disabled) return;
    if (openAuxiliaryPicker === picker) {
      closeAuxiliaryModelSelectMenu();
      return;
    }
    closeModelSelectMenu();
    closeAuxiliaryModelSelectMenu();
    openAuxiliaryPicker = picker;
    delete panel.dataset.placement;
    picker.root.classList.add('is-open');
    picker.panel.classList.remove('hidden');
    markPreviewOccluder(picker.panel, 'menu');
    picker.trigger.setAttribute('aria-expanded', 'true');
    search?.setAttribute('aria-expanded', 'true');
    syncAuxiliaryModelSelectCombobox(select);
    if (typeof panel.showPopover === 'function') panel.showPopover();
    position();
    const onScroll = (event: Event) => { if (!panel.contains(event.target as Node)) position(); };
    window.addEventListener('resize', position);
    window.visualViewport?.addEventListener('resize', position);
    window.visualViewport?.addEventListener('scroll', position);
    document.addEventListener('scroll', onScroll, true);
    const observer = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(position);
    observer?.observe(panel);
    const removalObserver = typeof MutationObserver === 'undefined' ? undefined : new MutationObserver(() => {
      if (!root.isConnected && openAuxiliaryPicker === picker) closeAuxiliaryModelSelectMenu();
    });
    removalObserver?.observe(document.body, { childList: true, subtree: true });
    picker.stopPositioning = () => {
      observer?.disconnect();
      removalObserver?.disconnect();
      window.removeEventListener('resize', position);
      window.visualViewport?.removeEventListener('resize', position);
      window.visualViewport?.removeEventListener('scroll', position);
      document.removeEventListener('scroll', onScroll, true);
    };
    activeIndex = -1;
    menu.removeAttribute('aria-activedescendant');
    search?.removeAttribute('aria-activedescendant');
    (search || menu).focus();
  });

  root.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      if (openAuxiliaryPicker === picker) { event.preventDefault(); closeAuxiliaryModelSelectMenu(); trigger.focus(); }
      return;
    }
    if (openAuxiliaryPicker !== picker) {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      event.preventDefault(); trigger.click(); activeIndex = -1;
    }
    if ((event.target as HTMLElement).closest('.model-menu-actions')) return;
    if (event.defaultPrevented || handleModelProviderBrowserKeydown(menu, event)) return;
    if ((event.target as HTMLElement).closest('button, select')) return;
    const rows = listModelMenuOptions(menu);
    if (!rows.length) return;
    // A search highlights its first match when it renders, so Enter picks it.
    if (activeIndex < 0) activeIndex = activeModelMenuRowIndex(menu);
    if ((event.key === 'Enter' || (event.key === ' ' && event.target === menu)) && activeIndex >= 0) {
      event.preventDefault(); picker.pick(rows[activeIndex]?.dataset.value || ''); return;
    }
    if (event.key === 'Enter' && event.target === search) { event.preventDefault(); return; }
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    if (event.target === search && ['Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    activeIndex = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1
      : activeIndex < 0 ? (event.key === 'ArrowUp' ? rows.length - 1 : 0)
        : Math.max(0, Math.min(rows.length - 1, activeIndex + (event.key === 'ArrowUp' ? -1 : 1)));
    rows.forEach((row, index) => {
      row.classList.toggle('model-select-option--active', index === activeIndex);
      row.id = `${menu.id}-option-${index}`;
    });
    menu.setAttribute('aria-activedescendant', rows[activeIndex].id);
    search?.setAttribute('aria-activedescendant', rows[activeIndex].id);
    rows[activeIndex].scrollIntoView({ block: 'nearest' });
  });
  search?.addEventListener('input', () => {
    activeIndex = -1; menu.removeAttribute('aria-activedescendant'); search.removeAttribute('aria-activedescendant');
  });

  syncAuxiliaryModelSelectCombobox(select);
}

/** Release a picker before replacing a dynamic editor or activity view. */
export function unmountAuxiliaryModelSelectCombobox(select: HTMLSelectElement): void {
  const picker = auxiliaryPickers.get(select);
  if (!picker) return;
  if (openAuxiliaryPicker === picker) closeAuxiliaryModelSelectMenu();
  auxiliaryPickers.delete(select);
}

/** Canonical model id for capability tooltip lines (strip composite select encoding). */
function tooltipModelIdForOptionValue(value: string): string {
  return decodeModelSelectKey(value)?.modelId ?? value;
}

function producerForOptionValue(value: string) {
  return resolveModelProducer(tooltipModelIdForOptionValue(value), modelCache.get(value)?.owned_by);
}

/** The row's logo: its maker's, else its provider's (see provider-logo.ts). */
function createProducerLogoSpan(value: string): HTMLSpanElement | null {
  const logo = document.createElement('span');
  logo.className = 'model-producer-logo';
  logo.setAttribute('aria-hidden', 'true');
  const modelId = tooltipModelIdForOptionValue(value);
  if (!applyModelLogo(logo, modelId, decodeModelSelectKey(value)?.providerId, modelCache.get(value)?.owned_by)) return null;
  return logo;
}

/** Append one selectable row for an <option> (shared by flat options and optgroup children). */
function appendModelOptionRow(
  menu: HTMLUListElement,
  opt: HTMLOptionElement,
  selectedValue: string,
  indented = false,
  onSelect?: ModelSelectPickHandler,
  displayLabel?: string,
  variantValues?: string[],
  onFavoriteChange?: () => void,
  favoriteKey = opt.value,
): void {
  const id = opt.value.trim();
  if (!id) return;

  const cached = modelCache.get(id)
    ?? modelCache.get(encodeModelSelectKey(providerIdForOption(opt), modelIdForOption(opt)));
  let loadState: ModelLoadState = cached ? resolveModelState(cached) : 'unknown';
  if (isModelLoadUnloadBusy() && id === getModelLoadUnloadTargetSelectValue()) {
    loadState = 'loading';
  }
  const canonicalModelId = modelIdForOption(opt);

  const wrapper = document.createElement('li');
  wrapper.className = 'model-select-row';
  wrapper.setAttribute('role', 'presentation');
  const li = document.createElement('button');
  li.type = 'button';
  li.className = 'model-select-option';
  if (indented) li.classList.add('model-select-option--grouped');
  if (id === selectedValue || variantValues?.includes(selectedValue)) {
    li.classList.add('model-select-option--selected');
    li.setAttribute('aria-selected', 'true');
  } else {
    li.setAttribute('aria-selected', 'false');
  }
  li.setAttribute('role', 'option');
  li.dataset.value = id;

  const caps = cached?.capabilities;
  const probedAt = getLastCapabilitiesProbedAt();
  const tipId = canonicalModelId;
  const rowTitle = caps
    ? formatCapabilityTooltip(tipId, caps, probedAt)
    : opt.title?.trim() || tipId;
  li.title = rowTitle;

  const logo = createProducerLogoSpan(id);

  const dot = document.createElement('span');
  dot.className = 'model-load-dot';
  dot.setAttribute('aria-hidden', 'true');
  dot.dataset.loadState = loadState;

  const label = document.createElement('span');
  label.className = 'model-select-option-label';
  const fullLabel = displayLabel ?? opt.text;
  const suffix = fullLabel.lastIndexOf(' — ');
  label.textContent = opt.dataset.modelLabel || (suffix >= 0 ? fullLabel.slice(0, suffix) : fullLabel);
  label.title = rowTitle;
  const detail = document.createElement('span');
  detail.className = 'model-select-option-detail';
  detail.textContent = providerLabelForOption(opt);
  const copy = document.createElement('span');
  copy.className = 'model-select-option-copy';
  copy.append(label, detail);

  const activityEl = document.createElement('span');
  activityEl.className = 'model-select-option-activity';
  activityEl.dataset.activityFor = canonicalModelId;
  activityEl.setAttribute('aria-hidden', 'true');
  activityEl.textContent = activitySuffixForModelId(canonicalModelId);

  const badges = formatCapabilityBadges(caps);
  if (logo) li.appendChild(logo);
  if (badges.length > 0) {
    const badgeSpan = document.createElement('span');
    badgeSpan.className = 'model-cap-badges';
    badgeSpan.setAttribute('aria-hidden', 'true');
    for (const text of badges) {
      const chip = document.createElement('span');
      chip.className = 'model-cap-badge';
      chip.textContent = text;
      badgeSpan.appendChild(chip);
    }
    li.appendChild(dot);
    li.appendChild(copy);
    li.appendChild(activityEl);
    detail.appendChild(badgeSpan);
  } else {
    li.appendChild(dot);
    li.appendChild(copy);
    li.appendChild(activityEl);
  }

  li.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const value = li.dataset.value ?? id;
    if (onSelect) onSelect(value);
    else pickModel(value);
  });
  li.addEventListener('click', event => {
    // Pointer selection runs on mousedown; native keyboard activation runs on click.
    if (event.detail === 0) {
      if (onSelect) onSelect(li.dataset.value ?? id);
      else pickModel(li.dataset.value ?? id);
    }
  });

  if (li.getAttribute('aria-selected') === 'true') {
    li.insertAdjacentHTML('beforeend', iconHtml('check', { className: 'model-select-option-check' }));
  }

  const favorite = document.createElement('button');
  favorite.type = 'button';
  favorite.className = 'model-select-favorite';
  favorite.dataset.favoriteKey = favoriteKey;
  const starred = readModelPickerPreferences().favorites.includes(favoriteKey);
  favorite.setAttribute('aria-pressed', String(starred));
  favorite.setAttribute('aria-label', `${starred ? 'Unfavorite' : 'Favorite'} ${fullLabel}`);
  favorite.title = starred ? 'Remove from favorites' : 'Add to favorites';
  favorite.innerHTML = iconHtml(starred ? 'starFilled' : 'star');
  favorite.addEventListener('mousedown', event => event.stopPropagation());
  favorite.addEventListener('click', event => {
    const browser = menu.closest('.model-select-menu') ?? menu;
    event.stopPropagation();
    toggleModelPickerFavorite(favoriteKey);
    const keyboard = event.detail === 0;
    onFavoriteChange?.();
    if (keyboard) {
      const next = [...browser.querySelectorAll<HTMLButtonElement>('.model-select-favorite')]
        .find(button => button.dataset.favoriteKey === favoriteKey)
        ?? browser.querySelector<HTMLElement>(document.documentElement.classList.contains('mn-phone')
          ? '.model-browser-back' : '.model-browser-favorites-tab');
      next?.focus();
    }
  });

  wrapper.append(li, favorite);
  menu.appendChild(wrapper);
}

type ModelMenuEntry = { options: HTMLOptionElement[]; cursorFamily?: string };

function modelMenuEntries(options: HTMLOptionElement[]): ModelMenuEntry[] {
  const entries: ModelMenuEntry[] = [];
  const cursorGroups = new Map<string, ModelMenuEntry>();
  for (const option of options) {
    if (providerIdForOption(option) !== 'cursor-agent-cli'
      || (option.dataset.modelId && !decodeModelSelectKey(option.value))) {
      entries.push({ options: [option] });
      continue;
    }
    const key = cursorVariantFamilyKey(tooltipModelIdForOptionValue(option.value));
    let entry = cursorGroups.get(key);
    if (!entry) {
      entry = { options: [], cursorFamily: key };
      cursorGroups.set(key, entry);
      entries.push(entry);
    }
    entry.options.push(option);
  }
  return entries;
}

function cursorGroupLabel(option: HTMLOptionElement): string {
  const [name, provider] = option.text.split(' — ');
  const thinking = cursorVariantParts(tooltipModelIdForOptionValue(option.value))?.thinking;
  const note = name.match(/\s+\(NO ZDR\)$/i)?.[0] ?? '';
  const base = name.slice(0, name.length - note.length)
    .replace(/\s+fast\s*$/i, '')
    .replace(/\s+thinking\s*$/i, '')
    .replace(/\s+(?:none|minimal|low|medium|high|extra high|xhigh|max)\s*$/i, '')
    .replace(/\s+thinking\s*$/i, '')
    .trim() + (thinking ? ' Thinking' : '') + note;
  return provider ? `${base} — ${provider}` : base;
}

function appendModelMenuEntry(
  menu: HTMLUListElement,
  entry: ModelMenuEntry,
  selectedValue: string,
  indented: boolean,
  onSelect?: ModelSelectPickHandler,
  onFavoriteChange?: () => void,
): void {
  if (!entry.cursorFamily || entry.options.length < 2) {
    appendModelOptionRow(menu, entry.options[0], selectedValue, indented, onSelect,
      undefined, undefined, onFavoriteChange, favoriteKeyForEntry(entry));
    return;
  }
  const selected = entry.options.find((option) => option.value === selectedValue)
    ?? entry.options.find((option) => {
      const parts = cursorVariantParts(tooltipModelIdForOptionValue(option.value));
      return parts?.effort === 'medium' && !parts.fast;
    })
    ?? entry.options.find((option) => !cursorVariantParts(tooltipModelIdForOptionValue(option.value))?.fast)
    ?? entry.options[0];
  appendModelOptionRow(
    menu, selected, selectedValue, indented, onSelect,
    cursorGroupLabel(selected), entry.options.map((option) => option.value),
    onFavoriteChange, favoriteKeyForEntry(entry),
  );
}

/**
 * Flatten all selectable options from the native select (including optgroup children).
 * A hidden option (an alias's pinned twin) is listed only while it is the selection.
 */
function collectSelectOptions(sel: HTMLSelectElement, selectedValue = sel.value): HTMLOptionElement[] {
  const options: HTMLOptionElement[] = [];
  const listed = (option: HTMLOptionElement) => option.value.trim() && !option.disabled
    && (!option.hidden || option.value === selectedValue);
  for (const child of [...sel.children]) {
    const tag = child.tagName;
    if (tag === 'OPTGROUP') {
      for (const el of [...child.children]) {
        if (el.tagName === 'OPTION' && listed(el as HTMLOptionElement) && !(child as HTMLOptGroupElement).disabled) {
          options.push(el as HTMLOptionElement);
        }
      }
    } else if (tag === 'OPTION' && listed(child as HTMLOptionElement)) {
      options.push(child as HTMLOptionElement);
    }
  }
  return options;
}

function providerLabelForOption(option: HTMLOptionElement): string {
  const label = option.dataset.providerLabel?.trim();
  if (label) return label;
  const suffix = option.text.lastIndexOf(' — ');
  if (suffix >= 0) return option.text.slice(suffix + 3).trim();
  if (option.parentElement?.tagName === 'OPTGROUP') {
    return (option.parentElement as HTMLOptGroupElement).label;
  }
  return providerIdForOption(option) || 'Local models';
}

function favoriteKeyForEntry(entry: ModelMenuEntry): string {
  return entry.cursorFamily
    ? encodeModelSelectKey(providerIdForOption(entry.options[0]), entry.cursorFamily)
    : decodeModelSelectKey(entry.options[0].value) ? entry.options[0].value
      : encodeModelSelectKey(providerIdForOption(entry.options[0]), modelIdForOption(entry.options[0]));
}

/** Rebuild model list rows into any menu element (shared by top bar and OS menubar). */
export function renderModelSelectMenuRows(
  menu: HTMLUListElement,
  sel: HTMLSelectElement,
  onSelect?: ModelSelectPickHandler,
  selectedValueOverride?: string,
  filters?: { isolated?: boolean; searchQuery?: string; hostFilter?: ModelHostFilter },
): void {
  const selectedValue = selectedValueOverride?.trim() || sel.value;
  if (refreshModelPoolPicker(menu)) return;
  const scrollTop = menu.scrollTop;
  menu.innerHTML = '';
  menu.removeAttribute('aria-activedescendant');

  // Routing reset is an action, so model catalog filters must never hide it.
  const resetOption = [...sel.options].find((option) =>
    option.value === '' && option.dataset.modelSelectReset === 'true' && !option.disabled,
  );
  if (resetOption && onSelect) {
    const resetWrap = document.createElement('li');
    resetWrap.setAttribute('role', 'presentation');
    const reset = document.createElement('button');
    reset.type = 'button';
    reset.className = 'model-select-option model-select-reset';
    reset.dataset.value = '';
    reset.setAttribute('role', 'option');
    reset.setAttribute('aria-selected', String(selectedValue === ''));
    reset.textContent = resetOption.text;
    reset.addEventListener('mousedown', (event) => {
      event.preventDefault();
      onSelect('');
    });
    reset.addEventListener('click', event => { if (event.detail === 0) onSelect(''); });
    resetWrap.append(reset);
    menu.appendChild(resetWrap);
  }

  if (menu === getElements().menu) modelMenuActiveIndex = -1;
  const allOptions = collectSelectOptions(sel, selectedValue);
  if (allOptions.length === 0) {
    resetModelProviderBrowser(menu);
    menu.classList.remove('model-provider-browser');
    if (menu.getAttribute('aria-busy') === 'true' || sel.id === 'modelSelect') {
      const loading = document.createElement('li');
      loading.className = 'model-select-empty-filter';
      loading.setAttribute('role', 'status');
      loading.textContent = menu.getAttribute('aria-busy') === 'true' || sel.getAttribute('aria-busy') === 'true'
        ? 'Loading models…' : sel.options[0]?.text || 'No models found';
      menu.append(loading);
    }
    return;
  }

  const hostFilter = filters?.hostFilter ?? (filters?.isolated ? 'all' : getModelHostFilter());
  const loadFilter = filters?.isolated ? 'all' : getModelLocalLoadFilter();
  const libraryFilter = filters?.isolated ? 'all' : getModelLibraryFilter();
  const searchQuery = filters?.searchQuery ?? getModelSearchQuery();
  let options = filterOptionsByHost(allOptions, hostFilter);
  if (hostFilter === 'local') {
    options = filterOptionsByLocalLoad(options, loadFilter);
  }
  options = filterOptionsByLibrary(options, libraryFilter);
  options = filterOptionsBySearch(options, searchQuery);
  if (options.length === 0) {
    resetModelProviderBrowser(menu);
    menu.classList.remove('model-provider-browser');
    const empty = document.createElement('li');
    empty.className = 'model-select-empty-filter';
    empty.setAttribute('role', 'presentation');
    empty.textContent = emptyFilterMessage(hostFilter, loadFilter, libraryFilter, searchQuery);
    menu.appendChild(empty);
    return;
  }

  const entries = modelMenuEntries(options);
  const preferences = readModelPickerPreferences();
  const rerender = () => renderModelSelectMenuRows(menu, sel, onSelect, selectedValueOverride, filters);
  const pick: ModelSelectPickHandler = value => {
    const option = options.find(candidate => candidate.value === value);
    if (!option || option.disabled) return;
    recordModelPickerUse(providerIdForOption(option));
    if (onSelect) onSelect(value);
    else pickModel(value);
  };
  const appendEntry = (list: HTMLUListElement, entry: ModelMenuEntry) => {
    appendModelMenuEntry(list, entry, selectedValue, false, pick, rerender);
  };
  if (searchQuery.trim() || !options.some(option => providerIdForOption(option))) {
    resetModelProviderBrowser(menu);
    menu.classList.remove('model-provider-browser');
    menu.setAttribute('role', 'listbox');
    for (const entry of entries) appendEntry(menu, entry);
  } else {
    const groups = new Map<string, ModelBrowserGroup<ModelMenuEntry>>();
    for (const entry of entries) {
      const option = entry.options[0];
      const id = providerIdForOption(option);
      let group = groups.get(id);
      if (!group) {
        group = { id, label: providerLabelForOption(option), local: isLocalProviderId(id, option), entries: [], hasFavorites: false };
        groups.set(id, group);
      }
      group.entries.push(entry);
      if (preferences.favorites.includes(favoriteKeyForEntry(entry))) group.hasFavorites = true;
    }
    // Providers that could not be reached stay in the rail, dimmed, saying what to do.
    if (hostFilter === 'all' && libraryFilter === 'all') {
      for (const problem of getUnreachableProviders()) {
        if (groups.has(problem.providerId)) continue;
        groups.set(problem.providerId, { id: problem.providerId, label: problem.label, local: isLocalProviderId(problem.providerId),
          entries: [], hasFavorites: false, problem: { title: problem.title, hint: problem.hint } });
      }
    }
    const selectedOption = options.find(option => option.value === selectedValue);
    renderModelProviderBrowser(menu, [...groups.values()],
      entries.filter(entry => preferences.favorites.includes(favoriteKeyForEntry(entry))), appendEntry, rerender,
      selectedOption && providerIdForOption(selectedOption), {
        retry: () => { void import('../api/models').then((m) => m.fetchModels({ refresh: true })).then(rerender).catch(() => {}); },
        openProviders: () => {
          closeModelSelectMenu();
          void import('./settings-page').then((settings) => settings.openSettings('providers'));
        },
      });
  }
  menu.scrollTop = scrollTop;
  // Command-palette convention: while searching, the first match is highlighted so Enter picks it.
  if (searchQuery.trim()) {
    const first = listModelMenuOptions(menu).findIndex(row => Boolean(row.dataset.value?.trim()));
    if (first >= 0) syncModelMenuActiveOption(menu, first, false);
  }
  if (menu !== getElements().menu) modelMenuActiveIndex = -1;
  void import('../api/models').then((m) => m.updateModelLoadUnloadButtons());
}

/** Rebuild menu rows and trigger label from the native select + model cache. */
export function syncModelSelectPicker(): void {
  const { sel, trigger, triggerText, menu } = getElements();
  if (!sel || !trigger || !triggerText || !menu) return;

  const selectedValue = sel.value;
  const selectedOpt = sel.options[sel.selectedIndex];
  const nextText = selectedOpt?.text?.trim() || selectedOpt?.label?.trim() || 'Choose a model';
  if (triggerText.textContent !== nextText) triggerText.textContent = nextText;

  const triggerTitle =
    selectedOpt?.title?.trim() || selectedValue.trim() || '';
  if (triggerTitle) triggerText.title = triggerTitle;
  else triggerText.removeAttribute('title');

  // Even an empty catalog can recover on the next open.
  trigger.disabled = sel.disabled;

  queueOpenModelMenuSync();
  syncAllModelMenuReasoningDefaults();
  const CustomEventCtor = document.defaultView?.CustomEvent ?? CustomEvent;
  document.dispatchEvent(new CustomEventCtor('minnow:model-select-synced'));
}

function queueOpenModelMenuSync(): void {
  if (!open || menuSyncQueued) return;
  menuSyncQueued = true;
  queueMicrotask(() => {
    menuSyncQueued = false;
    if (!open) return;
    const { menu, sel } = getElements();
    if (menu && sel) renderModelSelectMenuRows(menu, sel);
  });
}

/** Bind trigger, outside click, and escape for the model combobox. */
function ensureTopBarHostFilterBar(): void {
  const root = document.querySelector('.model-select-inner');
  const menu = document.getElementById('modelSelectMenu');
  if (!root || !menu || root.querySelector('.model-select-popover')) return;

  const shell = document.createElement('div');
  shell.className = 'model-select-popover hidden';
  menu.parentNode?.insertBefore(shell, menu);
  shell.appendChild(menu);

  const filterBar = mountModelHostFilterBar(shell, {
    onFilterChange: () => {
      const { sel, menu: menuEl } = getElements();
      if (sel && menuEl) renderModelSelectMenuRows(menuEl, sel);
    },
    onAfterRefresh: () => {
      queueOpenModelMenuSync();
    },
  });

  mountModelMenuActions(shell, {
    resolveSelectValue: () => {
      const { sel } = getElements();
      return sel?.value.trim() ?? '';
    },
    closeMenu: closeModelSelectMenu,
    onReasoningDefaultChange: (selectValue) => {
      void import('./chat-model-ui').then((m) => {
        m.refreshActiveChatReasoningDefault(selectValue);
      });
    },
  });
  mountModelPoolPickerHost({
    panel: shell, menu: menu as HTMLUListElement, filterBar,
    select: () => getElements().sel,
    selectedValue: () => getElements().sel?.value || '',
    query: getModelSearchQuery,
    pick: pickModel,
    renderModels: () => {
      syncAllModelHostFilterBars();
      const elements = getElements();
      if (elements.sel && elements.menu) renderModelSelectMenuRows(elements.menu, elements.sel);
    },
    closeMenu: () => { closeModelSelectMenu(); },
  });
}

export function initModelSelectPicker(): void {
  if (pickerBound) return;
  pickerBound = true;

  const { trigger } = getElements();
  if (!trigger) return;

  ensureTopBarHostFilterBar();

  trigger.addEventListener('click', () => {
    toggleModelSelectMenu();
  });

  document.addEventListener('mousedown', (e) => {
    if (!open) return;
    const target = e.target as Node;
    const { root } = getElements();
    if (root && !root.contains(target)) closeModelSelectMenu();
  });

  document.addEventListener('keydown', (e) => {
    if (!open) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      if (closeModelSelectMenu()) getElements().trigger?.focus();
      return;
    }
    handleTopBarModelMenuKeydown(e);
  });
}
