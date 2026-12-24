/**
 * Provider and model tools for agents (#1585).
 *
 * API keys never pass through here: a tool argument is stored in the chat and sent to
 * whichever provider runs it. A provider is added without a key and the person types it in.
 */
import { PROVIDER_PRESETS, SETTINGS_LOCAL_PRESETS } from '../../src/providers/preset-catalog.mjs';
import { readRememberedModel } from '../config/model-selection.js';
import { updateConfigJson } from '../config/store.js';
import { invalidateProviderCatalog } from '../providers/catalog-cache.js';
import { proxyModels } from '../providers/proxy.js';
import {
  createProvider, deleteProvider, getProvider, listProviders, setAgentCliProviderEnabled, updateProvider,
  updateProviderSecrets, LLAMA_CPP_LOCAL_ID, MINNOW_LIBRARY_PROVIDER_ID, MLX_LM_LOCAL_ID, SPLASH_LOCAL_ID,
} from '../providers/store.js';
import { validateApiKind, validateAuthStyle, validateBaseUrl } from '../providers/validate.js';
import { listCachedModels } from './cached.js';
import { cancelDownload, listDownloads, startDownload } from './download.js';
import { getHubFiles } from './hf-files.js';
import { searchHubModels } from './hf-search.js';
import { getInferencePrefs, setLibraryInferenceSampler } from './inference-prefs.js';
import { getLaunchPrefs, setLibraryLaunchSettings } from './launch-prefs.js';
import { resolveLibraryAttemptBinding, resolveLibraryIdForProviderModel } from './library-binding.js';
import { listServes, stopServe } from './serve.js';

const KEY_STEP = 'The user enters the API key in Models → Providers → Edit. Never ask for it in chat.';
/** Rows Minnow writes itself when it loads a local model. */
const MANAGED_PROVIDER_IDS = new Set([LLAMA_CPP_LOCAL_ID, MLX_LM_LOCAL_ID, SPLASH_LOCAL_ID]);
const LIVE = new Set(['running', 'starting', 'unhealthy']);
const MODEL_KEY_SEPARATOR = '\u001f';
const MAX_ROWS = 60;
/** Longest a model_start call holds the turn; loading continues after it. */
const START_WAIT_MS = 90_000;

const LAUNCH_ARGS = {
  context_tokens: 'ctx_pin', gpu_layers: 'n_gpu_layers_pin', parallel: 'parallel', threads: 'threads',
  unload_after_minutes: 'idle_ttl_ms',
};
const SAMPLER_ARGS = {
  temperature: 'temperature', top_p: 'topP', top_k: 'topK', min_p: 'minP',
  repetition_penalty: 'repetitionPenalty', max_tokens: 'maxTokens',
};

const defaults = { proxyModels, searchHubModels, getHubFiles, startDownload, listServes, stopServe, listCachedModels, startWaitMs: START_WAIT_MS };
let deps = defaults;
export function setModelToolDepsForTests(overrides = null) {
  deps = overrides ? { ...defaults, ...overrides } : defaults;
}

const text = (value) => (typeof value === 'string' ? value.trim() : '');
const gb = (bytes) => (Number(bytes) > 0 ? Number((Number(bytes) / 1024 ** 3).toFixed(1)) : null);
const messageOf = (error) => (error instanceof Error ? error.message : String(error));

// ── Providers ────────────────────────────────────────────────────────────────

const isCloudPreset = (baseUrl) => PROVIDER_PRESETS.some((preset) => preset.baseUrl === baseUrl);

function providerRow(provider, activeProviderId) {
  const cli = provider.apiKind === 'agent-cli-v1';
  return {
    id: provider.id,
    name: provider.label,
    ...(cli ? { kind: 'subscription CLI' } : { base_url: provider.baseUrl, api: provider.apiKind, key_saved: provider.hasApiKey || provider.hasBearer }),
    enabled: provider.enabled,
    ...(MANAGED_PROVIDER_IDS.has(provider.id) ? { managed_by_minnow: true } : {}),
    ...(provider.id === activeProviderId ? { active: true } : {}),
  };
}

