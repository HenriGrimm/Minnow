import { ChatContractError, resolveModelSelection, validateModelOptions, validateModelSelection } from './contracts.js';
import { cursorVariantParts, reasoningFavoriteKey, resolveCursorVariantId, usesCliReasoningFavorite } from '../../src/models/cursor-variants.mjs';
import {
  ensureGlm53ReasoningAllowedOptions,
  ensureQwen38ReasoningAllowedOptions,
  GLIMMER_REASONING_OPTIONS,
  isMuseGlimmerModelId,
  nemoChonkNanoReasoning,
  isQwen4ModelId,
  normalizeReasoningAllowedOptions,
  qwen4ReasoningDefault,
  qwen4ReasoningOptions,
} from '../runner/reasoning-effort.js';

export const AGENT_POOL_PROVIDER_ID = 'minnow-router';
export const AGENT_LIBRARY_PROVIDER_ID = 'minnow-library';

function parsed(result) {
  if (!result.ok) throw new ChatContractError(result.error.code, result.error.message, { path: result.error.path });
  return result.value;
}

function abort(context) { context.signal?.throwIfAborted(); }
function unavailable(message, failure) { throw new ChatContractError('model_unavailable', message, { failure }); }
function unsupported(message) { throw new ChatContractError('options_unsupported', message); }
function text(value, fallback = '') { return typeof value === 'string' && value.trim() ? value.trim().slice(0, 200) : fallback; }
function samePair(a, b) { return a?.providerId === b?.providerId && a?.modelId === b?.modelId; }

/** Production reads are lazy; callers can replace them without touching a live profile. */
export function createAgentModelAdapters(overrides = {}) {
  return {
    listProviders: async () => (await import('../providers/store.js')).listProviders(),
    // Shared for a minute: every send inspects its model, and remote catalogs
    // cost a network round trip (providers/catalog-cache.js).
    listModels: async (id) => (await import('../providers/catalog-cache.js')).cachedProviderModels(id),
    refreshModels: async (id) => (await import('../providers/catalog-cache.js')).cachedProviderModels(id, { refresh: true }),
    readCapabilities: async (id) => (await import('../providers/capabilities-store.js')).readCapabilities(id),
    readReasoningDefaults: async () => (await (await import('../config/store.js')).readConfigJson('model-reasoning-defaults.json'))?.defaults,
    listPools: async () => {
      const store = await (await import('../model-routers/store.js')).getRouterWorkspace();
      return { routers: store.routers, revision: store.revision };
    },
    resolvePoolId: async (id, workspacePath) => (await import('../model-routers/store.js')).resolveRouterId(id, workspacePath),
    poolAvailability: async (pool, request) => (await import('../model-routers/availability.js')).routerAvailability(pool, request),
    listLibraryModels: async () => (await import('../models/cached.js')).listCachedModels(),
    resolveLibraryTarget: async (id) => (await import('../models/library-binding.js')).resolveLibraryCachedTarget(id),
    listServes: async () => (await import('../models/serve.js')).listServes(),
    listAgentTypes: async () => (await import('../sub-agents/config.js')).loadSubAgentFile(),
    modelAvailability: async (selection) => {
      const { getAllowanceTracker, allowanceContext } = await import('../generations/allowance.js');
      return (await getAllowanceTracker()).availability(await allowanceContext(selection.providerId, selection.modelId));
    },
    ...overrides,
    // A replaced catalog has no shared copy to go stale.
    ...(overrides.listModels && !overrides.refreshModels ? { refreshModels: undefined } : {}),
  };
}

