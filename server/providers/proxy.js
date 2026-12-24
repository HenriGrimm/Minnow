/**
 * Proxy upstream models (and load/unload) with server-side auth injection.
 */

import { getProviderRuntime, LLAMA_CPP_LOCAL_ID, MLX_LM_LOCAL_ID, SPLASH_LOCAL_ID } from './store.js';
import { getDefaultPaths, normalizeModelsResponse, enrichLmStudioModelsWithV1Reasoning } from './paths.js';
import {
  enrichModelsFromModelsDev,
  isOpenCodeProviderBaseUrl,
} from './models-dev-context.js';
import { normalizeOpenCodeZenRelativePath } from './opencode-zen.js';
import {
  mergeOpenCodeIdentityHeaders,
  OPENCODE_SESSION_CATALOG,
} from './opencode-identity.js';
import { buildAuthHeaders } from './auth-headers.js';
import { validateApiKind, validateAuthStyle, validateBaseUrl, validateProviderId, validateProviderPath } from './validate.js';
import { hasDoubledV1Segment } from '../../src/lib/normalize-provider-base-url.mjs';
import { resolveModelApi } from '../generations/resolve-model-api.js';
import { providerSupportsChatTemplateKwargs } from './provider-host.js';
import { llamaServerFetch } from '../generations/upstream-fetch.js';
import { NON_AGENT_FALLBACK_ROLES } from '../generations/store.js';
import { enrichMlxLmModelsWithCachedContext } from '../models/mlx-context-length.js';
import { enrichLlamaCppModelsFromProps } from '../models/llama-cpp-modalities.js';
import { MODEL_LOAD_TIMEOUT_MS } from '../models/timeouts.js';
import { serveMatchesModelId } from '../models/admit-serve.js';
import { detectAgentCli } from '../models/agent-cli-detect.js';
import { listAgentCliModelsWithConfig } from '../models/agent-cli-catalog.js';
import {
  findLiveLlamaCppServeForModel,
  findLiveSplashServeForModel,
  getLastTtlEviction,
  listServes,
  startServe,
  touchServeLastUsedAt,
} from '../models/serve.js';
import { noteSplashRequest } from '../models/serve-activity.js';
import { observeSplashStream } from '../models/splash/activity.js';

const MODELS_TIMEOUT_MS = 15_000;

/** Shown on a 404 whose URL repeats /v1: the base URL ends in /v1 and the path adds it again. */
export const DOUBLED_V1_HINT = 'The base URL probably ends in /v1. Remove it: Minnow adds /v1 itself.';

const REJECTED_CREDENTIALS = 'The server rejected the credentials. Check the API key and auth header.';

/** Probe an HTTP draft using the same catalog path and auth as a saved provider. */
export async function testProviderConnection(draft) {
  const apiKind = validateApiKind(draft?.apiKind);
  if (apiKind === 'agent-cli-v1') throw new Error('Choose an HTTP provider protocol.');
  const authStyle = validateAuthStyle(draft.authStyle);
  const modelsPath = validateProviderPath(draft.modelsPath, getDefaultPaths(apiKind).modelsPath);
  const chatPath = typeof draft.chatCompletionsPath === 'string' && draft.chatCompletionsPath.trim()
    ? draft.chatCompletionsPath.trim()
    : getDefaultPaths(apiKind).chatCompletionsPath;
  // Same rule as saving: a trailing /v1 the paths add again is dropped.
  const baseUrl = validateBaseUrl(draft.baseUrl, [modelsPath, chatPath]);
  const headers = buildAuthHeaders({ apiKind, baseUrl, authStyle }, { apiKey: draft.apiKey });
  const url = `${baseUrl}${normalizeOpenCodeZenRelativePath(baseUrl, modelsPath)}`;
  let response;
  try {
    response = await fetch(url, {
      headers: mergeOpenCodeIdentityHeaders({ Accept: 'application/json', ...headers }, { baseUrl, sessionId: OPENCODE_SESSION_CATALOG }),
      signal: AbortSignal.timeout(MODELS_TIMEOUT_MS),
    });
  } catch (error) {
    if (error?.name === 'TimeoutError') throw new Error('Connection timed out. Check the server address and try again.');
    throw new Error('Could not reach the server. Check that it is running and verify the base URL.');
  }
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status === 401 || response.status === 403) throw new Error(REJECTED_CREDENTIALS);
    if (response.status === 404) {
      throw new Error(hasDoubledV1Segment(url)
        ? `The model catalog was not found at ${url}. ${DOUBLED_V1_HINT}`
        : 'The model catalog was not found. Check the API style and models path.');
    }
    throw new Error(`The server returned HTTP ${response.status}. Check its status and try again.`);
  }
  const catalog = await response.json().catch(() => null);
  if (draft.apiKey) await assertOpenRouterKey(baseUrl, headers);
  if (!Array.isArray(catalog?.data)) throw new Error('The server returned an invalid model catalog. Check the API style and models path.');
  return { modelCount: normalizeModelsResponse(apiKind, catalog).data.length };
}

