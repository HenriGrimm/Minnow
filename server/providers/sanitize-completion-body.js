import { providerSupportsChatTemplateKwargs } from './provider-host.js';
import { SPLASH_LOCAL_ID } from '../../src/models/runtime-ids.mjs';
import { isOpenCodeGoBaseUrl, shouldUseOpenAiResponses } from '../../src/lib/openai-responses-route.mjs';
import { rewriteNemoChonkNanoCompletion } from '../runner/thinking-to-body.js';
import { isDeepSeekV4ModelId } from '../runner/reasoning-effort.js';
import { rewriteQwen4Completion } from '../runner/qwen4-completion.js';
import { projectChatAttribution } from '../chats/attribution.js';

/**
 * @param {string} modelId
 */
function modelUsesMaxCompletionTokens(modelId) {
  const id = modelId.trim().toLowerCase();
  if (!id) return false;
  if (/^o\d/.test(id)) return true;
  return id.includes('gpt-5');
}

/**
 * @param {unknown} thinking
 */
function isThinkingExplicitlyDisabled(thinking) {
  if (!thinking || typeof thinking !== 'object') return false;
  return /** @type {{ type?: string }} */ (thinking).type === 'disabled';
}

/**
 * @param {string} modelId
 */
function isGlm53ModelId(modelId) {
  if (!modelId) return false;
  return /(?:^|[^a-z0-9])glm[-_.]?5[._-]?3(?:[^0-9]|$)/i.test(modelId);
}

/**
 * @param {Record<string, unknown>} next
 * @param {string} modelId
 */
function rewriteGlm53ThinkingBody(next, modelId) {
  if (!isGlm53ModelId(modelId)) return;
  const rawEffort = typeof next.reasoning_effort === 'string' ? next.reasoning_effort : undefined;
  let wire = 'low';
  if (rawEffort === 'high') wire = 'high';
  else if (
    rawEffort === 'max' ||
    rawEffort === 'xhigh' ||
    rawEffort === 'extra_high' ||
    rawEffort === 'extra high'
  ) {
    wire = 'max';
  } else if (rawEffort === 'low') {
    wire = 'low';
  }
  next.thinking = { type: 'enabled' };
  next.reasoning_effort = wire;
  next.reasoning = { effort: wire };
  if (next.enable_thinking === false) next.enable_thinking = true;
  const kwargs = next.chat_template_kwargs;
  if (kwargs && typeof kwargs === 'object') {
    const nextKwargs = { ...kwargs };
    if (nextKwargs.enable_thinking === false) nextKwargs.enable_thinking = true;
    nextKwargs.reasoning_effort = wire;
    next.chat_template_kwargs = nextKwargs;
  }
}

/**
 * @param {string} modelId
 */
function modelRejectsTemperature(modelId) {
  const id = modelId.trim().toLowerCase();
  if (!id) return false;
  if (/^o\d/.test(id)) return true;
  return id.includes('gpt-5');
}

// Wire-safe keys per role, mirroring the `ApiMessage` union in src/types.ts.
// Rows built via `overlayMultimodalHistoryForRunTurn` (and any other path
// that reuses raw chat-history objects) can otherwise carry Minnow-internal
// bookkeeping straight through to the POST body — e.g. `thinking` stored as
// `string[]` (422s against providers with a strict `thinking: str` field) or
// `codeChange` (a diff-preview object attached to tool rows for the UI,
// which breaks request encoding on providers that reject unknown mapping
// shapes). An allowlist closes the whole class of "new internal field leaks
// onto the wire" bugs instead of chasing each field name individually.
const WIRE_MESSAGE_FIELDS_BY_ROLE = {
  system: ['role', 'content'],
  user: ['role', 'content'],
  assistant: [
    'role',
    'content',
    'tool_calls',
    'reasoning',
    'reasoning_content',
    'reasoning_signature',
    'reasoning_blocks',
  ],
  tool: ['role', 'tool_call_id', 'content'],
};