async function requireProvider(id) {
  const { providers } = await listProviders();
  const found = providers.find((row) => row.id === text(id));
  if (!found) throw new Error(`No provider "${text(id)}". Use provider_list to see the ids.`);
  return found;
}

/** Ask the provider for its catalog; a refusal is an answer here, not a failed tool call. */
async function checkProvider(provider) {
  let catalog;
  try { catalog = await deps.proxyModels(provider.id, { refresh: true }); }
  catch (error) { catalog = { error: messageOf(error) }; }
  const models = Array.isArray(catalog?.data) ? catalog.data.map((row) => row?.id).filter(Boolean) : [];
  const failed = Boolean(catalog?.error || catalog?.unreachable);
  const keyless = !provider.hasApiKey && !provider.hasBearer;
  const needsKey = keyless && (isCloudPreset(provider.baseUrl) || /\b40[13]\b|api key|unauthori[sz]ed|credential/i.test(catalog?.error ?? ''));
  return {
    reachable: !failed,
    ...(failed ? { problem: catalog.error || 'The server did not answer.' } : {}),
    ...(needsKey ? { needs_key: true, next: KEY_STEP } : {}),
    models,
  };
}

async function providerList(args) {
  if (text(args.id)) {
    const provider = await requireProvider(args.id);
    const { models, ...check } = await checkProvider(provider);
    const query = text(args.query).toLowerCase();
    const matching = query ? models.filter((id) => id.toLowerCase().includes(query)) : models;
    return {
      ...providerRow(provider), ...check, model_count: models.length, models: matching.slice(0, MAX_ROWS),
      ...(matching.length > MAX_ROWS ? { more: matching.length - MAX_ROWS, hint: 'Pass query to narrow the list.' } : {}),
    };
  }
  const { providers, activeProviderId } = await listProviders();
  return { providers: providers.map((row) => providerRow(row, activeProviderId)) };
}

function slug(value) {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48);
}

function rejectKeys(args) {
  if (['api_key', 'apiKey', 'key', 'token', 'secret', 'headers'].some((name) => args[name] != null)) {
    throw new Error(`API keys cannot be passed to this tool. ${KEY_STEP}`);
  }
}

async function providerAdd(args) {
  rejectKeys(args);
  const wanted = text(args.preset);
  const preset = [...PROVIDER_PRESETS, ...SETTINGS_LOCAL_PRESETS].find((row) => row.id === wanted);
  if (wanted && !preset) throw new Error(`Unknown preset "${wanted}". Pass base_url instead.`);
  const baseUrl = text(args.base_url) || preset?.baseUrl;
  if (!baseUrl) throw new Error('Pass a preset or a base_url.');
  const id = text(args.id) || preset?.id || slug(text(args.name)) || slug(new URL(validateBaseUrl(baseUrl)).hostname);
  if (MANAGED_PROVIDER_IDS.has(id) || id === MINNOW_LIBRARY_PROVIDER_ID) throw new Error(`"${id}" is reserved. Choose another id.`);
  const created = await createProvider({
    id,
    label: text(args.name) || preset?.label || id,
    baseUrl,
    apiKind: text(args.api) || preset?.apiKind || 'openai-v1',
    authStyle: text(args.auth) || preset?.authStyle || 'bearer',
    ...(preset?.autoApi ? { autoApi: true } : {}),
  });
  const { models, ...check } = await checkProvider(created);
  return { added: providerRow(created), ...check, model_count: models.length, models: models.slice(0, 20) };
}