/**
 * OpenRouter serves its model list to anyone, so the catalog answers even with a
 * wrong key. Ask about the key itself; only a refusal counts against it.
 * @param {string} baseUrl
 * @param {Record<string, string>} headers
 */
async function assertOpenRouterKey(baseUrl, headers) {
  if (new URL(baseUrl).hostname !== 'openrouter.ai') return;
  const response = await fetch('https://openrouter.ai/api/v1/key', {
    headers: { Accept: 'application/json', ...headers },
    signal: AbortSignal.timeout(MODELS_TIMEOUT_MS),
  }).catch(() => null);
  await response?.body?.cancel();
  if (response?.status === 401 || response?.status === 403) throw new Error(REJECTED_CREDENTIALS);
}

const UNREACHABLE_NET_CODES = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ECONNRESET',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);

/**
 * True when the models catalog host is down (LM Studio not running, etc.).
 * HTTP 4xx/5xx from a live upstream are not unreachable.
 * @param {unknown} err
 */
export function isUpstreamCatalogUnreachable(err) {
  if (!err) return false;
  const name = err instanceof Error ? err.name : '';
  if (name === 'AbortError' || name === 'TimeoutError') return true;
  const message = err instanceof Error ? err.message : String(err);
  if (/aborted|timeout/i.test(message) && !message.startsWith('Upstream models HTTP')) {
    return true;
  }
  if (message === 'fetch failed' || /fetch failed/i.test(message)) return true;
  /** @type {unknown} */
  let cursor = err;
  for (let i = 0; i < 4 && cursor && typeof cursor === 'object'; i++) {
    const code = 'code' in cursor ? String(/** @type {{ code?: unknown }} */ (cursor).code ?? '') : '';
    if (UNREACHABLE_NET_CODES.has(code)) return true;
    cursor = 'cause' in cursor ? /** @type {{ cause?: unknown }} */ (cursor).cause : undefined;
  }
  return false;
}

/**
 * @param {string} id
 * A local runtime that is simply not up returns an empty catalog (not HTTP 500).
 */