/** No model-name guessing beyond the reasoning catalog normalization shared by the runner. */
export function modelOptionSupport(model, providerCapabilities = {}, provider = {}) {
  const modelId = model?.id ?? '';
  const probed = providerCapabilities.models?.[modelId] ?? {};
  const rowCaps = model?.capabilities ?? {};
  const raw = model?.reasoning?.allowed_options ?? rowCaps.reasoningAllowedOptions;
  const advertised = Array.isArray(raw) ? raw : [];
  const api = model?.api ?? provider.apiKind;
  const nano = probed.reasoning !== false ? nemoChonkNanoReasoning(modelId, api) : undefined;
  const qwen4 = isQwen4ModelId(modelId) && (!api || api === 'openai-v1' || api === 'lm-studio-v0');
  const glimmer = isMuseGlimmerModelId(modelId);
  const allowed = glimmer ? GLIMMER_REASONING_OPTIONS
    : nano ? nano.reasoningAllowedOptions
    : probed.reasoning === false ? [] : qwen4 ? qwen4ReasoningOptions(advertised.length || api !== 'lm-studio-v0' ? advertised : ['off', 'on'])
    : ensureGlm53ReasoningAllowedOptions(modelId,
    ensureQwen38ReasoningAllowedOptions(modelId, normalizeReasoningAllowedOptions(advertised, modelId)));
  const knownReasoning = glimmer || probed.reasoning !== false && (allowed.length > 0 || probed.reasoning === true || rowCaps.reasoning === true
      || model?.reasoning === true || typeof model?.reasoning === 'object');
  const alwaysOn = allowed.length > 0 && !allowed.includes('off') && allowed.some((value) => value !== 'on');
  const thinkingModes = ['inherit'];
  if (knownReasoning) thinkingModes.push('on');
  if (!glimmer && (probed.reasoning === false || model?.reasoning === false || (knownReasoning && !alwaysOn))) thinkingModes.push('off');
  const nativeBudget = providerCapabilities.supportsThinkingBudget === true || rowCaps.supportsThinkingBudget === true;
  const budget = nativeBudget ? 'native' : knownReasoning && provider.apiKind !== 'agent-cli-v1' ? 'runner' : null;
  const advertisedDefault = nano?.reasoningDefault ?? model?.reasoning?.default ?? rowCaps.reasoningDefault;
  const reasoningDefault = glimmer ? 'xhigh' : qwen4 ? qwen4ReasoningDefault(allowed, advertisedDefault) : text(advertisedDefault);
  return Object.freeze({
    reasoningEffort: Object.freeze([...allowed]),
    ...(provider.apiKind === 'agent-cli-v1' && model?.supportsFastMode === true ? { fastMode: true } : {}),
    thinkingMode: Object.freeze(thinkingModes),
    thinkingBudgetTokens: Object.freeze({ supported: budget !== null, enforcement: budget }),
    sendCapabilities: Object.freeze({
      reasoning: knownReasoning,
      reasoningAllowedOptions: Object.freeze([...allowed]),
      ...(reasoningDefault ? { reasoningDefault } : {}),
    }),
  });
}

/**
 * `unverifiedThinking` accepts on/off for a model nothing is known about: the
 * composer offers a person that switch, and the runner sends it as a hint.
 */
export function assertSupportedModelOptions(options, support, { unverifiedThinking = false } = {}) {
  const unknownThinking = unverifiedThinking && support.thinkingMode.every(mode => mode === 'inherit');
  const value = parsed(validateModelOptions(options ?? {}));
  if (value.fastMode === true && support.fastMode !== true) unsupported('Fast mode is not advertised by the selected model');
  if (value.thinkingBudgetTokens === 0 && value.thinkingMode === undefined) value.thinkingMode = 'off';
  if (value.reasoningEffort !== undefined && !support.reasoningEffort.includes(value.reasoningEffort)) unsupported(`Reasoning effort ${value.reasoningEffort} is not advertised by the selected model. ${support.reasoningEffort.length ? 'Supported values: ' + support.reasoningEffort.join(', ') : 'Omit reasoningEffort to inherit'}.`);
  if (value.thinkingMode !== undefined && !unknownThinking && !support.thinkingMode.includes(value.thinkingMode)) unsupported(`Thinking ${value.thinkingMode} is not supported or verified for the selected model. Supported values: ${support.thinkingMode.join(', ')}.`);
  if (value.thinkingBudgetTokens > 0 && !support.thinkingBudgetTokens.supported) unsupported('A thinking budget is not supported or verified for the selected model');
  if (value.thinkingMode === 'off' && value.reasoningEffort !== undefined && value.reasoningEffort !== 'off') unsupported('Thinking off conflicts with the selected reasoning effort');
  if (value.thinkingMode === 'on' && value.reasoningEffort === 'off') unsupported('Thinking on conflicts with reasoning off');
  return value;
}