/**
 * A tool call's `function.arguments` string must stay valid, parseable JSON —
 * a turn interrupted mid-stream (stopped, errored, connection dropped) can
 * leave it truncated (e.g. a dangling `{"path":"foo.md"` with no closing
 * brace) in the persisted history, replayed on every later turn. Minnow's own
 * tool executor already falls back to `{}` for exactly this case
 * (parseToolArguments in server/runner/tool-batch.js) without rewriting the
 * stored string, so the mismatch survives indefinitely and 400s on any
 * provider that re-parses `arguments` before templating it (observed:
 * "could not encode request: Can only get item pairs from a mapping" — its
 * Jinja chat template iterates `.items()` over what should be a dict and
 * gets the raw, unparsed string instead once JSON decoding fails upstream).
 * Repair it here, right before the wire, to match what actually ran.
 */
function sanitizedToolCallArguments(raw) {
  if (typeof raw !== 'string') return '{}';
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return raw;
  } catch {
    // fall through
  }
  return '{}';
}

function stripInternalApiMessageFields(body, nativeHandoff = false) {
  if (!Array.isArray(body.messages)) return body;
  return {
    ...body,
    messages: body.messages.map((raw) => {
      if (!raw || typeof raw !== 'object') return raw;
      raw = projectChatAttribution(raw);
      const allowed = WIRE_MESSAGE_FIELDS_BY_ROLE[raw.role];
      if (!allowed) return raw;
      const msg = {};
      for (const key of allowed) {
        if (key in raw) msg[key] = raw[key];
      }
      if (nativeHandoff && raw.role === 'user' && raw.toolImageFollowUp === true) {
        msg.toolImageFollowUp = true;
        if (typeof raw.toolImageCallId === 'string') msg.toolImageCallId = raw.toolImageCallId;
        if (typeof raw.toolImageSourceHash === 'string') msg.toolImageSourceHash = raw.toolImageSourceHash;
      }
      if (Array.isArray(msg.tool_calls)) {
        msg.tool_calls = msg.tool_calls.map((tc) => {
          if (!tc || typeof tc !== 'object' || !tc.function) return tc;
          return {
            ...tc,
            function: {
              ...tc.function,
              arguments: sanitizedToolCallArguments(tc.function.arguments),
            },
          };
        });
      }
      return msg;
    }),
  };
}

/**
 * llama.cpp's chat templates only render replayed thinking from
 * `reasoning_content`; `reasoning` is silently dropped, which loses the model's
 * own thinking between tool rounds and breaks the KV-cache prefix. Only message
 * objects are touched — the top-level `reasoning` effort field is unrelated.
 *
 * Built-in local serves and custom loopback/LAN OpenAI-compatible servers use
 * the same local template runtime, so map their replay the same way.
 * @param {Record<string, unknown>} next
 * @param {{ id?: string, baseUrl?: string, apiKind?: string }} provider
 */
function mapLocalReasoningReplay(next, provider) {
  if (!providerSupportsChatTemplateKwargs(provider)) return;
  if (!Array.isArray(next.messages)) return;
  next.messages = next.messages.map((raw) => {
    if (!raw || typeof raw !== 'object') return raw;
    if (raw.role !== 'assistant' || typeof raw.reasoning !== 'string') return raw;
    const msg = { ...raw };
    if (typeof msg.reasoning_content !== 'string' || !msg.reasoning_content) {
      msg.reasoning_content = msg.reasoning;
    }
    delete msg.reasoning;
    return msg;
  });
}

/**
 * Local template runtimes (built-in llama.cpp / mlx-lm and custom loopback or
 * LAN OpenAI-compatible servers) accept min_p / top_k / repetition_penalty /
 * enable_thinking. Remote hosted APIs reject these unknown fields.
 * @param {{ id?: string, baseUrl?: string, apiKind?: string, supportsExtendedSamplers?: boolean }} provider
 */
function providerKeepsExtendedSamplers(provider) {
  if (provider?.supportsExtendedSamplers === true) return true;
  return providerSupportsChatTemplateKwargs(provider);
}

/**
 * @param {Record<string, unknown>} body
 * @param {{ apiKind?: string, id?: string, supportsExtendedSamplers?: boolean, baseUrl?: string }} provider
 * @param {{ reasoning?: boolean, reasoningAllowedOptions?: string[] } | null | undefined} [modelCapabilities]
 * @returns {Record<string, unknown>}
 */
