import { validateProviderId } from '../providers/validate.js';
import { readConfigJson } from '../config/store.js';
import { listProviders } from '../providers/store.js';
import { resolveFallbackChain } from '../generations/fallback.js';
import { pumpUpstreamAsync } from '../generations/upstream.js';
import { runRouterGeneration } from '../model-routers/generation.js';
import { validateModelOptions } from '../chats/contracts.js';
import { assertNativeExecutionContext, bindNativeExecutionContext, bindMinnowOnlyExecution } from '../generations/native-execution-context.js';
import {
  addLocalSubscriber,
  cancel as cancelGeneration,
  createGenerationState,
  markError,
  NON_AGENT_FALLBACK_ROLES,
  removeLocalSubscriber,
} from '../generations/store.js';

export const RUNNER_FALLBACK_ROLE = 'sub-agent';

/**
 * @param {unknown} raw
 * @returns {string}
 */
function resolveRunnerFallbackRole(raw) {
  const role = typeof raw === 'string' && raw.trim() ? raw.trim() : RUNNER_FALLBACK_ROLE;
  if (NON_AGENT_FALLBACK_ROLES.has(role)) {
    return RUNNER_FALLBACK_ROLE;
  }
  return role;
}

/**
 * @returns {Error}
 */
function abortError() {
  if (typeof DOMException === 'function') {
    return new DOMException('Aborted', 'AbortError');
  }
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
}

/**
 * @param {unknown} terminal
 * @param {boolean} sawBytes
 */
function throwIfTerminalFailed(terminal, sawBytes) {
  const status = terminal && typeof terminal === 'object' ? terminal.status : null;
  if (status === 'error') {
    const message =
      typeof terminal.errorMessage === 'string' && terminal.errorMessage.trim()
        ? terminal.errorMessage
        : 'Generation failed';
    const error = new Error(message);
    // Preserve the refusal contract through the runner; board recovery must not
    // guess account limits or reset times from flattened diagnostic prose.
    for (const key of ['failure', 'quotaExceeded', 'statusCode', 'code', 'retryAt']) {
      if (terminal[key] !== undefined) error[key] = terminal[key];
    }
    throw error;
  }
  if (status === 'cancelled') {
    throw abortError();
  }
  if (status === 'complete' && !sawBytes) {
    throw new Error('The provider returned an empty response.');
  }
}

/**
 * @param {import('../generations/store.js').GenerationState} state
 * @returns {AsyncIterable<string>}
 */
function iterateLocalSse(state) {
  /** @type {Buffer[]} */
  const queue = [];
  /** @type {{ resolve: () => void } | null} */
  let waiting = null;
  let finished = false;
  /** @type {object | null} */
  let terminal = null;

  const wake = () => {
    const waiter = waiting;
    waiting = null;
    waiter?.resolve();
  };

  const subscriber = {
    onChunk(buf) {
      queue.push(buf);
      wake();
    },
    onEnd(payload) {
      terminal = payload;
      finished = true;
      wake();
    },
  };

  addLocalSubscriber(state, subscriber);

  return {
    async *[Symbol.asyncIterator]() {
      let sawBytes = false;
      try {
        while (true) {
          while (queue.length > 0) {
            const buf = queue.shift();
            sawBytes = true;
            yield buf.toString('utf8');
          }
          if (finished) {
            throwIfTerminalFailed(terminal, sawBytes);
            return;
          }
          await new Promise((resolve) => {
            waiting = { resolve };
          });
        }
      } finally {
        removeLocalSubscriber(state, subscriber);
      }
    },
  };
}

/**
 * @param {string} providerId
 * @param {unknown} body
 * @param {import('./generation-binding').CompletionStreamOptions} [options]
 * @returns {Promise<{ state: import('../generations/store.js').GenerationState, stream: AsyncIterable<string> }>}
 */