async function providerUpdate(args) {
  rejectKeys(args);
  const provider = await requireProvider(args.id);
  const { id } = provider;
  if (MANAGED_PROVIDER_IDS.has(id)) throw new Error('Minnow manages this provider. Use model_start, model_stop and model_configure.');
  const change = {
    ...(text(args.name) ? { label: text(args.name) } : {}),
    ...(text(args.base_url) ? { baseUrl: validateBaseUrl(text(args.base_url)) } : {}),
    ...(text(args.api) ? { apiKind: validateApiKind(text(args.api)) } : {}),
    ...(text(args.auth) ? { authStyle: validateAuthStyle(text(args.auth)) } : {}),
    ...(typeof args.enabled === 'boolean' ? { enabled: args.enabled } : {}),
  };
  if (!Object.keys(change).length) throw new Error('Nothing to change.');
  if (provider.apiKind === 'agent-cli-v1') {
    if (Object.keys(change).join() !== 'enabled') throw new Error('Subscription CLIs can only be turned on or off here. The rest is in Models → Subscriptions.');
    await setAgentCliProviderEnabled(provider.agentCli.kind, change.enabled);
    invalidateProviderCatalog(id);
    return { updated: providerRow(await getProvider(id)) };
  }
  // A saved key belongs to the server it was entered for. Drop it, and any custom
  // headers, before the address changes so neither can be sent somewhere else.
  const moved = change.baseUrl && new URL(change.baseUrl).origin !== new URL(provider.baseUrl).origin;
  if (moved) {
    await updateProviderSecrets(id, { apiKey: '', bearerToken: '', headerOverrides: {} });
    change.customHeaders = {};
  }
  const updated = await updateProvider(id, change);
  invalidateProviderCatalog(id);
  if (!updated.enabled) return { updated: providerRow(updated) };
  const { models, ...check } = await checkProvider(updated);
  return {
    updated: providerRow(updated),
    ...(moved && (provider.hasApiKey || provider.hasBearer) ? { key_removed: true, next: KEY_STEP } : {}),
    ...check, model_count: models.length,
  };
}

async function providerRemove(args) {
  const provider = await requireProvider(args.id);
  if (MANAGED_PROVIDER_IDS.has(provider.id)) throw new Error('Minnow manages this provider, so it cannot be removed.');
  if (provider.apiKind === 'agent-cli-v1') throw new Error('A subscription CLI cannot be removed. Turn it off with provider_update.');
  await deleteProvider(provider.id);
  return { removed: provider.id };
}

// ── Local models ─────────────────────────────────────────────────────────────

/** Every downloaded model as one row per loadable file, keyed by its library id. */
async function libraryModels() {
  const { models = [] } = await deps.listCachedModels();
  return models.flatMap((row) => [
    ...(row.mlx_root ? [{ id: `mlx:${row.repo_id}`, repo: row.repo_id, name: row.repo_id, quant: row.mlx_quant ?? '', size_gb: gb(row.size_bytes) }] : []),
    ...(row.gguf_files ?? []).filter((file) => file.role !== 'projector' && Number(file.size_bytes) > 0).map((file) => ({
      id: `gguf:${row.repo_id}:${file.rel_path}`, repo: row.repo_id, name: file.name.replace(/\.gguf$/i, ''), quant: file.quant ?? '', size_gb: gb(file.size_bytes),
    })),
  ]);
}

async function requireLibraryModel(ref) {
  const wanted = text(ref);
  if (!wanted) throw new Error('Pass a model from model_list.');
  const models = await libraryModels();
  const exact = models.find((row) => row.id === wanted);
  if (exact) return exact;
  const key = wanted.toLowerCase().replace(/\.gguf$/, '');
  const matches = models.filter((row) => row.repo.toLowerCase() === key || row.name.toLowerCase() === key);
  if (matches.length === 1) return matches[0];
  if (matches.length) throw new Error(`Several downloaded models match "${wanted}": ${matches.map((row) => row.id).join(', ')}`);
  throw new Error(`"${wanted}" is not downloaded. Use model_list for downloaded models or model_search to find one.`);
}

/** The live session of a library model, also when it was started by path. */
async function liveServes() {
  const serves = (await deps.listServes()).filter((row) => LIVE.has(row.status));
  return Promise.all(serves.map(async (row) => ({
    ...row,
    libraryId: row.libraryId || await resolveLibraryIdForProviderModel(row.providerId ?? '', row.modelLabel ?? '', { listCachedModels: deps.listCachedModels }).catch(() => null),
  })));
}