function configuredPair(row, field, required = false) {
  if (!row || !text(row.modelId)) return null;
  if (!text(row.providerId)) {
    if (required) throw new ChatContractError('invalid_request', `Choose a complete provider/model pair for ${field}`);
    return null;
  }
  return parsed(validateModelSelection({ providerId: row.providerId, modelId: row.modelId, ...(Object.hasOwn(row, 'options') ? { options: row.options } : {}) }));
}

function typeOptions(type) {
  const options = { ...(type?.options ?? {}) };
  for (const key of ['reasoningEffort', 'thinkingMode', 'thinkingBudgetTokens']) {
    if (type?.[key] !== undefined && type[key] !== '' && !Object.hasOwn(options, key)) options[key] = type[key];
  }
  return parsed(validateModelOptions(options));
}

function overlayOptions(base, overrides = {}) {
  const result = { ...base };
  if (overrides.reasoningEffort !== undefined && !Object.hasOwn(overrides, 'thinkingMode')) delete result.thinkingMode;
  if (overrides.thinkingMode === 'off') {
    if (!Object.hasOwn(overrides, 'reasoningEffort')) delete result.reasoningEffort;
    if (!Object.hasOwn(overrides, 'thinkingBudgetTokens')) delete result.thinkingBudgetTokens;
  }
  if (overrides.thinkingBudgetTokens === 0 && !Object.hasOwn(overrides, 'thinkingMode')) {
    result.thinkingMode = 'off';
    if (!Object.hasOwn(overrides, 'reasoningEffort')) delete result.reasoningEffort;
  }
  return { ...result, ...overrides };
}

/** One read snapshot/cache per selection or discovery call, without session startup/model loading. */
export function createAgentCatalogContext(context = {}) {
  const adapters = createAgentModelAdapters(context.adapters);
  const catalogs = new Map();
  const capabilities = new Map();
  let providers;
  let library;
  let serves;
  let pools;
  const load = (map, id, read) => {
    if (!map.has(id)) map.set(id, Promise.resolve().then(() => { abort(context); return read(id); }));
    return map.get(id);
  };
  return {
    ...context,
    adapters,
    providers: () => providers ??= Promise.resolve().then(() => { abort(context); return adapters.listProviders(); }).then((result) => Array.isArray(result) ? result : result?.providers ?? []),
    catalog: (id) => load(catalogs, id, adapters.listModels),
    capabilities: (id) => load(capabilities, id, adapters.readCapabilities).catch(() => ({ models: {} })),
    library: () => library ??= Promise.resolve().then(() => { abort(context); return adapters.listLibraryModels(); }).then((value) => Array.isArray(value) ? value : value?.models ?? []),
    serves: () => serves ??= Promise.resolve().then(() => adapters.listServes()).catch(() => []),
    pools: () => pools ??= Promise.resolve().then(() => { abort(context); return adapters.listPools(); }),
  };
}

export function libraryCatalogModels(rows) {
  const models = [];
  for (const row of rows) {
    if (!row?.repo_id || row.is_diffusion || row.has_incomplete) continue;
    for (const file of row.gguf_files ?? []) {
      if (!file?.rel_path || file.role === 'projector' || /mmproj/i.test(file.name ?? '') || !/\.gguf$/i.test(file.rel_path) || (file.parts > 1 && file.part > 1)) continue;
      models.push({ id: `gguf:${row.repo_id}:${file.rel_path}`, name: `${row.repo_id} · ${file.quant ?? file.name ?? file.rel_path}`, catalogVision: file.has_projector ?? (row.gguf_files ?? []).some((candidate) => candidate.role === 'projector' || /mmproj/i.test(candidate.name ?? '')), ...('reasoning' in row ? { reasoning: row.reasoning } : {}) });
    }
    if (row.mlx_root) models.push({ id: `mlx:${row.repo_id}`, name: row.repo_id, ...('reasoning' in row ? { reasoning: row.reasoning } : {}) });
  }
  return [...new Map(models.map((row) => [row.id, row])).values()];
}