async function startInProcessCompletion(providerId, body, options = {}) {
  // Cancellation closes SSE immediately, but a CLI can still own the chat
  // lock until interrupt/close finishes. Don't overlap the replacement.
  if (options.chatId && draining.has(options.chatId)) await draining.get(options.chatId);
  const id = validateProviderId(providerId);
  const fallbackRole = resolveRunnerFallbackRole(options.fallbackRole);

  const config = (await readConfigJson('config.json')) ?? {};
  const { providers } = await listProviders();
  const enabledProviderIds = new Set(
    providers.filter((p) => p.enabled !== false).map((p) => p.id),
  );
  const bodyObj = body && typeof body === 'object' ? /** @type {{ model?: string }} */ (body) : {};
  const primaryModelId = typeof bodyObj.model === 'string' ? bodyObj.model : '';

  // An opaque server option, never a field recovered from the request body.
  if (options.nativeExecution !== undefined) assertNativeExecutionContext(options.nativeExecution, {
    chatId: options.chatId, providerId: id, modelId: primaryModelId, body: bodyObj, fallbackRole,
  });
  if (options.nativeExecution?.projectMessages && Array.isArray(bodyObj.messages)) {
    body = { ...bodyObj, messages: options.nativeExecution.projectMessages(bodyObj.messages) };
  }

  const fallbackCandidates = resolveFallbackChain({
    role: fallbackRole,
    primaryProviderId: id,
    primaryModelId,
    config,
    enabledProviderIds,
  });
  const candidates = (options.exactModel === true || options.nativeExecution !== undefined) && id !== 'minnow-router'
    ? [{ providerId: id, modelId: primaryModelId }]
    : fallbackCandidates;
  let agentModelOptions;
  if (options.agentModelOptions !== undefined) {
    const parsed = validateModelOptions(options.agentModelOptions);
    if (!parsed.ok) throw new Error(`Invalid captured model options: ${parsed.error.message}`);
    agentModelOptions = parsed.value;
  }

  const state = createGenerationState({
    providerId: id,
    body,
    persist: false,
    candidates,
    fallbackRole,
    chatId: typeof options.chatId === 'string' ? options.chatId : null,
    modelCapabilities: options.modelCapabilities,
  });

  const signal = options.signal;
  state.routerPreferAvailable = options.routerPreferAvailable === true;
  if (options.nativeExecution !== undefined) bindNativeExecutionContext(state, options.nativeExecution);
  else if (options.minnowOnly === true) bindMinnowOnlyExecution(state);
  if (agentModelOptions !== undefined) state.agentModelOptions = agentModelOptions;
  if (options.exactModel === true && id !== 'minnow-router') state.failoverDisabled = true;
  let pump;
  const onAbort = () => {
    cancelGeneration(state);
    if (pump && options.chatId) draining.set(options.chatId, pump);
  };
  if (signal) {
    if (signal.aborted) {
      cancelGeneration(state);
    } else {
      signal.addEventListener('abort', onAbort, { once: true });
    }
  }

  const stream = iterateLocalSse(state);
  pump = (id === 'minnow-router' ? runRouterGeneration(state) : pumpUpstreamAsync({ state }))
    .catch(error => {
      if (state.status !== 'cancelled') markError(state, error.message, { quotaExceeded: error.quotaExceeded });
    })
    .finally(() => {
      signal?.removeEventListener('abort', onAbort);
      if (draining.get(options.chatId) === pump) draining.delete(options.chatId);
    });
  return { state, stream };
}

const draining = new Map();

/**
 * @param {string} providerId
 * @param {unknown} body
 * @param {import('./generation-binding').CompletionStreamOptions} [options]
 * @returns {Promise<AsyncIterable<string> & { generationId: string }>}
 */
export async function createCompletionStream(providerId, body, options = {}) {
  const started = await startInProcessCompletion(providerId, body, options);
  return Object.assign(started.stream, { generationId: started.state.id });
}

/**
 * @type {import('./adapters').PostChatCompletions}
 */
export async function postChatCompletionsInProcess(provider, body, signal, options = {}) {
  const providerId = provider?.id;
  if (typeof providerId !== 'string' || !providerId.trim()) {
    throw new Error('postChatCompletionsInProcess: provider.id is required');
  }

  const started = await startInProcessCompletion(providerId, body, {
    signal,
    fallbackRole: options?.fallbackRole,
    chatId: options?.chatId,
    routerPreferAvailable: options?.routerPreferAvailable,
    modelCapabilities: options?.modelCapabilities,
    agentModelOptions: options?.agentModelOptions,
    exactModel: options?.exactModel,
    minnowOnly: options?.minnowOnly,
    nativeExecution: options?.nativeExecution,
  });

  const encoder = new TextEncoder();
  const readable = new ReadableStream({
    async start(controller) {
      try {
        for await (const payload of started.stream) {
          controller.enqueue(encoder.encode(payload));
        }
        controller.close();
      } catch (err) {
        controller.error(err);
      }
    },
    cancel() {
      cancelGeneration(started.state);
    },
  });

  return new Response(readable, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}