export async function proxyModels(id, options = {}) {
  validateProviderId(id);
  const { profile, secrets, headers, paths } = await getProviderRuntime(id);
  if (id === SPLASH_LOCAL_ID) {
    // Each loaded model is a server of its own, so the list comes from what is running.
    return { data: (await listServes()).filter((serve) => serve.runtime === 'splash' && serve.status === 'running').map(splashCatalogRow) };
  }
  if (profile.apiKind === 'agent-cli-v1') {
    const status = await detectAgentCli(profile.agentCli.kind, {
      binPath: profile.agentCli.binPath,
      cliToken: secrets?.cliToken,
      fresh: options.refresh === true,
    });
    if (!status.installed) {
      return { data: [], unreachable: true, error: `${profile.label} is not installed` };
    }
    if (status.authStatus === 'signed-out') {
      return { data: [], unreachable: true, error: `${profile.label} is signed out` };
    }
    return {
      data: await listAgentCliModelsWithConfig(id, {
        binPath: profile.agentCli?.binPath || status.resolvedBinPath,
        cliToken: secrets?.cliToken,
        cliVersion: status.version,
        refresh: options.refresh === true,
        contextWindowTokens: profile.agentCli.contextWindowTokens,
      }),
    };
  }
  const baseUrl = typeof profile.baseUrl === 'string' ? profile.baseUrl.trim() : '';
  if (!baseUrl || !paths.modelsPath) {
    // Other registry rows without an HTTP upstream (empty baseUrl).
    return { data: [] };
  }
  const modelsPath = normalizeOpenCodeZenRelativePath(baseUrl, paths.modelsPath);
  const url = `${baseUrl}${modelsPath}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MODELS_TIMEOUT_MS);

  try {
    const request = id === LLAMA_CPP_LOCAL_ID ? llamaServerFetch : fetch;
    const res = await request(url, {
      method: 'GET',
      headers: mergeOpenCodeIdentityHeaders(
        {
          Accept: 'application/json',
          ...headers,
        },
        { baseUrl: profile.baseUrl, sessionId: OPENCODE_SESSION_CATALOG },
      ),
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text();
      const hint = res.status === 404 && hasDoubledV1Segment(url) ? ` ${DOUBLED_V1_HINT}` : '';
      throw Object.assign(new Error(`Upstream models HTTP ${res.status}: ${text.slice(0, 200)}${hint}`), { status: res.status });
    }
    const json = await res.json();
    let normalized = normalizeModelsResponse(profile.apiKind, json);
    if (profile.apiKind === 'lm-studio-v0') {
      normalized = await enrichLmStudioModelsWithV1Reasoning(
        profile.baseUrl,
        headers,
        normalized,
      );
    }
    if (profile.baseUrl.startsWith('https://') &&
      (isOpenCodeProviderBaseUrl(profile.baseUrl) ||
        normalized.data.some((row) =>
          !(Number.isFinite(row.max_context_length) && row.max_context_length > 0) ||
          !Array.isArray(row.reasoning?.allowed_options) || row.reasoning.allowed_options.length === 0))) {
      normalized = await enrichModelsFromModelsDev(profile.baseUrl, normalized);
    }
    if (id === MLX_LM_LOCAL_ID) {
      normalized = await enrichMlxLmModelsWithCachedContext(normalized);
    }
    // The built-in llama.cpp runtime is local by construction. A custom
    // OpenAI-compatible provider on loopback / LAN is usually a llama.cpp
    // server too: probe its `/props` so the Reason control, vision, and running
    // context window are discovered instead of relying on a bare `/v1/models`.
    const probesLlamaProps =
      id === LLAMA_CPP_LOCAL_ID ||
      (profile.apiKind === 'openai-v1' &&
        providerSupportsChatTemplateKwargs({
          id,
          baseUrl: profile.baseUrl,
          apiKind: profile.apiKind,
        }));
    if (probesLlamaProps) {
      normalized = await enrichLlamaCppModelsFromProps(
        profile.baseUrl,
        headers,
        normalized,
        id === LLAMA_CPP_LOCAL_ID ? { fetchImpl: llamaServerFetch } : {},
      );
    }
    normalized = {
      data: normalized.data.map((row) => ({
        ...row,
        api: resolveModelApi({ profile }, row.id, row),
      })),
    };
    return normalized;
  } catch (err) {
    if (isUpstreamCatalogUnreachable(err)) {
      const message = err instanceof Error ? err.message : String(err);
      return { data: [], unreachable: true, error: message };
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @param {string} id
 * @param {object} body
 */
export async function proxyModelLoad(id, body) {
  validateProviderId(id);
  const runtime = await getProviderRuntime(id);
  if (!runtime.capabilities.supportsModelLoadUnload) {
    throw new Error('Provider does not support model load/unload');
  }
  const loadPath = runtime.paths.modelsLoadPath;
  if (!loadPath) {
    throw new Error('Provider does not support model load/unload');
  }

  const url = `${runtime.profile.baseUrl}${loadPath}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MODEL_LOAD_TIMEOUT_MS);

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...runtime.headers,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Upstream load HTTP ${res.status}: ${text.slice(0, 200)}`);
    }
    return res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @param {string} id
 * @param {object} body
 */
export async function proxyModelUnload(id, body) {
  validateProviderId(id);
  const runtime = await getProviderRuntime(id);
  if (!runtime.capabilities.supportsModelLoadUnload) {
    throw new Error('Provider does not support model load/unload');
  }
  const unloadPath = runtime.paths.modelsUnloadPath;
  if (!unloadPath) {
    throw new Error('Provider does not support model load/unload');
  }

  const url = `${runtime.profile.baseUrl}${unloadPath}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), MODEL_LOAD_TIMEOUT_MS);

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        ...runtime.headers,
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Upstream unload HTTP ${res.status}: ${text.slice(0, 200)}`);
    }
    return res.json();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Background llama.cpp callers (benchmark, expander, titles, editor-completion,
 * context-summarize). Interactive chat is everything else that looks like a user turn.
 *
 * llama-server's own queue is FIFO with no priority — `--parallel` alone will not
 * unstarve the composer, so Minnow serializes these behind a semaphore of 1.
 */
const BACKGROUND_FALLBACK_ROLES = new Set([
  ...NON_AGENT_FALLBACK_ROLES,
  'context-summarize',
]);

/**
 * @param {{ persist?: boolean, chatId?: string | null, fallbackRole?: string | null }} input
 * @returns {'interactive' | 'background'}
 */
export function classifyLocalCompletionPriority(input) {
  if (input?.persist === true) return 'interactive';
  if (typeof input?.chatId === 'string' && input.chatId.trim()) return 'interactive';
  const role = typeof input?.fallbackRole === 'string' ? input.fallbackRole.trim() : '';
  if (!role) return 'background';
  if (BACKGROUND_FALLBACK_ROLES.has(role)) return 'background';
  return 'interactive';
}

/** llama.cpp FIFO has no priority — one background job at a time so chat can cut in. */
let backgroundActive = 0;
/** @type {Array<{ grant: () => void, fail: (err: Error) => void }>} */
const backgroundWaiters = [];

function releaseBackgroundSlot() {
  const next = backgroundWaiters.shift();
  if (next) {
    next.grant();
    return;
  }
  backgroundActive = Math.max(0, backgroundActive - 1);
}

/**
 * @param {AbortSignal} [signal]
 * @returns {Promise<() => void>}
 */
function acquireBackgroundSlot(signal) {
  const onceRelease = () => {
    if (onceRelease.done) return;
    onceRelease.done = true;
    releaseBackgroundSlot();
  };
  onceRelease.done = false;

  if (backgroundActive < 1) {
    backgroundActive = 1;
    return Promise.resolve(onceRelease);
  }

  return new Promise((resolve, reject) => {
    const waiter = {
      grant() {
        resolve(onceRelease);
      },
      fail(err) {
        reject(err);
      },
    };
    const onAbort = () => {
      const idx = backgroundWaiters.indexOf(waiter);
      if (idx >= 0) backgroundWaiters.splice(idx, 1);
      const reason = signal?.reason;
      reject(reason instanceof Error ? reason : new Error('Background completion cancelled'));
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    backgroundWaiters.push(waiter);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export function resetLocalCompletionAdmissionForTests() {
  backgroundActive = 0;
  const waiters = backgroundWaiters.splice(0, backgroundWaiters.length);
  for (const waiter of waiters) {
    waiter.fail(new Error('reset'));
  }
}

/**
 * JIT-reload the one most recently TTL-evicted llama.cpp model. User-stopped
 * models never land in that snapshot. Wait is bounded by MODEL_LOAD_TIMEOUT_MS
 * inside startServe's health probe.
 *
 * @param {string} modelId
 */
async function jitReloadTtlEvicted(modelId) {
  const snap = getLastTtlEviction();
  if (!snap || !serveMatchesModelId(snap, modelId)) return null;
  return startServe({
    modelPath: snap.modelPath,
    runtime: 'llama-cpp',
    modelLabel: snap.modelLabel,
    llama: snap.llamaSettings ?? undefined,
    libraryId: snap.libraryId || undefined,
    hardware: snap.hardware ?? undefined,
    weightsGb: snap.weightsBytes > 0 ? snap.weightsBytes / 1024 ** 3 : undefined,
  });
}

/**
 * A running Splash model as a catalog row, with the efforts and context it reported.
 * @param {any} serve
 */
export function splashCatalogRow(serve) {
  const settings = serve.splashSettings ?? {};
  const efforts = (settings.reasoning?.efforts ?? []).map((effort) => (effort === 'none' ? 'off' : effort));
  return {
    id: serve.modelLabel, type: 'llm', state: 'loaded', api: 'openai-v1', owned_by: 'splash',
    catalogVision: settings.vision === true,
    ...(settings.context ? { loaded_context_length: settings.context, max_context_length: settings.context } : {}),
    ...(efforts.length ? { reasoning: { allowed_options: efforts, ...(settings.reasoning.default ? { default: settings.reasoning.default } : {}) } } : {}),
  };
}

/**
 * Route a local completion to the live serve that actually hosts `modelId`.
 * Two server processes cannot share `profile.baseUrl`; Minnow
 * picks the port. Do **not** turn on llama-server router mode.
 *
 * Interactive callers skip the background semaphore. Background callers wait
 * for a slot of 1; the caller **must** invoke `release` in a `finally`.
 *
 * @param {{
 *   providerId: string,
 *   modelId: string,
 *   priority: 'interactive' | 'background',
 *   signal?: AbortSignal,
 * }} opts
 * @returns {Promise<{ baseUrl: string, release: () => void, prefixCache?: 'shared' | 'chat' | 'off', observe?: (chunk: Buffer) => void }>}
 *   Splash also returns how prompts may share its cache, and a watcher for the timings a stream ends with.
 */
export async function admitLocalCompletion(opts) {
  const providerId = opts.providerId;
  const modelId = opts.modelId;
  const noopRelease = () => {};

  if (providerId === MLX_LM_LOCAL_ID) {
    const runtime = await getProviderRuntime(providerId);
    return { baseUrl: runtime.profile.baseUrl, release: noopRelease };
  }

  if (providerId !== LLAMA_CPP_LOCAL_ID && providerId !== SPLASH_LOCAL_ID) {
    const runtime = await getProviderRuntime(providerId);
    return { baseUrl: runtime.profile.baseUrl, release: noopRelease };
  }

  if (providerId === SPLASH_LOCAL_ID) {
    const splash = await findLiveSplashServeForModel(modelId);
    if (!splash) throw new Error(`${modelId || 'This model'} is not loaded. Load it in Models, or send the message again from My Models.`);
    // Splash queues by priority itself, so background work does not need Minnow's semaphore.
    if (splash.status === 'starting') throw new Error(`${splash.modelLabel} is still loading. Try again in a moment.`);
    await touchServeLastUsedAt(splash.id);
    return {
      baseUrl: splash.baseUrl, release: noopRelease,
      prefixCache: splash.splashSettings?.prefix_cache ?? 'chat',
      observe: observeSplashStream(timings => noteSplashRequest(splash.id, timings)),
    };
  }

  let release = noopRelease;
  if (opts.priority === 'background') {
    release = await acquireBackgroundSlot(opts.signal);
  }

  try {
    let row = await findLiveLlamaCppServeForModel(modelId);
    if (!row) {
      row = await jitReloadTtlEvicted(modelId);
    }
    if (!row || !row.baseUrl) {
      throw new Error(
        modelId
          ? `No loaded llama.cpp serve matches model ${modelId}`
          : 'No loaded llama.cpp serve matches the completion model',
      );
    }
    if (row.id) await touchServeLastUsedAt(row.id);
    return { baseUrl: row.baseUrl, release };
  } catch (err) {
    release();
    throw err;
  }
}