function checkRequestCapabilities(model, caps, request = {}, provider = {}) {
  const row = caps.models?.[model.id] ?? {};
  if (request.tools?.length && row.tools === false) unavailable('Tool calling is unsupported by the selected model');
  if (request.stream !== false && row.streaming === false) unavailable('Streaming is unsupported by the selected model');
  const images = request.messages?.some((message) => Array.isArray(message.content) && message.content.some((part) => part.type === 'image_url'));
  if (images && !canSendModelImages(model, caps, provider)) unavailable('Image input is unsupported by the selected model');
}

const NOT_CHAT_TYPES = ['embedding', 'embeddings', 'image', 'imagegen'];
const catalogRows = value => Array.isArray(value) ? value : value?.data ?? [];

/** A local server can name a model by its file path. */
function shortModelName(id) { return text(String(id).split(/[\\/]/).at(-1).replace(/\.gguf$/i, ''), 'The selected model'); }

/** Why a provider's model list could not be read. Its own error text may hold secrets, so it is left out. */
function catalogUnavailable(provider, { status, unreachable } = {}) {
  const label = text(provider.label, provider.id);
  if (status === 401 || status === 403) {
    unavailable(`${label} didn’t accept your API key. Check it in Models → Providers, then try again.`, { status, providerId: provider.id });
  }
  if (unreachable && provider.apiKind !== 'agent-cli-v1') {
    unavailable(`Couldn’t reach ${label}. Make sure it is running, then try again.`, { kind: 'unavailable', providerId: provider.id });
  }
  unavailable(Number.isInteger(status) ? `${label} returned HTTP ${status} when Minnow asked which models it has.`
    : 'The selected provider is unavailable or not authenticated', { providerId: provider.id });
}

/** The provider answered, but without this model: usually another one was loaded behind the same address. */
function modelNotOffered(provider, modelId, rows) {
  const label = text(provider.label, provider.id), wanted = shortModelName(modelId);
  const offered = rows.filter(row => row?.id && row.enabled !== false && !NOT_CHAT_TYPES.includes(row.type));
  const only = offered.length === 1 ? offered[0].id : undefined;
  const now = only ? ` It now offers ${shortModelName(only)}. Choose that in the model menu, then try again.`
    : offered.length ? ' Choose another model in the model menu, then try again.'
      : ' It has no chat model loaded. Load one, then try again.';
  unavailable(`${label} no longer offers ${wanted}.${now}`, { code: 'model_not_offered', providerId: provider.id, modelId,
    ...(only ? { offeredModelId: only } : {}) });
}

/** Missing catalog metadata is not a negative vision result. Live rejection is recoverable in the runner. */
function canSendModelImages(model, caps, provider = {}) {
  const stored = caps.models?.[model.id];
  const authoritativeType = provider.apiKind === 'lm-studio-v0';
  // Catalog ingestion historically saved vision:false for bare OpenAI model rows.
  // Only a probe (or an explicit non-catalog result) can make that a negative.
  if (typeof stored?.vision === 'boolean' && stored.sources?.vision !== 'catalog') return stored.vision;
  if (model.catalogVision === true || model.type === 'vlm' || model.capabilities?.vision === true || stored?.vision === true) return true;
  if (model.catalogVision === false || model.capabilities?.vision === false) return false;
  if (authoritativeType && (model.type === 'llm' || stored?.vision === false)) return false;
  return true;
}