export function sanitizeCompletionBodyForProvider(body, provider, modelCapabilities) {
  if (provider.apiKind !== 'openai-v1') {
    const next = stripInternalApiMessageFields(body, provider.apiKind === 'agent-cli-v1');
    if (provider.apiKind !== 'lm-studio-v0') return next;
    const lmStudio = { ...next };
    rewriteQwen4Completion(lmStudio, provider, true, modelCapabilities);
    return lmStudio;
  }

  const next = stripInternalApiMessageFields({ ...body });
  const openCodeGo = isOpenCodeGoBaseUrl(provider.baseUrl);
  const templateKwargsReachModel = providerSupportsChatTemplateKwargs(provider);
  const qwen4 = rewriteQwen4Completion(next, provider, templateKwargsReachModel, modelCapabilities);
  if (!providerKeepsExtendedSamplers(provider) && !(qwen4 && templateKwargsReachModel)) {
    delete next.top_k;
    delete next.min_p;
    delete next.repetition_penalty;
  }
  if (!qwen4 && !templateKwargsReachModel && !providerKeepsExtendedSamplers(provider)) {
    delete next.enable_thinking;
  }

  const nano = rewriteNemoChonkNanoCompletion(next, templateKwargsReachModel);
  const reasoningSupported =
    provider.id === SPLASH_LOCAL_ID ||
    nano ||
    (openCodeGo && modelCapabilities == null) ||
    (modelCapabilities == null &&
      isDeepSeekV4ModelId(typeof next.model === 'string' ? next.model : '') &&
      typeof next.reasoning_effort === 'string') ||
    modelCapabilities?.reasoning === true ||
    (modelCapabilities?.reasoningAllowedOptions?.length ?? 0) > 0;
  if (!qwen4 && !reasoningSupported) {
    if (!isThinkingExplicitlyDisabled(next.thinking)) {
      delete next.thinking;
    }
    delete next.reasoning;
    delete next.reasoning_effort;
  }

  if (
    !qwen4 && reasoningSupported &&
    templateKwargsReachModel &&
    isThinkingExplicitlyDisabled(next.thinking)
  ) {
    next.reasoning_effort = 'none';
  }

  const modelId = typeof next.model === 'string' ? next.model : '';
  rewriteGlm53ThinkingBody(next, modelId);
  if (/^https?:\/\/api\.deepseek\.com(?:\/|$)/i.test(provider.baseUrl ?? '')) {
    delete next.reasoning;
  }
  // Go accepts OpenAI reasoning_effort, not native thinking or Responses-style
  // reasoning objects. Apply after model patches, which can add them back.
  if (openCodeGo && !shouldUseOpenAiResponses(provider.baseUrl, modelId)) {
    if (/(?:^|\/)hy3$/i.test(modelId) && isThinkingExplicitlyDisabled(next.thinking)) {
      next.reasoning_effort = 'none';
    }
    delete next.thinking;
    delete next.reasoning;
  }
  if (typeof next.max_tokens === 'number' && modelUsesMaxCompletionTokens(modelId)) {
    next.max_completion_tokens = next.max_tokens;
    delete next.max_tokens;
  }

  if (/kimi/i.test(modelId) && typeof next.temperature === 'number' && next.temperature !== 1) {
    next.temperature = 1;
  }

  if (/kimi|moonshot/i.test(modelId) && Array.isArray(next.messages)) {
    next.messages = next.messages.map((raw) => {
      if (!raw || typeof raw !== 'object') return raw;
      const msg = { ...raw };
      delete msg.reasoning;
      delete msg.reasoning_content;
      delete msg.reasoning_signature;
      return msg;
    });
  } else {
    mapLocalReasoningReplay(next, provider);
  }

  if (modelRejectsTemperature(modelId)) {
    delete next.temperature;
    delete next.top_p;
  }

  // Local templates that ignore enable_thinking (Mistral / NemoChonk always
  // open a [THINK] block) still end thinking when a zero reasoning budget is
  // supplied. Keep an explicit budget for local/LAN template runtimes and drop
  // it for hosted APIs, which reject unknown fields.
  if (templateKwargsReachModel) {
    if (isThinkingExplicitlyDisabled(next.thinking) || next.enable_thinking === false) {
      next.thinking_budget_tokens = 0;
    }
  } else {
    delete next.thinking_budget_tokens;
  }

  if (!qwen4 && !templateKwargsReachModel) {
    delete next.chat_template_kwargs;
    delete next.preserve_thinking;
  }

  return next;
}