function savedSettings(launch, sampler) {
  const out = {};
  for (const [arg, key] of Object.entries(LAUNCH_ARGS)) {
    if (launch?.[key] != null) out[arg] = arg === 'unload_after_minutes' ? launch[key] / 60_000 : launch[key];
  }
  for (const [arg, key] of Object.entries(SAMPLER_ARGS)) if (sampler?.[key] != null) out[arg] = sampler[key];
  return out;
}

function decodeModelKey(value) {
  const [provider, model] = (value ?? '').split(MODEL_KEY_SEPARATOR);
  return model ? { provider, model } : null;
}

async function modelList() {
  const [models, serves, downloads, launch, inference, remembered] = await Promise.all([
    libraryModels(), liveServes(), listDownloads(), getLaunchPrefs(), getInferencePrefs(), readRememberedModel(),
  ]);
  return {
    models: models.map((row) => {
      const serve = serves.find((item) => item.libraryId === row.id);
      const settings = savedSettings(launch.byLibraryId[row.id], inference.byLibraryId[row.id]);
      return { ...row, status: serve?.status ?? 'stopped', ...(Object.keys(settings).length ? { settings } : {}) };
    }),
    running_elsewhere: serves.filter((row) => !models.some((item) => item.id === row.libraryId)).map((row) => row.modelLabel),
    downloads: downloads.filter((job) => !['completed', 'cancelled'].includes(job.status)).slice(0, 20).map(downloadRow),
    new_chats_use: decodeModelKey(remembered.value),
  };
}

function downloadRow(job) {
  return {
    id: job.id, repo: job.repoId, file: job.filename || undefined, status: job.status, size_gb: gb(job.totalBytes),
    percent: job.totalBytes ? Math.min(100, Math.round((job.bytesReceived / job.totalBytes) * 100)) : undefined,
    ...(job.error ? { error: job.error } : {}),
  };
}

async function modelSearch(args) {
  const repo = text(args.repo);
  if (repo) {
    const { files } = await deps.getHubFiles(repo);
    return {
      repo,
      files: files.slice(0, MAX_ROWS).map((file) => ({ file: file.filename, quant: file.quant, size_gb: gb(file.sizeBytes), ...(file.projector ? { images: true } : {}), ...(file.error ? { problem: file.error } : {}) })),
    };
  }
  if (!text(args.query)) throw new Error('Pass a query or a repo.');
  const { results, reason } = await deps.searchHubModels({ query: args.query, format: args.format, limit: 15 });
  return {
    results: results.map((row) => ({
      repo: row.repoId, format: row.format, billions_of_parameters: row.paramsB, size_gb: gb(row.sizeBytes), downloads: row.downloads, tools: row.toolCapable, ...(row.gated ? { gated: true } : {}),
    })),
    ...(reason ? { note: reason } : {}),
  };
}

async function modelDownload(args) {
  if (text(args.cancel)) return { cancelled: downloadRow(await cancelDownload(text(args.cancel))) };
  const repo = text(args.repo);
  if (!repo) throw new Error('Pass a repo from model_search.');
  const job = await deps.startDownload({
    repoId: repo,
    ...(text(args.file) ? { filename: text(args.file) } : {}),
    ...(text(args.quant) ? { quant: text(args.quant) } : {}),
    format: args.format === 'mlx' ? 'mlx' : 'gguf',
  });
  return { download: downloadRow(job), next: 'It runs in the background. Check it with model_list, then use model_start.' };
}

/** Merge the passed arguments over what is saved: null clears a setting, an unusable value is refused. */
function mergeSettings(args, mapping, saved) {
  const next = { ...saved };
  let changed = false;
  for (const [arg, key] of Object.entries(mapping)) {
    if (args[arg] === undefined) continue;
    changed = true;
    if (args[arg] === null) { delete next[key]; continue; }
    if (typeof args[arg] !== 'number' || !Number.isFinite(args[arg]) || args[arg] < 0) throw new Error(`${arg} must be a positive number or null.`);
    next[key] = arg === 'unload_after_minutes' ? Math.round(args[arg] * 60_000) : args[arg];
  }
  return changed ? next : null;
}

async function setNewChatModel(provider, model) {
  await updateConfigJson('default-model.json', (previous) => ({
    value: `${provider}${MODEL_KEY_SEPARATOR}${model}`, revision: (Number(previous?.revision) || 0) + 1,
  }));
}