export async function inspectAgentModel(selection, context = {}) {
  const snapshot = typeof context.catalog === 'function' ? context : createAgentCatalogContext(context);
  abort(snapshot);
  const selected = parsed(validateModelSelection(selection));
  if (selected.providerId === AGENT_LIBRARY_PROVIDER_ID) {
    const model = libraryCatalogModels(await snapshot.library()).find((row) => row.id === selected.modelId);
    if (!model || !await snapshot.adapters.resolveLibraryTarget(selected.modelId)) unavailable('The selected My Models artifact is missing or cannot be served');
    const [caps, serves] = await Promise.all([snapshot.capabilities(AGENT_LIBRARY_PROVIDER_ID), snapshot.serves()]);
    abort(snapshot);
    checkRequestCapabilities(model, caps, snapshot.request);
    const serve = serves.find((row) => row.libraryId === selected.modelId && ['running', 'starting', 'unhealthy'].includes(row.status));
    const availability = { state: serve?.status === 'running' ? 'available' : serve ? 'loading_model' : 'loadable', reason: serve?.status === 'running' ? 'Available' : serve ? 'Loading model' : 'Available to load' };
    return { model, provider: { id: AGENT_LIBRARY_PROVIDER_ID, label: 'My Models' }, capabilities: caps, support: modelOptionSupport(model, caps), availability, vision: canSendModelImages(model, caps) };
  }
  const provider = (await snapshot.providers()).find((row) => row.id === selected.providerId);
  if (!provider || provider.enabled === false) unavailable('The selected provider is missing or disabled');
  const readCatalog = async read => {
    let value;
    try { value = await read(provider.id); }
    catch (error) { abort(snapshot); if (error?.name === 'AbortError') throw error; catalogUnavailable(provider, error); }
    abort(snapshot);
    if (value?.error || value?.unreachable) catalogUnavailable(provider, { unreachable: value.unreachable });
    return value;
  };
  let catalog = await readCatalog(snapshot.catalog);
  let model = catalogRows(catalog).find((row) => row.id === selected.modelId);
  if (!model && typeof snapshot.adapters.refreshModels === 'function') {
    // The shared catalog can predate a model downloaded or enabled moments ago.
    catalog = await readCatalog(snapshot.adapters.refreshModels);
    model = catalogRows(catalog).find((row) => row.id === selected.modelId);
  }
  if (!model) modelNotOffered(provider, selected.modelId, catalogRows(catalog));
  // A type guessed from the name hides a model from pickers; it never blocks a chat that already uses it.
  if (model.enabled === false || (!model.typeInferred && NOT_CHAT_TYPES.includes(model.type))) unavailable('The selected model is not advertised for chat by its provider');
  const caps = await snapshot.capabilities(provider.id);
  abort(snapshot);
  if (caps.models?.[model.id]?.denyReason) unavailable('The selected model is disabled by its current capabilities');
  checkRequestCapabilities(model, caps, snapshot.request, provider);
  const health = await snapshot.adapters.modelAvailability(selected);
  abort(snapshot);
  const availability = health?.available === false
    ? { state: 'unavailable', reason: health.kind === 'quota' ? 'Provider usage limit reached' : 'The selected provider is temporarily unavailable' }
    : { state: 'available', reason: 'Available' };
  return { model, provider, capabilities: caps, support: modelOptionSupport(model, caps, provider), availability, vision: canSendModelImages(model, caps, provider) };
}

export async function inspectAgentPool(selection, context = {}) {
  const snapshot = typeof context.catalog === 'function' ? context : createAgentCatalogContext(context);
  const selected = parsed(validateModelSelection(selection));
  const id = await snapshot.adapters.resolvePoolId(selected.modelId, snapshot.workspacePath);
  const store = await snapshot.pools();
  const pool = (store?.routers ?? []).find((row) => row.id === id);
  if (!pool || pool.enabled === false) unavailable('The selected model pool is missing or disabled');
  const availability = await snapshot.adapters.poolAvailability(pool, snapshot.request ?? {});
  const enabled = pool.entries.filter((entry) => entry.enabled !== false);
  const members = [];
  for (const entry of enabled) {
    abort(snapshot);
    try {
      const inspected = await inspectAgentModel({ providerId: entry.providerId, modelId: entry.modelId }, snapshot);
      assertSupportedModelOptions(selected.options, inspected.support);
      members.push({ entry, ...inspected, available: availability[entry.id]?.available === true && inspected.availability.state !== 'unavailable' });
    } catch (error) {
      if (!(error instanceof ChatContractError)) throw error;
      if (error.code !== 'model_unavailable' && error.code !== 'options_unsupported') throw error;
    }
  }
  if (!members.length) {
    if (selected.options && Object.keys(selected.options).length) unsupported('No enabled pool member supports the requested model options');
    unavailable('The selected model pool has no available chat models');
  }
  const eligible = members.filter((member) => member.available);
  if (!eligible.length) unavailable('Every compatible model pool member is currently unavailable');
  return { pool, revision: store.revision ?? 0, members, eligible, selection: { ...selected, modelId: id } };
}