async function modelConfigure(args) {
  const providerId = text(args.provider);
  const settingArgs = [...Object.keys(LAUNCH_ARGS), ...Object.keys(SAMPLER_ARGS)].filter((name) => args[name] !== undefined);
  if (providerId && providerId !== MINNOW_LIBRARY_PROVIDER_ID) {
    if (settingArgs.length) throw new Error('Load and sampling settings are only for local models. For a provider model, use use_for_new_chats.');
    if (args.use_for_new_chats !== true) throw new Error('Nothing to change.');
    const provider = await requireProvider(providerId);
    if (!provider.enabled) throw new Error(`${provider.label} is turned off. Turn it on with provider_update first.`);
    const { models, reachable, problem } = await checkProvider(provider);
    if (!reachable) throw new Error(`Could not read the models of ${provider.label}: ${problem}`);
    if (!models.includes(text(args.model))) throw new Error(`${provider.label} does not offer "${text(args.model)}". Use provider_list with its id.`);
    await setNewChatModel(provider.id, text(args.model));
    return { new_chats_use: { provider: provider.id, model: text(args.model) } };
  }
  const model = await requireLibraryModel(args.model);
  if (!settingArgs.length && args.use_for_new_chats !== true) throw new Error('Nothing to change.');
  const launch = mergeSettings(args, LAUNCH_ARGS, (await getLaunchPrefs()).byLibraryId[model.id]);
  const sampler = mergeSettings(args, SAMPLER_ARGS, (await getInferencePrefs()).byLibraryId[model.id]);
  if (launch) await setLibraryLaunchSettings(model.id, launch);
  if (sampler) await setLibraryInferenceSampler(model.id, sampler, [model.name]);
  if (args.use_for_new_chats === true) await setNewChatModel(MINNOW_LIBRARY_PROVIDER_ID, model.id);
  const running = launch && (await liveServes()).some((row) => row.libraryId === model.id);
  return {
    model: model.id,
    settings: savedSettings((await getLaunchPrefs()).byLibraryId[model.id], (await getInferencePrefs()).byLibraryId[model.id]),
    ...(args.use_for_new_chats === true ? { new_chats_use: { provider: MINNOW_LIBRARY_PROVIDER_ID, model: model.id } } : {}),
    ...(running ? { note: 'It is running with its old load settings. Stop and start it to apply these.' } : {}),
  };
}

async function modelStart(args, { signal } = {}) {
  const model = await requireLibraryModel(args.model);
  const loading = resolveLibraryAttemptBinding({ providerId: MINNOW_LIBRARY_PROVIDER_ID, id: model.id }, {}, { signal });
  loading.catch(() => {});
  let timer;
  const waited = new Promise((resolve) => { timer = setTimeout(() => resolve(null), deps.startWaitMs); });
  const ready = await Promise.race([loading, waited]).finally(() => clearTimeout(timer));
  const use = { provider: MINNOW_LIBRARY_PROVIDER_ID, model: model.id };
  return ready
    ? { status: 'running', use }
    : { status: 'starting', use, next: 'Still loading. Check model_list.' };
}

async function modelStop(args) {
  const live = await liveServes();
  const wanted = text(args.model);
  let targets = live.filter((row) => row.modelLabel === wanted || row.libraryId === wanted);
  if (!targets.length) {
    const model = await requireLibraryModel(wanted);
    targets = live.filter((row) => row.libraryId === model.id);
    if (!targets.length) return { status: 'stopped', note: `${model.name} was not running.` };
  }
  for (const row of targets) await deps.stopServe(row.id);
  return { status: 'stopped', model: targets[0].libraryId ?? targets[0].modelLabel };
}

export const MODEL_TOOL_HANDLERS = {
  provider_list: providerList,
  provider_add: providerAdd,
  provider_update: providerUpdate,
  provider_remove: providerRemove,
  model_list: modelList,
  model_search: modelSearch,
  model_download: modelDownload,
  model_configure: modelConfigure,
  model_start: modelStart,
  model_stop: modelStop,
};