/** Capture a provider/model pair and validated options; this never starts generation. */
export async function resolveAgentModelSelection(input = {}, context = {}) {
  abort(context);
  if (input.typeConfig?.enabled === false) throw new ChatContractError('capability_unavailable', 'The selected agent type is disabled');
  const explicit = input.target === undefined ? null : parsed(validateModelSelection(input.target));
  const type = configuredPair(input.typeConfig, 'the agent type', !explicit);
  const routing = configuredPair(input.defaultModel, 'subagent routing', !explicit && !type);
  const parent = configuredPair(input.parentSelection, 'the parent chat', !explicit && !type && !routing);
  const selected = explicit ?? type ?? routing ?? parent;
  if (!selected) throw new ChatContractError('model_unavailable', 'No parent or subagent model is configured');
  const source = explicit ? 'explicit' : type ? 'type' : routing ? 'routing' : 'parent';
  const clears = explicit?.options && Object.keys(explicit.options).length === 0;
  const inherited = { ...parent?.options };
  if (!samePair(selected, parent)) delete inherited.fastMode;
  let defaults = clears ? {} : overlayOptions(
    overlayOptions(samePair(selected, routing) ? routing.options : {}, typeOptions(input.typeConfig)),
    inherited,
  );
  if (explicit?.options) defaults = overlayOptions(defaults, explicit.options);
  let selection = parsed(resolveModelSelection({
    providerId: selected.providerId, modelId: selected.modelId,
    ...(clears ? { options: {} } : {}),
  }, { defaults }));
  const snapshot = typeof context.catalog === 'function' ? context : createAgentCatalogContext(context);
  if (selection.providerId === AGENT_POOL_PROVIDER_ID) {
    const inspected = await inspectAgentPool(selection, snapshot);
    return {
      selection: inspected.selection, source, exactModel: false,
      availability: { state: 'available', reason: 'Compatible pool members available' },
      vision: inspected.eligible.every(member => member.vision === true),
      pool: { id: inspected.pool.id, revision: inspected.revision, eligibleEntryIds: inspected.eligible.map((member) => member.entry.id) },
    };
  }
  let inspected = await inspectAgentModel(selection, snapshot);
  // Freeze the effective effort on the admitted command, not the chat profile.
  // A starred favorite is what "Default" means for every provider: without
  // this, an API model's new chat ran at the provider's own default (MIN-1047).
  if (input.resolveCliDefaults) {
    const options = selection.options ?? {};
    if (!options.reasoningEffort && options.thinkingMode !== 'off' && options.thinkingBudgetTokens !== 0) {
      const favorites = await snapshot.adapters.readReasoningDefaults();
      abort(snapshot);
      const key = reasoningFavoriteKey(`${selection.providerId}\u001f${selection.modelId}`);
      const favorite = Object.entries(favorites ?? {}).reverse().find(([id]) => reasoningFavoriteKey(id) === key)?.[1];
      if (favorite && inspected.support.reasoningEffort.includes(favorite)) {
        selection = { ...selection, options: { ...options, reasoningEffort: favorite } };
      }
    }
  }
  if (input.resolveCliDefaults && usesCliReasoningFavorite(selection.providerId)) {
    if (selection.providerId === 'cursor-agent-cli' && selection.options?.reasoningEffort) {
      assertSupportedModelOptions(selection.options, inspected.support);
      const catalog = await snapshot.catalog(selection.providerId);
      const ids = (Array.isArray(catalog) ? catalog : catalog?.data ?? []).filter(row => row.enabled !== false).map(row => row.id);
      const modelId = resolveCursorVariantId(selection.modelId, ids, {
        effort: selection.options.reasoningEffort, fast: cursorVariantParts(selection.modelId)?.fast,
      });
      if (modelId !== selection.modelId) {
        selection = { ...selection, modelId };
        inspected = await inspectAgentModel(selection, snapshot);
      }
    }
  }
  if (inspected.availability.state === 'unavailable') unavailable(inspected.availability.reason);
  assertSupportedModelOptions(selection.options, inspected.support, { unverifiedThinking: input.unverifiedThinking === true });
  return { selection, source, exactModel: source === 'explicit', availability: inspected.availability, sendCapabilities: inspected.support.sendCapabilities, vision: inspected.vision };
}
