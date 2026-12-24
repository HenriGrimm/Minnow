/**
 * The turn loop: one completion, its tool calls, and the rounds that follow.
 *
 * This is the ONLY tool loop in the product. Main chat, orchestrator boards and
 * sub-agents all reach it through `runTurn` (server/runner/run-turn.js), which
 * is its single construction site; `input.type` is the only thing that differs
 * (`'turn'` is main chat, anything else names a sub-agent type). It was
 * extracted from the sub-agent feature and kept that name long after it stopped
 * being sub-agent-specific, which made loop bugs look like sub-agent bugs.
 */
import { streamContextUsage } from "./stream-context.js";
import { anthropicReasoningBlocks, anthropicReasoningReplayFields } from './anthropic-reasoning.js';
import {
  extractAssistantCompletionText,
  extractStreamDelta,
  finalizeToolCalls,
  mergeStreamMeta,
  mergeToolCallDelta
} from "./stream-parse.js";
import {
  createSseEventBuffer,
  feedSseEventBuffer,
  flushSseEventBuffer,
  parseCompletionResponseBody
} from "./sse-parse.js";
import { applyClassifiedStreamEnd, classifyStreamEnd, STREAM_NO_OUTPUT_MESSAGE } from "./stream-end.js";
import { repairUnpairedToolCalls } from "./provider-message-normalize.js";
import { bodyHasImageParts, isImageRejectionError, stripImagePartsFromBody } from './image-rejection.js';
import {
  extractInlineThinkingFromContent,
  HarmonyChannelRouter,
  InlineContentThinkingRouter,
  modelLikelyUsesInlineThinking
} from "./inline-thinking.js";
import {
  extractReasoningDelta,
  extractReasoningMessage,
  modelRequiresReasoningContentReplay,
  outboundReasoningReplayFields
} from "./reasoning.js";
import {
  applyConstrainedToolCallsToBody,
  isResponseFormatRejectionError,
  stripResponseFormatFromBody
} from "./constrained-tool-calls.js";
import { mergeContentJsonToolCalls } from "./constrained-tool-content.js";
import {
  ContentToolCallRouter,
  hasXmlToolCallMarkup,
  stripXmlToolCallBlocks
} from "./xml-tool-calls.js";
import { sanitizeCompletionBodyForProvider } from "../providers/sanitize-completion-body.js";
import { toolImageFollowUpFromAttachments, pruneSupersededToolImages, projectToolImageNoVisionHints } from "./tool-image-follow-up.js";
import { resolveModelApi } from "../generations/resolve-model-api.js";
import {
  DEFAULT_CONTEXT_ENFORCEMENT_POLICY,
  SAFETY_MARGIN,
  estimateApiMessagesTokens,
  normalizeContextEnforcementPolicy,
  resolveContextBudget,
  resolveLocalWindowReserves
} from "./context-budget.js";
import {
  compactMessages,
  formatCompactionStatus,
  normalizeCompactionCheckpoint,
  projectMessages,
  resolveCompactionConfig
} from "./compaction/index.js";
import { charsPerTokenFor, estimateToolsTokens } from "./token-estimate-core.js";
import { readBudgetCharsForContext, unchangedReadStub, withReadBudget } from "./read-context.js";
import { parseToolArguments, TOOL_ARGUMENTS_LENGTH_HINT } from "./tool-batch.js";
import { createRepeatGuard, RepeatedToolCallError } from "./repeat-guard.js";
import {
  contextRetryMessageLimit,
  isContextOverflowText,
  parseContextOverflowNumbers,
  parseMaxTokensOverflow
} from "./context-overflow-error.js";
import {
  contextCalibratedMessageLimit,
  narrowContextLimit,
  noteContextWindowUsage,
  observedContextWindow,
  recordContextEstimateBias,
  recordObservedContextWindow
} from "./estimate-calibration.js";
import { SUB_AGENT_CONTEXT_BUDGET_ERROR } from "./sub-agent-outcome.js";
import { buildSubAgentOutcomeResponseFormat } from "./sub-agent-outcome-response-format.js";
import {
  buildSubAgentFinalizationPrompt,
  legacyOutcomeFromSummary,
  parseStructuredOutcomeJson,
  SUB_AGENT_STRUCTURED_OUTCOME_REPAIR_PROMPT,
  tryParseStructuredOutcomeFromAssistantProse,
  validateStructuredOutcome
} from "./sub-agent-structured-outcome.js";
import { averageStatsSegments, sumUsageSegments } from "./stats-math.js";
import { looksLikeProseStructuredQuestion } from "./prose-question-detect.js";
import { looksLikeIntentToAct } from "./intent-to-act-detect.js";
import {
  EMPTY_POST_TOOL_CONTINUE_INSTRUCTION,
  hasPostToolTail,
  MAX_EMPTY_POST_TOOL_RETRIES,
  MAX_PROSE_QUESTION_RETRIES,
  PROSE_QUESTION_RETRY_INSTRUCTION,
  MAX_INTENT_TO_ACT_RETRIES,
  INTENT_TO_ACT_RETRY_INSTRUCTION,
  SUB_AGENT_TOOL_USE_NUDGE_INSTRUCTION,
  WORK_AGENT_TRUNCATION_CONTINUE_INSTRUCTION,
  buildReportToolNudgeInstruction
} from "./turn-continuation.js";
import { mergeThinkingIntoCompletionBody } from "./merge-thinking-body.js";
import {
  ThinkingBudgetTracker,
  buildBudgetContinuationMessages,
  buildThinkingPrefillAssistantMessage,
  stripCarriedTextEcho,
  stripPrefillEchoFromDelta
} from "./thinking-budget.js";
import {
  isMidStreamTransportError,
  isRetryableTransientError,
  MAX_TRANSIENT_FETCH_ATTEMPTS,
  retryOnceOnTransientFetch
} from "./transient-fetch-retry.js";
import { CODEX_CLI_PROVIDER_ID, LLAMA_CPP_LOCAL_PROVIDER_ID, MLX_LM_LOCAL_PROVIDER_ID } from "./provider-ids.js";
import { applySamplerToBody, DEFAULT_AGENT_MAX_TOKENS } from "./sampler-types.js";
import { buildOpeningMessages } from "./opening-messages.js";
import {
  modelUsesComposerReasoningDropdown,
  resolveEffectiveReasoningEffort
} from "./reasoning-effort.js";

// ── Helpers ──────────────────────────────────────────────────────────────────

const MAX_CONTEXT_OVERFLOW_RETRIES = 2;
/** Room a short first message and its per-turn context need on top of the instructions. */
const SHORT_MESSAGE_TOKENS = 1024;
/**
 * Replays of a round whose stream closed with no finish reason, prose or tool
 * call. Such a stream died mid-generation; its reasoning is not an answer.
 */
const MAX_EARLY_END_RETRIES = 2;
/**
 * Provider/model pairs already reported for finishing a reply with [DONE] but
 * no finish_reason. One diagnostic each per process is enough to spot them.
 */
const missingFinishReasonReported = new Set();
const MISSING_FINISH_REASON_REPORT_LIMIT = 256;

function errorText(err) {
  return err instanceof Error ? err.message : String(err);
}

function isAbortLikeStreamError(err, signal) {
  if (signal?.aborted) return true;
  const name = err instanceof Error ? err.name : "";
  return name === "AbortError" || name === "TimeoutError";
}

// ── Runner ───────────────────────────────────────────────────────────────────

function createTurnRunner(deps) {
  const imageRejectedModels = new Set();
  const postChatCompletions = (provider, body, signal, options) => deps.postChatCompletions(provider, body, signal, options);
  const runHeadlessToolBatch = (options) => deps.runHeadlessToolBatch(options);
  const resolveProvider = (id) => deps.resolveProvider(id);
  const getSubAgentTypeConfig = (type) => deps.getSubAgentTypeConfig(type);
  const resolveSamplerPreset = (input) => deps.resolveSamplerPreset(input);
  const resolveThinkingMode = (input) => deps.resolveThinkingMode(input);
  const resolveThinkingBudgetTokens = (input) => deps.resolveThinkingBudgetTokens(input);
  const loadToolCallsMeta = () => deps.loadToolCallsMeta();
  const getToolCallsMetaSync = () => deps.getToolCallsMetaSync();
  const isConstrainedDecodingEnabledForProvider = (provider, meta) => deps.isConstrainedDecodingEnabledForProvider(provider, meta);
  const readProviderCapabilities = (id) => deps.readProviderCapabilities(id);
  const isStructuredOutcomeResponseFormatAvailable = (modelId, caps) => deps.isStructuredOutcomeResponseFormatAvailable(modelId, caps);
  const resolveSendCapabilities = (providerId, modelId, apiKind) => deps.resolveSendCapabilities(providerId, modelId, apiKind);
  const applyContextPolicy = (input) => deps.applyContextPolicy(input);
  // An absent capability hook is unknown, not a reason to silently drop pixels.
  const canSendToolImages = (modelId) => !imageRejectedModels.has(modelId) && deps.isVisionModel?.(modelId) !== false;
  const getModelRowForSelectOrCanonicalId = (id) => deps.getModelRow?.(id) ?? null;
  const recordSubAgentTurnUsage = (parentChatId, payload) => deps.recordTurnUsage?.({ parentChatId, ...payload }, payload) ?? Promise.resolve();
  const reportBackgroundError = (kind, detail) => deps.reportBackgroundError?.(kind, detail);
  function findChatById(chatId) {
    return deps.transcriptStore.load(chatId)?.meta;
  }
  async function tryNonStreamingFallback(body, signal, providerId, sendCaps) {
    const provider = await resolveProvider(providerId);
    const res = await postChatCompletions(
      provider,
      { ...body, stream: false },
      signal,
      { stream: false, fallbackRole: "sub-agent", ...(sendCaps ? { modelCapabilities: sendCaps } : {}) }
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return parseCompletionResponseBody(await res.text());
  }
  function resolveStreamedCompletionText(content, reasoning) {
    const prose = content.trim();
    if (prose) return prose;
    return reasoning.trim();
  }
  async function completionTextForTurn(turnResult, body, provider, sendCaps, signal) {
    let text = resolveStreamedCompletionText(turnResult.fullText, turnResult.reasoningText);
    if (text.trim()) return text.trim();
    const { stream: _stream, ...fallbackBody } = sanitizeSubAgentBody(body, provider, sendCaps);
    const fallback = await tryNonStreamingFallback(fallbackBody, signal, provider.id, sendCaps);
    const message = fallback.choices?.[0]?.message;
    text = resolveStreamedCompletionText(
      extractAssistantCompletionText(message).trim(),
      extractReasoningMessage(message).trim()
    );
    return text.trim();
  }
  function sanitizeSubAgentBody(body, provider, sendCaps) {
    return sanitizeCompletionBodyForProvider(
      body,
      provider,
      sendCaps
    );
  }
  async function runSubAgentNonStreamTurn(providerId, body, signal, provider, sendCaps) {
    const t0 = performance.now();
    const sanitized = sanitizeSubAgentBody(body, provider, sendCaps);
    const { stream: _stream, ...fallbackBody } = sanitized;
    const initialBody = imageRejectedModels.has(body.model) && bodyHasImageParts(fallbackBody)
      ? stripImagePartsFromBody(fallbackBody)
      : fallbackBody;
    let chunk;
    try {
      chunk = await tryNonStreamingFallback(initialBody, signal, providerId, sendCaps);
    } catch (err) {
      if (signal.aborted || !bodyHasImageParts(initialBody) || !isImageRejectionError(err)) throw err;
      imageRejectedModels.add(body.model);
      deps.recordImageRejection?.(body.model);
      chunk = await tryNonStreamingFallback(stripImagePartsFromBody(initialBody), signal, providerId, sendCaps);
    }
    const message = chunk.choices?.[0]?.message;
    const fullText = extractAssistantCompletionText(message);
    const reasoningText = extractReasoningMessage(message).trim();
    const finishReasonRaw = chunk.choices?.[0]?.finish_reason;
    const finishReason = finishReasonRaw == null ? void 0 : finishReasonRaw;
    return {
      fullText,
      reasoningText,
      finishReason,
      ...(message?.reasoning_format === 'summary' ? { reasoningFormat: 'summary' } : {}),
      toolCalls: [],
      reasoningBlocks: anthropicReasoningBlocks(message?.reasoning_blocks),
      // A whole JSON body arrived; a missing finish_reason cannot mean cut off.
      streamDone: true,
      streamMeta: {
        usage: chunk.usage,
        stats: chunk.stats,
        minnow_cli: chunk.minnow_cli,
        finish_reason: finishReason
      },
      t0,
      tFirst: t0,
      tEnd: performance.now()
    };
  }
  function logSubAgentDebug(event, detail) {
    void event;
    void detail;
  }
  function resolveSubAgentModelContextLimit(modelId) {
    const id = modelId.trim();
    if (!id) return null;
    if (deps.resolveModelContextLimit) return deps.resolveModelContextLimit(id);
    return null;
  }
  const LIVE_TRANSCRIPT_EMIT_MS = 80;
  function cloneTurnMessages2(messages) {
    return structuredClone(messages);
  }
  function buildSubAgentToolAssistantMessage(modelId, turnResult) {
    let reasoningText = turnResult.reasoningText.trim();
    let content = turnResult.fullText.trim() || null;
    if (modelRequiresReasoningContentReplay(modelId) && !reasoningText && content) {
      reasoningText = content;
      content = null;
    }
    return {
      role: "assistant",
      content,
      tool_calls: turnResult.toolCalls,
      ...anthropicReasoningReplayFields(modelId, turnResult.reasoningBlocks),
      ...outboundReasoningReplayFields(modelId, reasoningText, void 0, {
        toolCallTurn: true
      })
    };
  }
  /**
   * One round, with the round replayed on a transient failure.
   *
   * The pre-stream cases (`Failed to fetch`, HTTP 429/5xx) never emitted a
   * token, but a mid-stream socket death did — so a replay has to tell
   * consumers to drop the dead attempt's partial paint first. `response_restart`
   * is the same signal the router reset uses, and `onDelta` rewinds the caller's
   * accumulator to the baseline the next attempt starts from.
   */
  async function streamTurn(providerId, body, signal, fallbackRole, onDelta, sanitizeOptions, streamOptions) {
    const onTurnEvent = typeof streamOptions?.onTurnEvent === "function"
      ? streamOptions.onTurnEvent
      : null;
    const baseline = streamOptions?.carriedText ?? "";
    const initialBody = imageRejectedModels.has(body.model) && bodyHasImageParts(body)
      ? stripImagePartsFromBody(body)
      : body;
    const send = (attemptBody) => retryOnceOnTransientFetch(
      () => streamTurnOnce(
        providerId,
        attemptBody,
        signal,
        fallbackRole,
        onDelta,
        sanitizeOptions,
        streamOptions
      ),
      400,
      {
        signal,
        isRetryable: (err) => !isImageRejectionError(err) && (isRetryableTransientError(err) || isMidStreamTransportError(err)),
        unreachableWaitMs: streamOptions?.providerWaitMs ?? 0,
        onUnreachableWait: ({ error, waitMs, waitedMs, budgetMs }) => {
          const reason = error instanceof Error ? error.message : String(error);
          onTurnEvent?.({
            type: "response_restart",
            warning: `Model server unreachable (${reason}) — retrying in ${Math.round(waitMs / 1000)}s (waited ${Math.round(waitedMs / 1000)}s of ${Math.round(budgetMs / 1000)}s).`
          });
          onDelta?.(baseline);
        },
        onRetry: ({ error, attempt }) => {
          if (!isMidStreamTransportError(error)) return;
          onTurnEvent?.({
            type: "response_restart",
            warning: `Connection to the model dropped mid-response — retrying (attempt ${attempt + 1} of ${MAX_TRANSIENT_FETCH_ATTEMPTS}).`
          });
          onDelta?.(baseline);
        }
      }
    );
    try {
      return await send(initialBody);
    } catch (err) {
      if (signal.aborted || !bodyHasImageParts(initialBody) || !isImageRejectionError(err)) throw err;
      imageRejectedModels.add(body.model);
      deps.recordImageRejection?.(body.model);
      onTurnEvent?.({ type: 'response_restart', warning: 'This model rejected image input. Retrying with the image omitted.' });
      onDelta?.(baseline);
      return send(stripImagePartsFromBody(body));
    }
  }
  async function streamTurnOnce(providerId, body, signal, fallbackRole, onDelta, sanitizeOptions, streamOptions) {
    const provider = sanitizeOptions?.provider ?? await resolveProvider(providerId);
    const sanitized = sanitizeSubAgentBody(
      body,
      provider,
      sanitizeOptions?.modelCapabilities
    );
    signal.throwIfAborted();
    const turnAbort = new AbortController();
    const sessionChatId =
      typeof streamOptions?.chatId === "string" ? streamOptions.chatId.trim() : "";
    // The generations store sanitizes again before the wire; without the same
    // capabilities it would strip the reasoning effort this body carries.
    const res = await postChatCompletions(provider, sanitized, AbortSignal.any([signal, turnAbort.signal]), {
      fallbackRole,
      ...(sessionChatId ? { chatId: sessionChatId } : {}),
      ...(sanitizeOptions?.modelCapabilities ? { modelCapabilities: sanitizeOptions.modelCapabilities } : {})
    });
    if (!res.ok) {
      const err = await res.text();
      throw new Error(`HTTP ${res.status}: ${err}`);
    }
    const modelId = body.model ?? "";
    let inlineRouter = new InlineContentThinkingRouter({
      thinkingModel: modelLikelyUsesInlineThinking(modelId)
    });
    let harmonyRouter = new HarmonyChannelRouter();
    let toolCallRouter = new ContentToolCallRouter();
    let thinkingToolCallRouter = new ContentToolCallRouter();
    const carriedText = streamOptions?.carriedText ?? "";
    let proseText = carriedText;
    let reasoningText = streamOptions?.carriedReasoning ?? "";
    let reasoningFormat;
    let reasoningBlocks = [];
    let streamMeta = {};
    let toolAcc = {};
    const t0 = performance.now();
    let tFirst = null;
    const thinkingBudgetTracker = streamOptions?.thinkingBudgetTracker ?? null;
    let prefillEchoPartial = streamOptions?.prefillEchoPartial?.trim() ?? "";
    let carriedEchoPending = carriedText.trim().length > 0;
    let toolCallPhaseStarted = false;
    let budgetTripped = false;
    let thinkingChannel;
    let reader = null;
    const onTurnEvent = typeof streamOptions?.onTurnEvent === "function"
      ? streamOptions.onTurnEvent
      : null;
    let lastStreamMetaEmit = 0;
    let reasoningEnded = false;
    // Streamed output chars for the live "N tokens" status on providers that send
    // no llama `timings.predicted_n` (every hosted API).
    let outputProseChars = 0;
    let outputPayloadChars = 0;
    function outputTokensEstimate() {
      return Math.round(
        outputProseChars / charsPerTokenFor("prose") + outputPayloadChars / charsPerTokenFor("payload")
      );
    }
    function emitStreamMeta(force = false) {
      if (!onTurnEvent) return;
      const now = Date.now();
      if (!force && now - lastStreamMetaEmit < LIVE_TRANSCRIPT_EMIT_MS) return;
      lastStreamMetaEmit = now;
      /** @type {Record<string, unknown>} */
      const event = { type: "stream_meta" };
      if (streamMeta.usage) event.usage = streamMeta.usage;
      if (streamMeta.stats) event.stats = streamMeta.stats;
      if (streamMeta.minnow_cli) event.runtime = { minnow_cli: streamMeta.minnow_cli };
      if (streamMeta.timings || streamMeta.prompt_progress) {
        event.runtime = {
          ...event.runtime,
          timings: streamMeta.timings,
          prompt_progress: streamMeta.prompt_progress
        };
      }
      // Kept apart from `timings`: the client fills usage from timings.predicted_n,
      // and a char estimate must never reach the ledger.
      if (!(Number(streamMeta.timings?.predicted_n) > 0)) {
        const estimate = outputTokensEstimate();
        if (estimate > 0) event.runtime = { ...event.runtime, output_tokens_estimate: estimate };
      }
      if (typeof streamMeta.model === "string" && streamMeta.model) {
        event.model = streamMeta.model;
      }
      if (streamMeta.finish_reason) event.finishReason = streamMeta.finish_reason;
      onTurnEvent(event);
    }
    function emitReasoningEnd() {
      if (reasoningEnded || !onTurnEvent) return;
      reasoningEnded = true;
      onTurnEvent({ type: "reasoning_end" });
    }
    if (carriedText) {
      onDelta?.(proseText);
    }
    function feedThinkingBudget(delta) {
      if (!thinkingBudgetTracker || !delta) return;
      thinkingBudgetTracker.feed(delta);
      if (thinkingBudgetTracker.exceeded && !budgetTripped) {
        budgetTripped = true;
        void reader?.cancel();
        turnAbort.abort();
      }
    }
    function noteThinkingChannel(channel) {
      thinkingChannel ??= channel;
    }
    function notifyReasoningDelta() {
      if (!reasoningText) return;
      streamOptions?.onReasoningDelta?.(reasoningText, reasoningFormat);
    }
    function emitThinking(text) {
      if (!text) {
        return;
      }
      reasoningEnded = false;
      feedThinkingBudget(text);
      reasoningText += text;
      notifyReasoningDelta();
    }
    function noteEmbeddedToolProgress(router) {
      // Content and reasoning channels can both carry tool envelopes instead
      // of delta.tool_calls. Surface progress while their arguments stream.
      const streamingName = router.peekStreamingToolName()?.trim();
      if (!streamingName) return;
      if (!toolCallPhaseStarted) {
        toolCallPhaseStarted = true;
        thinkingBudgetTracker?.endSession();
        emitReasoningEnd();
      }
      streamOptions?.onToolCallDelta?.(streamingName);
    }
    function processRoutedParts(parts) {
      for (const [text, isThinking] of parts) {
        if (isThinking) {
          if (text) {
            noteThinkingChannel("inline");
            emitThinking(thinkingToolCallRouter.feed(text));
            noteEmbeddedToolProgress(thinkingToolCallRouter);
          }
          continue;
        }
        if (!text) {
          continue;
        }
        thinkingBudgetTracker?.endSession();
        emitProse(toolCallRouter.feed(text));
        noteEmbeddedToolProgress(toolCallRouter);
      }
    }
    function emitProse(text) {
      if (!text) {
        return;
      }
      emitReasoningEnd();
      proseText += text;
      onDelta?.(proseText);
    }
    function routeContentDelta(delta) {
      if (!delta) {
        return;
      }
      for (const [harmonyText, isHarmonyThinking] of harmonyRouter.feed(delta)) {
        if (isHarmonyThinking) {
          if (harmonyText) {
            noteThinkingChannel("inline");
            emitThinking(thinkingToolCallRouter.feed(harmonyText));
            noteEmbeddedToolProgress(thinkingToolCallRouter);
          }
          continue;
        }
        processRoutedParts(inlineRouter.feed(harmonyText));
      }
      noteEmbeddedToolProgress(harmonyRouter);
    }
    function flushContentRouters() {
      for (const [harmonyText, isHarmonyThinking] of harmonyRouter.flush()) {
        if (isHarmonyThinking) {
          if (harmonyText) {
            noteThinkingChannel("inline");
            emitThinking(thinkingToolCallRouter.feed(harmonyText));
            noteEmbeddedToolProgress(thinkingToolCallRouter);
          }
          continue;
        }
        processRoutedParts(inlineRouter.feed(harmonyText));
      }
      processRoutedParts(inlineRouter.flush());
      emitThinking(thinkingToolCallRouter.flush());
      noteEmbeddedToolProgress(thinkingToolCallRouter);
      emitProse(toolCallRouter.flush());
      noteEmbeddedToolProgress(toolCallRouter);
    }
    reader = res.body.getReader();
    const decoder = new TextDecoder();
    const sseBuffer = createSseEventBuffer();
    // `data: [DONE]` separates a reply that merely lacks finish_reason from one
    // whose stream was cut off.
    let streamDone = false;
    const noteStreamDone = () => {
      streamDone = true;
    };
    // An agent CLI announces a thinking block but not its end, and a block with
    // no visible reasoning never moves the runner's own phase off "generating",
    // so prose that follows must say the model is writing again.
    let cliThinking = false;
    function handleChunk(chunk) {
      const cliActivity = chunk.minnow_agent_cli;
      if (cliActivity?.phase === 'thinking' || cliActivity?.phase === 'generating') {
        cliThinking = cliActivity.phase === 'thinking';
        onTurnEvent?.({ type: 'phase', phase: cliActivity.phase });
      } else if (cliActivity?.phase === 'waiting_for_capacity') {
        // Every slot of this CLI provider is busy; the round has not started.
        onTurnEvent?.({ type: 'phase', phase: 'waiting_for_capacity', capacity: {
          cli: typeof cliActivity.cli === 'string' ? cliActivity.cli : 'CLI',
          limit: Number.isFinite(cliActivity.limit) ? cliActivity.limit : null,
          ahead: Number.isFinite(cliActivity.ahead) ? cliActivity.ahead : 0,
        } });
      }
      const cliToolName = typeof cliActivity?.toolName === 'string'
        ? cliActivity.toolName.trim()
        : '';
      if (cliToolName) {
        if (!toolCallPhaseStarted) {
          toolCallPhaseStarted = true;
          thinkingBudgetTracker?.endSession();
          emitReasoningEnd();
        }
        // Argument progress carries the input's size and opening characters only.
        const head = typeof cliActivity.argumentsHead === 'string' ? cliActivity.argumentsHead : undefined;
        const chars = Number.isFinite(cliActivity.argumentChars) ? cliActivity.argumentChars : undefined;
        streamOptions?.onToolCallDelta?.(cliToolName, head, chars);
      }
      if (chunk.minnow_router) {
        const route = chunk.minnow_router;
        if (route.phase === 'generating' && typeof route.providerId === 'string' && typeof route.modelId === 'string') {
          onTurnEvent?.({
            type: 'model_selected',
            providerId: typeof route.resolvedProviderId === 'string' ? route.resolvedProviderId : route.providerId,
            modelId: typeof route.resolvedModelId === 'string' ? route.resolvedModelId : route.modelId,
            routerId: route.routerId,
            ...(typeof route.routerName === 'string' ? { routerName: route.routerName } : {}),
            ...(typeof route.reasoning === 'string' ? { reasoning: route.reasoning } : {}),
            ...(typeof route.reasoningStatus === 'string' ? { reasoningStatus: route.reasoningStatus } : {}),
          });
        }
        // The Auto pool's evaluator is judging the turn; the composer animates it.
        if (chunk.minnow_router.phase === 'deciding' || chunk.minnow_router.phase === 'evaluated') return;
        if (chunk.minnow_router.phase === 'loading' || chunk.minnow_router.phase === 'waiting') {
          onTurnEvent?.({ type: 'loading_model' });
          if (!chunk.minnow_router.reset) return;
        }
        if (chunk.minnow_router.phase === 'generating' && !chunk.minnow_router.reset) {
          onTurnEvent?.({ type: 'phase', phase: 'generating' });
          return;
        }
      }
      if (chunk.minnow_router?.reset) {
        streamDone = false;
        proseText = carriedText;
        reasoningText = streamOptions?.carriedReasoning ?? '';
        reasoningFormat = undefined;
        reasoningBlocks = [];
        streamMeta = {}; toolAcc = {}; tFirst = null;
        outputProseChars = 0; outputPayloadChars = 0;
        toolCallPhaseStarted = false; reasoningEnded = false; thinkingChannel = undefined;
        inlineRouter = new InlineContentThinkingRouter({ thinkingModel: modelLikelyUsesInlineThinking(chunk.minnow_router.modelId) });
        harmonyRouter = new HarmonyChannelRouter();
        toolCallRouter = new ContentToolCallRouter();
        thinkingToolCallRouter = new ContentToolCallRouter();
        onTurnEvent?.({ type: 'response_restart', warning: chunk.minnow_router.warning });
        onDelta?.(proseText);
        streamOptions?.onReasoningDelta?.(reasoningText);
        return;
      }
      if (chunk.minnow_text_snapshot?.version === 1 && typeof chunk.minnow_text_snapshot.content === 'string') {
        // Corrections replace prose only. Tool calls, reasoning and usage already
        // received belong to this same attempt and must survive the replacement.
        const replacement = carriedText + chunk.minnow_text_snapshot.content;
        if (replacement === proseText) return;
        outputProseChars = Math.max(0, outputProseChars + replacement.length - proseText.length);
        proseText = replacement;
        inlineRouter = new InlineContentThinkingRouter({ thinkingModel: modelLikelyUsesInlineThinking(modelId) });
        harmonyRouter = new HarmonyChannelRouter();
        toolCallRouter = new ContentToolCallRouter();
        prefillEchoPartial = ''; carriedEchoPending = false;
        onDelta?.(proseText);
        return;
      }
      streamMeta = mergeStreamMeta(streamMeta, chunk);
      const reasoningDelta = extractReasoningDelta(chunk);
      const contentDelta = extractStreamDelta(chunk);
      if (cliThinking && contentDelta) {
        cliThinking = false;
        onTurnEvent?.({ type: 'phase', phase: 'generating' });
      }
      const toolCallDeltas = chunk.choices?.[0]?.delta?.tool_calls;
      outputProseChars += (reasoningDelta?.length ?? 0) + (contentDelta?.length ?? 0);
      if (Array.isArray(toolCallDeltas)) {
        for (const tc of toolCallDeltas) {
          outputPayloadChars += (tc?.function?.name?.length ?? 0) + (tc?.function?.arguments?.length ?? 0);
        }
      }
      emitStreamMeta();
      toolAcc = mergeToolCallDelta(toolAcc, chunk);
      // First decoded token of any kind (reasoning, prose, or tool-call args), like
      // llama.cpp's own timings. Prose-only left tool-call rounds on hosted APIs
      // with no tFirst, so they persisted without tok/s / TTFT / gen chips.
      if (
        tFirst == null &&
        (reasoningDelta || contentDelta || toolCallDeltas?.length)
      ) {
        tFirst = performance.now();
      }
      reasoningBlocks.push(...anthropicReasoningBlocks(chunk.choices?.[0]?.delta?.reasoning_blocks));
      if (reasoningDelta) {
        if (chunk.choices?.[0]?.delta?.reasoning_format === 'summary') reasoningFormat = 'summary';
        // Marks these tokens as decoded inside the measured window. Providers
        // that think before their first byte never set it, so their hidden
        // reasoning stays out of tok/s.
        streamMeta.streamed_reasoning = true;
        noteThinkingChannel("native");
        // Same capture as inline `<think>` spans: withhold tool markup from the
        // Thoughts panel and recover it as a real tool call after the stream.
        emitThinking(thinkingToolCallRouter.feed(reasoningDelta));
        noteEmbeddedToolProgress(thinkingToolCallRouter);
      }
      if (contentDelta) {
        let routedDelta = contentDelta;
        if (prefillEchoPartial) {
          routedDelta = stripPrefillEchoFromDelta(routedDelta, prefillEchoPartial);
          prefillEchoPartial = "";
        }
        if (carriedEchoPending) {
          routedDelta = stripCarriedTextEcho(routedDelta, carriedText);
          carriedEchoPending = false;
        }
        routeContentDelta(routedDelta);
      }
      if (!toolCallPhaseStarted && Object.keys(toolAcc).length > 0) {
        toolCallPhaseStarted = true;
        thinkingBudgetTracker?.endSession();
        emitReasoningEnd();
      }
      if (toolCallDeltas?.length) {
        const activeToolIndex = toolCallDeltas.at(-1).index ?? 0;
        const streamingToolName = toolAcc[activeToolIndex]?.function?.name?.trim();
        if (streamingToolName) streamOptions?.onToolCallDelta?.(streamingToolName, toolAcc[activeToolIndex].function.arguments);
      }
    }
    // Not all adapters close a held reader on abort. Discard even a buffered
    // final chunk (including any uncommitted tool calls) from the old attempt.
    const cancelReader = () => { void reader.cancel().catch(() => {}); };
    if (signal.aborted) cancelReader();
    signal.addEventListener('abort', cancelReader, { once: true });
    try {
      signal.throwIfAborted();
      while (true) {
        const { done, value } = await reader.read();
        signal.throwIfAborted();
        if (done) break;
        feedSseEventBuffer(sseBuffer, decoder.decode(value, { stream: true }), handleChunk, noteStreamDone);
        if (budgetTripped) break;
      }
    } catch (err) {
      const e = err;
      if (e?.name !== "AbortError" || !budgetTripped) {
        throw err;
      }
    } finally {
      signal.removeEventListener('abort', cancelReader);
    }
    flushSseEventBuffer(sseBuffer, handleChunk, noteStreamDone);
    flushContentRouters();
    emitReasoningEnd();
    emitStreamMeta(true);
    let fullText = proseText;
    const split = extractInlineThinkingFromContent(fullText);
    if (split.thinking.length && split.reply.trim()) {
      reasoningText += split.thinking.join("\n\n");
      fullText = split.reply;
    }
    const streamedToolCalls = finalizeToolCalls(toolAcc);
    const toolCalls = mergeContentJsonToolCalls(fullText, streamedToolCalls, {
      harmonyParseText: harmonyRouter.getCommentaryParseText(),
      xmlParseText: toolCallRouter.getToolCallParseText(),
      thinkingXmlParseText: [
        thinkingToolCallRouter.getToolCallParseText(),
        reasoningText,
        ...split.thinking
      ].join("\n")
    });
    if (toolCalls.length > 0 && hasXmlToolCallMarkup(fullText)) {
      fullText = stripXmlToolCallBlocks(fullText);
    }
    const finishReason = streamMeta.finish_reason || (toolCalls.length > 0 ? "tool_calls" : void 0);
    const tEnd = performance.now();
    return {
      fullText,
      reasoningText,
      finishReason,
      ...(reasoningFormat ? { reasoningFormat } : {}),
      toolCalls,
      reasoningBlocks,
      streamMeta,
      t0,
      tFirst,
      tEnd,
      thinkingBudgetExceeded: budgetTripped,
      partialThinkingText: budgetTripped ? thinkingBudgetTracker?.sessionText : void 0,
      thinkingChannel,
      streamDone
    };
  }
  async function ledgerSubAgentTurn(input, turn) {
    await recordSubAgentTurnUsage(input.parentChatId, {
      subAgentType: input.type,
      runId: input.runId,
      providerId: input.providerId,
      modelId: input.modelId,
      streamMeta: turn.streamMeta,
      t0: turn.t0,
      tFirst: turn.tFirst,
      tEnd: turn.tEnd
    });
  }
  const turnRunner = {
    async run(input) {
      const messages = buildOpeningMessages(
        input.systemPrompt,
        input.task,
        input.priorMessages
      );
      // Image support follows the model answering now. The hint is projected
      // onto the request body, never written into stored tool rows.
      const sendToolImages = canSendToolImages(input.modelId);
      const imageToolCallIds = new Set();
      let toolTurns = 0;
      const repeatGuard = createRepeatGuard({ maxRepeats: input.maxRepeatedToolCalls });
      // Tool results produced by this run: only these can back an "Unchanged" stub.
      const turnToolCallIds = new Set();
      let repeatStop = null;
      let proseQuestionRetries = 0;
      let intentToActRetries = 0;
      let emptyPostToolRetries = 0;
      let earlyEndRetries = 0;
      let hasAskQuestionTool = input.tools.some((t) => t.function.name === "ask_question");
      const typeConfig = await getSubAgentTypeConfig(input.type);
      // `runTurn({ type: 'turn' })` is main chat, not a sub-agent type. The
      // previous 2048 fallback silently capped every provider at
      // finish_reason: length whenever a caller omitted `model.sampler`.
      // Work-agent kind + shipped Settings max is the safety net; product
      // chat still passes `{ preset, maxTokens }` from Settings/drawer.
      const isMainTurn = input.type === "turn";
      const resolvedSampler = resolveSamplerPreset(
        isMainTurn
          ? {
              kind: "work-agent",
              agentKey: null,
              global: { maxTokens: DEFAULT_AGENT_MAX_TOKENS, preset: {} }
            }
          : {
              kind: "sub-agent",
              agentKey: input.type,
              global: { maxTokens: DEFAULT_AGENT_MAX_TOKENS, preset: {} },
              subAgentMaxTokensFallback: DEFAULT_AGENT_MAX_TOKENS,
              subAgentType: typeConfig
            }
      );
      const parentChat = input.parentChatId ? findChatById(input.parentChatId) : void 0;
      const resolvedThinking = resolveThinkingMode({
        kind: "sub-agent",
        agentKey: input.type,
        chatThinkingMode: parentChat?.reasoningEffort
          ? (parentChat.reasoningEffort === "off" ? "off" : "on")
          : parentChat?.thinkingMode,
        subAgentType: typeConfig
      });
      const resolvedThinkingBudget = resolveThinkingBudgetTokens({
        kind: "sub-agent",
        agentKey: input.type,
        subAgentType: typeConfig
      });
      let toolUseNudgeSent = false;
      let reportToolNudgeSent = false;
      const reportToolName =
        typeof input.reportToolName === "string" && input.reportToolName.trim()
          ? input.reportToolName.trim()
          : "";
      const contextBudget = input.contextBudget ?? {
        enforcementPolicy: DEFAULT_CONTEXT_ENFORCEMENT_POLICY
      };
      const resolvedContextLimit = input.modelContextLimit !== void 0 ? input.modelContextLimit : resolveSubAgentModelContextLimit(input.modelId);
      // A model row that is not marked loaded reports n_ctx_train (262k for
      // Qwen3.8), so trimming never fires. The host's own overflow error or a
      // truncated round names the real n_ctx — never trust a larger number.
      let modelContextLimit = narrowContextLimit(
        resolvedContextLimit,
        observedContextWindow(input.providerId, input.modelId)
      );
      /** Rows removed minus rows inserted by in-place rewrites; see MessagesChangeMeta.rowShift. */
      let rowShift = 0;
      const replaceMessages = (next) => {
        rowShift += messages.length - next.length;
        messages.length = 0;
        messages.push(...next);
      };
      let lastProgressEmit = 0;
      let forcedEmitQueued = false;
      let forcedPartialAssistant;
      /** Latest streaming prose for a trailing persist snapshot (leading-only used to drop it). */
      let latestUnsettledPartial;
      /** Trailing timer so a token burst still flushes the latest clone after 80ms. */
      let trailingProgressTimer = null;
      const usageSegments = [];
      const statsSegments = [];
      const noteUsage = (segment) => {
        if (typeof input.onUsage !== "function") return;
        try {
          input.onUsage(segment);
        } catch {
        }
      };
      const budgetEvents = [];
      const summarySchema = input.summarySchema;
      const clearTrailingProgress = () => {
        if (trailingProgressTimer == null) return;
        clearTimeout(trailingProgressTimer);
        trailingProgressTimer = null;
      };
      const emitUnsettledProgress = (partialAssistant) => {
        lastProgressEmit = Date.now();
        const snapshot = cloneTurnMessages2(messages);
        if (partialAssistant) {
          snapshot.push({ role: "assistant", content: partialAssistant });
        }
        input.onMessagesChange(snapshot, { settled: false, rowShift });
      };
      const flushForcedEmit = () => {
        forcedEmitQueued = false;
        clearTrailingProgress();
        if (!input.onMessagesChange) return;
        lastProgressEmit = Date.now();
        const snapshot = cloneTurnMessages2(messages);
        const partial = forcedPartialAssistant;
        forcedPartialAssistant = void 0;
        if (partial) {
          snapshot.push({ role: "assistant", content: partial });
        }
        input.onMessagesChange(snapshot, { settled: true, rowShift });
        assignPersistedRowIds();
      };
      const emitProgress = (partialAssistant, force = false) => {
        if (!input.onMessagesChange) return;
        if (partialAssistant !== void 0) {
          latestUnsettledPartial = partialAssistant;
        }
        const now = Date.now();
        if (force) {
          // Settled persist must not also fire a trailing synthetic assistant row.
          clearTrailingProgress();
          forcedPartialAssistant = partialAssistant ?? forcedPartialAssistant;
          if (forcedEmitQueued) return;
          forcedEmitQueued = true;
          queueMicrotask(flushForcedEmit);
          return;
        }
        if (now - lastProgressEmit < LIVE_TRANSCRIPT_EMIT_MS) {
          if (trailingProgressTimer == null) {
            const wait = Math.max(0, LIVE_TRANSCRIPT_EMIT_MS - (now - lastProgressEmit));
            trailingProgressTimer = setTimeout(() => {
              trailingProgressTimer = null;
              if (!input.onMessagesChange) return;
              emitUnsettledProgress(latestUnsettledPartial);
            }, wait);
            trailingProgressTimer.unref?.();
          }
          return;
        }
        clearTrailingProgress();
        emitUnsettledProgress(partialAssistant);
      };
      let liveEmitQueued = false;
      let pendingLive = null;
      let lastFlushedPhase = null;
      const flushLiveActivity = () => {
        liveEmitQueued = false;
        if (!pendingLive || !input.onLiveActivity) return;
        const snapshot = pendingLive;
        pendingLive = null;
        lastFlushedPhase = snapshot.phase ?? lastFlushedPhase;
        input.onLiveActivity(snapshot);
      };
      const emitLiveActivity = (patch, force = false) => {
        if (!input.onLiveActivity) return;
        const prevPhase = pendingLive?.phase ?? lastFlushedPhase;
        pendingLive = {
          phase: pendingLive?.phase ?? null,
          partialReasoning: pendingLive?.partialReasoning,
          reasoningFormat: pendingLive?.reasoningFormat,
          currentToolName: pendingLive?.currentToolName,
          ...patch
        };
        const phaseChanged =
          patch.phase !== undefined && patch.phase != null && patch.phase !== prevPhase;
        if (force || phaseChanged) {
          flushLiveActivity();
          return;
        }
        if (liveEmitQueued) return;
        liveEmitQueued = true;
        queueMicrotask(flushLiveActivity);
      };
      // ── Compaction bookkeeping ──
      // Checkpoints name rows by transcript-store id (the chat history index in
      // main chat). `rowShift` only aligns the tail, and screenshot pruning or
      // pairing repair moves middle rows, so each live row carries its id.
      /** Transcript-store id of each live row. */
      const rowIds = /* @__PURE__ */ new WeakMap();
      /** Unprojected row per id: what recall reads and what the next checkpoint folds. */
      const originalRows = /* @__PURE__ */ new Map();
      /** Rows a projection created (summary, merged request, elided stubs) — never persisted. */
      const syntheticRows = /* @__PURE__ */ new WeakSet();
      const rememberRow = (row, id) => {
        if (!row || typeof row !== "object" || !Number.isFinite(id)) return;
        rowIds.set(row, id);
        if (!originalRows.has(id)) originalRows.set(id, row);
      };
      function assignPersistedRowIds() {
        if (typeof input.resolveRowId !== "function") return;
        for (let i = messages.length - 1; i >= 0; i -= 1) {
          const row = messages[i];
          if (rowIds.has(row)) break;
          if (syntheticRows.has(row)) continue;
          let id;
          try {
            id = input.resolveRowId(i + rowShift);
          } catch {
            id = void 0;
          }
          if (Number.isFinite(id)) rememberRow(row, id);
        }
      }
      if (Array.isArray(input.priorMessages) && Array.isArray(input.priorRowIds)) {
        input.priorMessages.forEach((row, i) => rememberRow(row, input.priorRowIds[i]));
      }
      let compaction = normalizeCompactionCheckpoint(input.compaction);
      if (compaction?.trigger === "auto") {
        const resumedBudget = resolveContextBudget({
          agentConfig: contextBudget,
          modelLimit: modelContextLimit,
          reservedTokens: estimateToolsTokens(input.tools)
        });
        const resumedConfig = resolveCompactionConfig(contextBudget, modelContextLimit ?? resumedBudget.effectiveLimit);
        // A larger working window can fit history folded under an older limit.
        // The original persisted rows are still available; reopen them only
        // when the entire prompt is comfortably below the current threshold.
        if (resumedBudget.policy === "compact" && resumedBudget.effectiveLimit != null &&
            estimateApiMessagesTokens(messages) <= Math.floor(resumedBudget.effectiveLimit * resumedConfig.highWater)) {
          compaction = null;
        }
      }
      const adoptProjection = (projected) => {
        replaceMessages(projected.messages);
        projected.messages.forEach((row, i) => {
          const id = projected.ids[i];
          if (Number.isFinite(id)) rowIds.set(row, id);
        });
        for (const row of projected.synthetic) syntheticRows.add(row);
      };
      if (compaction) {
        // Reopen at the persisted checkpoint: same rows + same checkpoint → the
        // same prompt prefix the last send used.
        const opened = projectMessages(messages, messages.map((row) => rowIds.get(row) ?? null), compaction);
        adoptProjection(opened);
      }
      if (typeof input.bindRecallRows === "function") {
        try {
          input.bindRecallRows(() => [...originalRows.entries()].sort((a, b) => a[0] - b[0]).map(([id, row]) => ({ id, row })));
        } catch {
        }
      }
      emitProgress(void 0, true);
      emitLiveActivity({ phase: "generating", partialReasoning: void 0, currentToolName: null }, true);
      const spliceRoundBoundaryRows = () => {
        if (typeof input.onRoundBoundary !== "function") return false;
        let extra = null;
        try {
          extra = input.onRoundBoundary();
        } catch {
          return false;
        }
        if (!Array.isArray(extra) || extra.length === 0) return false;
        let spliced = 0;
        for (const row of extra) {
          if (!row || typeof row !== "object" || typeof row.role !== "string") continue;
          const next = { role: row.role };
          if ("content" in row) next.content = row.content;
          if (typeof row.tool_call_id === "string") next.tool_call_id = row.tool_call_id;
          if (Array.isArray(row.tool_calls)) next.tool_calls = row.tool_calls;
          if (Array.isArray(row.images)) next.images = row.images;
          if (Array.isArray(row.fluid)) next.fluid = row.fluid;
          if (typeof row.messageId === 'string') next.messageId = row.messageId;
          if (typeof row.commandId === 'string') next.commandId = row.commandId;
          if (row.provenance && typeof row.provenance === 'object') next.provenance = row.provenance;
          messages.push(next);
          spliced += 1;
        }
        if (spliced > 0) emitProgress(void 0, true);
        return spliced > 0;
      };
      let roundPrompt, liveContext;
      const emitTurnEvent = (event) => {
        if (event.type === "response_restart") liveContext = null;
        if (event.type === "stream_meta" && roundPrompt) {
          liveContext = streamContextUsage(roundPrompt, event);
          if (!liveContext.isEstimate) {
            liveContext.compressAtTokens = contextThreshold(true, liveContext.limit, event.runtime?.minnow_cli?.context?.used > 0);
          }
          event.contextUsage = liveContext;
        }
        // Reasoning still queued for the microtask flush must land before its
        // end marker. Arriving after, it reopens the live "Thinking…" row while
        // tool arguments stream, and nothing closes it until the call lands.
        if (event?.type === "reasoning_end" && pendingLive?.partialReasoning !== undefined) flushLiveActivity();
        if (typeof input.onTurnEvent !== "function") return;
        try {
          input.onTurnEvent(event);
        } catch {
        }
      };
      // Live UI deltas are independent of emitProgress (persist throttle). A
      // token burst in one read() used to paint the first word until stream end.
      let liveDeltaQueued = false;
      let pendingLiveDelta = null;
      const flushLiveDelta = () => {
        liveDeltaQueued = false;
        const text = pendingLiveDelta;
        pendingLiveDelta = null;
        if (!text) return;
        emitTurnEvent({ type: "delta", text });
      };
      const emitLiveDelta = (text, force = false) => {
        if (!text) return;
        pendingLiveDelta = text;
        if (force) {
          flushLiveDelta();
          return;
        }
        if (liveDeltaQueued) return;
        liveDeltaQueued = true;
        queueMicrotask(flushLiveDelta);
      };
      const discardAttempt = () => {
        clearTrailingProgress();
        latestUnsettledPartial = forcedPartialAssistant = undefined;
        pendingLive = pendingLiveDelta = null;
        emitTurnEvent({ type: 'response_restart', warning: '' });
        emitLiveActivity({ phase: 'generating', currentToolName: null }, true);
      };
      let nextRoundIndex = 0;
      let currentRoundIndex = 0;
      const contextThreshold = (measured = false, limit = modelContextLimit, native = false) => {
        // Native Codex occupancy already includes tools. Other providers are
        // checked against the message ceiling after reserving the tool schemas.
        const reserve = codexMeasurement() || usesCodexCompaction && native ? 0 : reservedTokens;
        const { effectiveLimit, policy } = resolveContextBudget({
          agentConfig: contextBudget, modelLimit: limit, reservedTokens: reserve,
          effectiveLimitOverride: usesCodexCompaction || measured ? undefined :
            contextCalibratedMessageLimit(input.modelId, limit, SAFETY_MARGIN, reserve)
        });
        if (effectiveLimit == null) return null;
        const share = policy === "compact" ? resolveCompactionConfig(contextBudget, limit ?? effectiveLimit).highWater : 1;
        return reserve + Math.floor(effectiveLimit * share);
      };
      const emitRoundStart = (body) => {
        currentRoundIndex = nextRoundIndex;
        nextRoundIndex += 1;
        const estimated = estimateApiMessagesTokens(body.messages) + estimateToolsTokens(body.tools ?? []);
        const measured = codexMeasurement();
        roundPrompt = {
          used: measured ? measured.used + Math.max(0, estimated - measured.estimated) : estimated,
          limit: modelContextLimit ?? null,
          compressAtTokens: contextThreshold(),
          isEstimate: true
        };
        liveContext = null;
        emitTurnEvent({ type: "context_usage", ...roundPrompt });
        emitTurnEvent({ type: "round_start", index: currentRoundIndex });
      };
      const isCodexCli = input.providerId === CODEX_CLI_PROVIDER_ID;
      const compactsOnMeasurement =
        (normalizeContextEnforcementPolicy(contextBudget.enforcementPolicy) ?? DEFAULT_CONTEXT_ENFORCEMENT_POLICY) === "compact";
      const usesCodexCompaction = isCodexCli && compactsOnMeasurement;
      // Only Codex's native occupancy already counts tools and its system prompt.
      const codexMeasurement = () => usesCodexCompaction ? contextMeasurement : null;
      /**
       * The last provider-measured prompt size. The local estimate can run far
       * below the real prompt (tokenizer density, CLI system prompts, images),
       * so compaction also watches this reading. Codex reports native window
       * occupancy; every other provider reports per-request prompt usage.
       */
      let contextMeasurement = null;
      const readContextMeasurement = (turnResult) => {
        const native = turnResult?.streamMeta?.minnow_cli?.context;
        if (Number.isFinite(native?.used) && native.used > 0 && Number.isFinite(native.limit) && native.limit > 0) {
          return { used: native.used, input: native.input, limit: native.limit };
        }
        if (isCodexCli) return null;
        const usage = turnResult?.streamMeta?.usage;
        const request = usage?.last_request_usage === undefined ? usage : usage.last_request_usage;
        const prompt = request?.prompt_tokens;
        if (!(Number.isFinite(prompt) && prompt > 0)) return null;
        const completion = Number.isFinite(request.completion_tokens) && request.completion_tokens > 0 ? request.completion_tokens : 0;
        return { used: prompt + completion, input: prompt, limit: null };
      };
      const recordContextMeasurement = (turnResult) => {
        if (!compactsOnMeasurement) return;
        const reading = readContextMeasurement(turnResult);
        if (!reading) {
          contextMeasurement = null;
          return;
        }
        // Several tool handoffs can replay the same usage notification.
        // Keep its original baseline so intervening tool results still count.
        if (contextMeasurement?.used === reading.used && contextMeasurement.input === reading.input &&
            contextMeasurement.limit === reading.limit) return;
        contextMeasurement = {
          ...reading,
          estimated: estimateApiMessagesTokens(messages) + estimateToolsTokens(input.tools)
        };
      };
      const emitRoundEnd = (turnResult) => {
        const usage = turnResult?.streamMeta?.usage;
        const nativeContext = turnResult?.streamMeta?.minnow_cli?.context;
        if (Number.isFinite(nativeContext?.used) && nativeContext.used > 0) {
          if (Number.isFinite(nativeContext.limit) && nativeContext.limit > 0) {
            modelContextLimit = isCodexCli ? nativeContext.limit : narrowContextLimit(modelContextLimit, nativeContext.limit);
            recordObservedContextWindow(input.providerId, input.modelId, nativeContext.limit);
          }
          if (!usesCodexCompaction && Number.isFinite(nativeContext.input) && nativeContext.input > 0) {
            recordContextEstimateBias(input.modelId, nativeContext.input, estimateApiMessagesTokens(messages), reservedTokens);
          }
        }
        // The final stream snapshot also covers providers with no usage block.
        // Non-streaming responses may supply the only measurement at settlement.
        const settled = liveContext ?? streamContextUsage(roundPrompt, { usage, runtime: turnResult.streamMeta });
        emitTurnEvent({ type: "context_usage", ...settled, limit: modelContextLimit ?? null,
          compressAtTokens: contextThreshold(!settled.isEstimate) });
        const stats = turnResult?.streamMeta?.stats;
        const finishReason = turnResult?.finishReason;
        emitTurnEvent({
          type: "round_end",
          index: currentRoundIndex,
          text: typeof turnResult?.fullText === "string" ? turnResult.fullText : "",
          reasoning: typeof turnResult?.reasoningText === "string" ? turnResult.reasoningText : "",
          ...(turnResult?.reasoningFormat ? { reasoningFormat: turnResult.reasoningFormat } : {}),
          reasoningBlocks: turnResult?.reasoningBlocks ?? [],
          toolCallCount: Array.isArray(turnResult?.toolCalls) ? turnResult.toolCalls.length : 0,
          ...(usage && typeof usage === "object" ? { usage } : {}),
          ...(stats && typeof stats === "object" ? { stats } : {}),
          ...(turnResult?.streamMeta?.minnow_cli ? { runtime: { minnow_cli: turnResult.streamMeta.minnow_cli } } : {}),
          ...(finishReason ? { finishReason } : {}),
          t0: turnResult?.t0,
          tFirst: turnResult?.tFirst ?? null,
          tEnd: turnResult?.tEnd
        });
      };
      await loadToolCallsMeta();
      const provider = await resolveProvider(input.providerId);
      const sendCaps = resolveSendCapabilities(input.providerId, input.modelId, provider.apiKind);
      const turnReasoningEffort = modelUsesComposerReasoningDropdown(sendCaps) ? resolveEffectiveReasoningEffort(parentChat ?? {}, sendCaps, resolvedThinking.mode, input.modelId) : void 0;
      const providerCapabilities = await readProviderCapabilities(input.providerId);
      const toolCallsMeta = getToolCallsMetaSync();
      const constrainedUserEnabled = isConstrainedDecodingEnabledForProvider(
        provider,
        toolCallsMeta
      );
      // llama.cpp / mlx count prompt + n_predict against n_ctx. Trim against
      // tools only; leftover after the live prompt becomes request max_tokens.
      // Set when a host rejects prompt + max_tokens > window: the room it
      // reported bounds max_tokens until a round succeeds.
      let maxTokensCap = null;
      const refreshLocalWindowReserves = () => {
        const reserves = resolveLocalWindowReserves({
          providerId: input.providerId,
          maxTokens: resolvedSampler.maxTokens,
          modelLimit: modelContextLimit,
          toolsReserveTokens: estimateToolsTokens(input.tools),
          messages
        });
        if (maxTokensCap != null) {
          reserves.requestMaxTokens = Math.min(reserves.requestMaxTokens, maxTokensCap);
        }
        return reserves;
      };
      let { reservedTokens, requestMaxTokens } = refreshLocalWindowReserves();
      const noteContextStatus = (turnIndex, label, estimatedTokens) => {
        if (!label) return;
        budgetEvents.push({
          turn: turnIndex,
          label,
          estimatedTokens
        });
      };
      const sameCheckpoint = (a, b) => Boolean(a && b) && a.foldThroughRow === b.foldThroughRow && a.elideThroughRow === b.elideThroughRow && a.summary === b.summary;
      /**
       * Deterministic compaction with hysteresis: nothing happens under the
       * high-water mark, so the prompt prefix stays byte-identical between
       * checkpoints; a checkpoint aims for the low-water mark. An overflow
       * retry compacts against the provider-measured ceiling regardless.
       */
      const compactContext = (turnIndex, limit, overflow) => {
        if (limit == null) return true;
        const config = resolveCompactionConfig(contextBudget, modelContextLimit ?? limit);
        const before = estimateApiMessagesTokens(messages);
        if (!overflow && before <= Math.floor(limit * config.highWater)) return true;
        const out = compactMessages({
          messages,
          limit,
          window: modelContextLimit,
          config,
          prev: compaction,
          trigger: overflow ? "overflow" : "auto",
          idOf: (row) => rowIds.get(row),
          originalOf: (id) => originalRows.get(id)
        });
        if (out.changed) {
          contextMeasurement = null;
          adoptProjection(out);
          if (out.checkpoint && !sameCheckpoint(out.checkpoint, compaction)) {
            compaction = out.checkpoint;
            const event = {
              checkpoint: out.checkpoint,
              droppedTurns: out.droppedTurns,
              droppedRounds: out.droppedRounds,
              elidedRows: out.elidedRows,
              truncated: out.truncated,
              tokensBefore: out.tokensBefore,
              tokensAfter: out.tokensAfter
            };
            try {
              input.onCompaction?.(event);
            } catch {
            }
            emitTurnEvent({
              type: "context_compaction",
              trigger: out.checkpoint.trigger,
              foldThroughRow: out.checkpoint.foldThroughRow,
              elideThroughRow: out.checkpoint.elideThroughRow,
              droppedTurns: out.droppedTurns,
              droppedRounds: out.droppedRounds,
              elidedRows: out.elidedRows,
              truncated: out.truncated,
              tokensBefore: out.tokensBefore,
              tokensAfter: out.tokensAfter,
              summary: out.checkpoint.summary
            });
          }
          noteContextStatus(turnIndex, formatCompactionStatus(out), out.tokensAfter);
          ({ reservedTokens, requestMaxTokens } = refreshLocalWindowReserves());
        }
        return estimateApiMessagesTokens(messages) <= limit;
      };
      const enforceContextBudget = async (turnIndex, effectiveLimitOverride) => {
        // Drop superseded screenshot pixels before anything prices the prompt —
        // a per-turn screenshot loop is otherwise pure context growth.
        const prunedImages = pruneSupersededToolImages(messages);
        if (prunedImages.droppedImages > 0) {
          replaceMessages(prunedImages.messages);
          noteContextStatus(
            turnIndex,
            `Dropped ${prunedImages.droppedImages} superseded screenshot${prunedImages.droppedImages === 1 ? "" : "s"}`,
            estimateApiMessagesTokens(messages)
          );
        }
        ({ reservedTokens, requestMaxTokens } = refreshLocalWindowReserves());
        // Native occupancy includes the tool schemas and the assistant output.
        // Add only locally estimated growth since that reading. The compactor
        // sizes its projection in estimated message tokens, so convert the
        // measured window to those units only after testing the watermark.
        if (contextMeasurement && effectiveLimitOverride == null) {
          const { effectiveLimit: window } = resolveContextBudget({
            agentConfig: contextBudget,
            modelLimit: contextMeasurement.limit ?? modelContextLimit
          });
          if (window != null) {
            const estimated = estimateApiMessagesTokens(messages);
            const used = contextMeasurement.used + Math.max(0, estimated + reservedTokens - contextMeasurement.estimated);
            const config = resolveCompactionConfig(contextBudget, window);
            if (used > Math.floor(window * config.highWater)) {
              const limit = Math.max(1, Math.floor(estimated * window / used));
              return compactContext(turnIndex, limit, false);
            }
            // Codex's transcript estimate is not comparable to its native
            // window; other providers still fall through to the estimate.
            if (usesCodexCompaction) return true;
          }
        }
        const calibrated = usesCodexCompaction ? null : contextCalibratedMessageLimit(
          input.modelId,
          modelContextLimit,
          SAFETY_MARGIN,
          reservedTokens
        );
        const override = effectiveLimitOverride ?? calibrated ?? void 0;
        const budgetResolved = resolveContextBudget({
          agentConfig: contextBudget,
          modelLimit: modelContextLimit,
          reservedTokens,
          effectiveLimitOverride: override
        });
        if (budgetResolved.policy === "compact") {
          return compactContext(turnIndex, budgetResolved.effectiveLimit, effectiveLimitOverride != null);
        }
        const budgetApplied = await applyContextPolicy({
          messages,
          policy: contextBudget.enforcementPolicy,
          modelLimit: modelContextLimit,
          agentConfig: contextBudget,
          providerId: input.providerId,
          modelId: input.modelId,
          signal: input.signal,
          reservedTokens,
          effectiveLimitOverride: override,
          onStatus: (_level, message) => {
            noteContextStatus(turnIndex, message, estimateApiMessagesTokens(messages));
          }
        });
        if (budgetApplied.applied) {
          replaceMessages(budgetApplied.messages);
          if (budgetApplied.statusMessage) {
            noteContextStatus(turnIndex, budgetApplied.statusMessage, budgetApplied.tokensAfter);
          }
          // max_tokens is leftover after the prompt — price it on the trimmed
          // prompt, or an over-window history pins every request at 1 token.
          ({ reservedTokens, requestMaxTokens } = refreshLocalWindowReserves());
        }
        const limit = budgetResolved.effectiveLimit;
        if (limit != null && estimateApiMessagesTokens(messages) > limit) {
          return false;
        }
        return true;
      };
      /**
       * Set when the instructions, the tools and the newest message alone are too
       * large for the window. Compaction and a new chat cannot help then, so the
       * failure says how much is needed. `requestTokens`: the host's own count.
       */
      const contextShortfall = (requestTokens) => {
        if (modelContextLimit == null) return null;
        const newest = messages.findLastIndex((row) => row.role === "user" && !row.hiddenFromTranscript);
        const system = messages.filter((row) => row.role === "system");
        const smallest = messages.filter((row, index) => row.role === "system" || index === newest);
        const room = Math.max(1, modelContextLimit - reservedTokens);
        const calibrated = usesCodexCompaction ? null
          : contextCalibratedMessageLimit(input.modelId, modelContextLimit, SAFETY_MARGIN, reservedTokens);
        // Below 1 when this model's real token counts run above the estimate.
        const density = calibrated ? Math.min(1, calibrated / room) : 1;
        const needed = (rows) => Math.ceil(estimateApiMessagesTokens(rows) / density) + reservedTokens;
        const required = requestTokens && smallest.length === messages.length ? requestTokens : needed(smallest);
        if (required <= modelContextLimit) return null;
        return {
          code: needed(system) + SHORT_MESSAGE_TOKENS > modelContextLimit ? "context_too_small" : "message_too_large",
          requiredTokens: required,
          limitTokens: modelContextLimit
        };
      };
      const requestStructuredOutcome = async (repair) => {
        const finalMessages = cloneTurnMessages2(messages);
        if (repair) {
          finalMessages.push({
            role: "user",
            content: SUB_AGENT_STRUCTURED_OUTCOME_REPAIR_PROMPT,
            hiddenFromTranscript: true
          });
        } else {
          finalMessages.push({
            role: "user",
            content: buildSubAgentFinalizationPrompt(summarySchema).trim(),
            hiddenFromTranscript: true
          });
        }
        let body = applySamplerToBody(
          {
            model: input.modelId || void 0,
            messages: projectToolImageNoVisionHints(finalMessages, { sendImages: sendToolImages, imageToolCallIds }),
            stream: true
          },
          resolvedSampler.preset,
          requestMaxTokens
        );
        mergeThinkingIntoCompletionBody(
          body,
          "off",
          provider,
          sendCaps
        );
        const modelRow = getModelRowForSelectOrCanonicalId(input.modelId);
        const resolvedApi = resolveModelApi(provider, input.modelId, modelRow ?? void 0);
        const anthropicFinalization = resolvedApi === "anthropic-v1";
        let usedOutcomeResponseFormat = false;
        const outcomeFormat = buildSubAgentOutcomeResponseFormat(summarySchema);
        if (outcomeFormat && !anthropicFinalization && isStructuredOutcomeResponseFormatAvailable(input.modelId, providerCapabilities)) {
          body = { ...body, response_format: outcomeFormat };
          usedOutcomeResponseFormat = true;
        }
        const preferNonStreamFinalization = usedOutcomeResponseFormat && providerCapabilities?.structuredOutputStreaming !== true;
        if (preferNonStreamFinalization) {
          body.stream = false;
        }
        const runFinalizationTurn = async (attemptBody) => {
          if (attemptBody.stream === false) {
            return runSubAgentNonStreamTurn(
              input.providerId,
              attemptBody,
              input.signal,
              provider,
              sendCaps
            );
          }
          try {
            return await streamTurn(
              input.providerId,
              attemptBody,
              input.signal,
              input.type,
              void 0,
              { provider, modelCapabilities: sendCaps },
              { onTurnEvent: emitTurnEvent, chatId: input.parentChatId || input.runId }
            );
          } catch (streamErr) {
            if (usedOutcomeResponseFormat && isResponseFormatRejectionError(streamErr)) {
              usedOutcomeResponseFormat = false;
              return streamTurn(
                input.providerId,
                stripResponseFormatFromBody(attemptBody),
                input.signal,
                input.type,
                void 0,
                { provider, modelCapabilities: sendCaps },
                { onTurnEvent: emitTurnEvent, chatId: input.parentChatId || input.runId }
              );
            }
            throw streamErr;
          }
        };
        emitRoundStart(body);
        let turnResult = await runFinalizationTurn(body);
        await ledgerSubAgentTurn(input, turnResult);
        const turnUsage = turnResult.streamMeta.usage ?? {};
        const turnStats = turnResult.streamMeta.stats ?? {};
        if (Object.keys(turnUsage).length > 0) {
          usageSegments.push(turnUsage);
          noteUsage(turnUsage);
          noteContextWindowUsage(
            input.providerId,
            input.modelId,
            (turnUsage.prompt_tokens ?? 0) + (turnUsage.completion_tokens ?? 0)
          );
        }
        if (Object.keys(turnStats).length > 0 || Object.keys(turnUsage).length > 0) {
          statsSegments.push({ stats: turnStats, usage: turnUsage });
        }
        let rawText = await completionTextForTurn(
          turnResult,
          body,
          provider,
          sendCaps,
          input.signal
        );
        if (!rawText && usedOutcomeResponseFormat) {
          emitRoundEnd(turnResult);
          usedOutcomeResponseFormat = false;
          body = stripResponseFormatFromBody(body);
          emitRoundStart(body);
          turnResult = await runFinalizationTurn(body);
          await ledgerSubAgentTurn(input, turnResult);
          rawText = await completionTextForTurn(
            turnResult,
            body,
            provider,
            sendCaps,
            input.signal
          );
        }
        emitRoundEnd(turnResult);
        logSubAgentDebug("finalization_turn", {
          repair,
          usedOutcomeResponseFormat,
          finishReason: turnResult.finishReason ?? null,
          rawLen: rawText.length,
          preview: rawText ? `${rawText.slice(0, 200)}${rawText.length > 200 ? "\u2026" : ""}` : ""
        });
        if (!rawText) {
          return {
            ok: false,
            parseError: "Empty response from provider on final turn",
            rawText: ""
          };
        }
        try {
          const parsed = parseStructuredOutcomeJson(rawText);
          const outcome = validateStructuredOutcome(parsed, summarySchema);
          if (outcome) return { ok: true, outcome, rawText };
          const preview = rawText.length > 200 ? `${rawText.slice(0, 200)}\u2026` : rawText;
          return {
            ok: false,
            parseError: `JSON did not match summary schema (preview: ${JSON.stringify(preview)})`,
            rawText
          };
        } catch {
          const preview = rawText.length > 200 ? `${rawText.slice(0, 200)}\u2026` : rawText;
          return {
            ok: false,
            parseError: `Invalid JSON in final response (preview: ${JSON.stringify(preview)})`,
            rawText
          };
        }
      };
      let turnThinkingBudgetTracker = null;
      let turnBudgetContinuationAttempts = 0;
      let overflowRetries = 0;
      // Only a single, dispatched foreground command can yield. It retains
      // the original execution signal, intent, checkout lock and result. No
      // new tool (even one proposed by a misbehaving provider) can run here.
      const waitForCommand = async (batch, call, toolRound, body, steer) => {
        const finished = new AbortController();
        const finish = () => finished.abort();
        batch.then(finish, finish);
        const stopped = AbortSignal.any([input.signal, finished.signal]);
        let pending;
        try {
          while (!stopped.aborted) {
            const wake = AbortSignal.any([stopped, steer]);
            if (!wake.aborted) await new Promise(resolve => wake.addEventListener('abort', resolve, { once: true }));
            if (stopped.aborted || !input.isRunningCommand(call.id)) break;
            if (!pending) {
              emitRoundEnd(toolRound);
              // Reserve the adjacent result slot before committing any user
              // rows. A steer must never split an assistant/tool pair.
              pending = { role: 'tool', tool_call_id: call.id,
                content: 'This command is still running. Do not repeat it. Respond to the new input without tools; the actual result will follow.' };
              messages.push(pending);
              flushForcedEmit();
            }
            const added = spliceRoundBoundaryRows();
            steer = input.steerSignal();
            if (!added || steer.aborted) break;
            const signal = AbortSignal.any([stopped, steer]);
            const interim = { ...body, messages: projectToolImageNoVisionHints(messages, { sendImages: sendToolImages, imageToolCallIds }) };
            delete interim.tools;
            delete interim.tool_choice;
            delete interim.response_format;
            emitRoundStart(interim);
            emitLiveActivity({ phase: 'generating', currentToolName: null }, true);
            let reply;
            try {
              reply = await streamTurn(input.providerId, interim, signal, input.type,
                text => emitLiveDelta(text), { provider, modelCapabilities: sendCaps },
                { chatId: input.parentChatId || input.runId, onTurnEvent: emitTurnEvent });
              signal.throwIfAborted();
            } catch {
              discardAttempt();
              if (signal.aborted) continue;
              // The ordinary round with the confirmed output can still run.
              break;
            }
            await ledgerSubAgentTurn(input, reply);
            const usage = reply.streamMeta.usage;
            if (usage) { usageSegments.push(usage); noteUsage(usage); }
            if (signal.aborted || reply.toolCalls.length || !reply.fullText.trim()) {
              discardAttempt();
              continue;
            }
            messages.push({ role: 'assistant', content: reply.fullText.trim() });
            flushForcedEmit();
            emitRoundEnd(reply);
          }
        } finally {
          // Never unwind the execution or finalize the checkpoint ahead of
          // the effect, including on Stop or an interim inference failure.
          const outcomes = await batch;
          if (pending) {
            const result = outcomes[0]?.result;
            if (!result || outcomes[0].toolCall.id !== call.id) throw new Error('Missing running command outcome');
            pending.content = result.content ?? '';
            input.settleCommand(rowIds.get(pending), pending);
            turnToolCallIds.add(call.id);
            if (!input.signal.aborted && messages.at(-1)?.role === 'assistant') {
              messages.push({ role: 'user', hiddenFromTranscript: true,
                content: 'The running command has now finished. Use the updated tool result above; do not repeat the command.' });
              emitProgress(void 0, true);
            }
          }
        }
        return Boolean(pending);
      };
      for (let turn = 0; ; turn++) {
        input.signal.throwIfAborted();
        const updatedConfig = await input.refreshRoundConfig?.();
        if (updatedConfig) {
          const systemRow = messages.find((row) => row.role === "system");
          if (systemRow) systemRow.content = updatedConfig.systemPrompt;
          else {
            messages.unshift({ role: "system", content: updatedConfig.systemPrompt });
            rowShift -= 1;
          }
          input.tools = updatedConfig.tools;
          hasAskQuestionTool = input.tools.some((t) => t.function.name === "ask_question");
        }
        spliceRoundBoundaryRows();
        const steer = input.steerSignal?.();
        const generation = steer ? AbortSignal.any([input.signal, steer]) : input.signal;
        if (!await enforceContextBudget(turn)) {
          return {
            summary: SUB_AGENT_CONTEXT_BUDGET_ERROR,
            toolTurns,
            messages,
            contextBudgetExhausted: true,
            contextShortfall: contextShortfall(),
            budgetEvents,
            usage: usageSegments.length ? sumUsageSegments(usageSegments) : void 0,
            stats: statsSegments.length ? averageStatsSegments(statsSegments) : void 0
          };
        }
        replaceMessages(repairUnpairedToolCalls(messages));
        const body = applySamplerToBody(
          {
            model: input.modelId || void 0,
            messages: projectToolImageNoVisionHints(messages, { sendImages: sendToolImages, imageToolCallIds }),
            stream: true
          },
          resolvedSampler.preset,
          requestMaxTokens
        );
        const llamaSupportsThinkingBudget = provider.id === LLAMA_CPP_LOCAL_PROVIDER_ID && providerCapabilities?.supportsThinkingBudget === true;
        const { nativeBudgetApplied } = mergeThinkingIntoCompletionBody(
          body,
          resolvedThinking.mode,
          provider,
          sendCaps,
          turnReasoningEffort,
          void 0,
          resolvedThinkingBudget.budgetTokens,
          { llamaSupportsThinkingBudget }
        );
        let thinkingBudgetTracker = null;
        if (resolvedThinkingBudget.budgetTokens != null && !nativeBudgetApplied && resolvedThinking.mode === "on") {
          turnThinkingBudgetTracker ??= new ThinkingBudgetTracker(
            resolvedThinkingBudget.budgetTokens
          );
          thinkingBudgetTracker = turnThinkingBudgetTracker;
        }
        if (input.tools.length > 0) {
          body.tools = input.tools;
          body.tool_choice = "auto";
        }
        let usedConstrained = false;
        if (input.tools.length > 0) {
          const constrainedApplied = applyConstrainedToolCallsToBody(body, {
            providerId: input.providerId,
            modelId: input.modelId,
            userEnabled: constrainedUserEnabled,
            capabilities: providerCapabilities,
            enabledTools: input.tools
          });
          Object.assign(body, constrainedApplied.body);
          usedConstrained = constrainedApplied.usedConstrained;
        }
        let streamingAssistant = "";
        const streamProgress = {
          onReasoningDelta: (reasoningSoFar, reasoningFormat) => {
            emitLiveActivity({
              phase: "thinking",
              partialReasoning: reasoningSoFar,
              reasoningFormat,
              currentToolName: null
            });
          },
          onToolCallDelta: (toolName, args, argumentChars) => {
            // Argument streaming can last minutes; flush prose before "Calling…".
            emitLiveDelta(streamingAssistant, true);
            emitLiveActivity({
              phase: "tools",
              currentToolName: toolName,
              streamingArguments: args,
              // Agent CLIs send only the opening characters plus the full size.
              streamingArgumentChars: argumentChars
            });
          }
        };
        const runSubTurn = (turnBody, streamOpts) => streamTurn(
          input.providerId,
          turnBody,
          generation,
          input.type,
          (fullSoFar) => {
            streamingAssistant = fullSoFar;
            emitLiveDelta(streamingAssistant);
            emitLiveActivity({
              phase: "generating",
              partialReasoning: void 0,
              currentToolName: null
            });
            emitProgress(streamingAssistant);
          },
          { provider, modelCapabilities: sendCaps },
          {
            ...streamOpts,
            ...streamProgress,
            onTurnEvent: emitTurnEvent,
            chatId: input.parentChatId || input.runId,
            providerWaitMs: input.providerWaitMs
          }
        ).finally(() => {
          if (!generation.aborted) emitLiveDelta(streamingAssistant, true);
        });
        const runSubTurnWithThinkingBudget = async () => {
          let currentBody = body;
          const tracker = thinkingBudgetTracker;
          let prefillPartial = "";
          let carriedText = "";
          let carriedReasoning = "";
          const maxContinuations = 2;
          const streamOpts = () => ({
            thinkingBudgetTracker: tracker,
            prefillEchoPartial: prefillPartial || void 0,
            carriedText: carriedText || void 0,
            carriedReasoning: carriedReasoning || void 0
          });
          while (true) {
            let turnResult2;
            try {
              turnResult2 = await runSubTurn(currentBody, streamOpts());
            } catch (streamErr) {
              if (usedConstrained && isResponseFormatRejectionError(streamErr)) {
                usedConstrained = false;
                currentBody = stripResponseFormatFromBody(currentBody);
                turnResult2 = await runSubTurn(currentBody, streamOpts());
              } else {
                throw streamErr;
              }
            }
            if (!turnResult2.thinkingBudgetExceeded || !tracker || turnBudgetContinuationAttempts >= maxContinuations) {
              if (turnBudgetContinuationAttempts > 0) tracker?.disarm();
              return turnResult2;
            }
            turnBudgetContinuationAttempts += 1;
            const partialThinking = turnResult2.reasoningText.trim() || (turnResult2.partialThinkingText ?? "");
            const partialText = turnResult2.fullText;
            const isFinalAttempt = turnBudgetContinuationAttempts >= maxContinuations;
            if (!isFinalAttempt) {
              const canPrefill = turnResult2.thinkingChannel === "inline" || turnResult2.thinkingChannel == null && (modelLikelyUsesInlineThinking(input.modelId) || provider.id === LLAMA_CPP_LOCAL_PROVIDER_ID && !llamaSupportsThinkingBudget);
              const usePrefill = canPrefill && !partialText.trim();
              currentBody = {
                ...body,
                messages: [
                  ...messages,
                  ...usePrefill ? [buildThinkingPrefillAssistantMessage(partialThinking)] : buildBudgetContinuationMessages({ partialThinking, partialText })
                ]
              };
              prefillPartial = usePrefill ? partialThinking : "";
              carriedText = partialText;
              carriedReasoning = turnResult2.reasoningText;
              tracker.beginContinuation();
              continue;
            }
            const continuationBody = applySamplerToBody(
              {
                model: input.modelId || void 0,
                messages: [
                  ...messages,
                  ...buildBudgetContinuationMessages({ partialThinking, partialText })
                ],
                stream: true
              },
              resolvedSampler.preset,
              requestMaxTokens
            );
            mergeThinkingIntoCompletionBody(
              continuationBody,
              "off",
              provider,
              sendCaps,
              turnReasoningEffort
            );
            if (input.tools.length > 0) {
              continuationBody.tools = input.tools;
              continuationBody.tool_choice = "auto";
            }
            currentBody = continuationBody;
            prefillPartial = "";
            carriedText = partialText;
            carriedReasoning = turnResult2.reasoningText;
            tracker.disarm();
          }
        };
        emitRoundStart(body);
        // A round that ends early keeps what it already streamed. Flushed here
        // because the caller settles the turn as soon as the error gets out.
        const keepPartialReply = (text) => {
          const partial = text.trim();
          if (partial) messages.push({ role: "assistant", content: partial });
          emitProgress(void 0, true);
          flushForcedEmit();
          return partial;
        };
        let turnResult;
        try {
          turnResult = await runSubTurnWithThinkingBudget();
          generation.throwIfAborted();
        } catch (streamErr) {
          if (steer?.aborted && !input.signal.aborted) {
            discardAttempt();
            turnThinkingBudgetTracker = null;
            turnBudgetContinuationAttempts = 0;
            continue;
          }
          if (isAbortLikeStreamError(streamErr, input.signal)) {
            keepPartialReply(streamingAssistant);
            throw streamErr;
          }
          const reason = errorText(streamErr);
          const maxOverflow = parseMaxTokensOverflow(reason);
          if (maxOverflow && overflowRetries < MAX_CONTEXT_OVERFLOW_RETRIES) {
            // The prompt fits; only max_tokens is too large. Shrink it to the
            // room the host reported instead of compacting the conversation.
            const room = maxOverflow.contextTokens - maxOverflow.promptTokens - 256;
            if (room >= 1 && room < maxOverflow.maxTokens) {
              recordObservedContextWindow(input.providerId, input.modelId, maxOverflow.contextTokens);
              modelContextLimit = narrowContextLimit(modelContextLimit, maxOverflow.contextTokens);
              maxTokensCap = room;
              ({ reservedTokens, requestMaxTokens } = refreshLocalWindowReserves());
              overflowRetries += 1;
              logSubAgentDebug("max_tokens_overflow_retry", {
                retry: overflowRetries,
                requestedMaxTokens: maxOverflow.maxTokens,
                room
              });
              continue;
            }
          }
          if (isContextOverflowText(reason) && overflowRetries < MAX_CONTEXT_OVERFLOW_RETRIES) {
            const sentEstimate = estimateApiMessagesTokens(messages);
            const numbers = parseContextOverflowNumbers(reason);
            if (numbers) {
              recordContextEstimateBias(
                input.modelId,
                numbers.requestTokens,
                sentEstimate,
                reservedTokens
              );
              recordObservedContextWindow(input.providerId, input.modelId, numbers.limitTokens);
              modelContextLimit = narrowContextLimit(modelContextLimit, numbers.limitTokens);
            }
            const retryLimit = contextRetryMessageLimit(sentEstimate, numbers, SAFETY_MARGIN);
            const fit = await enforceContextBudget(turn, retryLimit);
            const after = estimateApiMessagesTokens(messages);
            if (fit && after < sentEstimate) {
              overflowRetries += 1;
              logSubAgentDebug("context_overflow_retry", {
                retry: overflowRetries,
                sentEstimate,
                after,
                retryLimit
              });
              continue;
            }
          }
          // A round that died on the wire is a failed turn, never a quiet one.
          // Returning an outcome here (which this did for every error once the
          // agent had made a single tool call) reached chat as a *completed*
          // turn that simply stopped mid-task, and boards as `no_report` →
          // "builder-no-report". Keep whatever this round already streamed so
          // the transcript survives, then let the error out: run-turn maps it to
          // `crashed` with the provider's reason attached.
          const prose = keepPartialReply(streamingAssistant);
          const shortfall = isContextOverflowText(reason) ? contextShortfall(parseContextOverflowNumbers(reason)?.requestTokens) : null;
          if (shortfall && streamErr && typeof streamErr === "object") {
            streamErr.failure = { ...streamErr.failure, ...shortfall };
          }
          logSubAgentDebug("stream_error_round_failed", {
            reason,
            proseLen: prose.length,
            toolTurns
          });
          // logSubAgentDebug is a no-op in the shared runner package, so this is
          // the only record of *why* a round died. The sink stringifies its
          // payload into one `message` field, so pass text, not an object.
          reportBackgroundError(
            "stream-round-failed",
            new Error(
              `round ${turn} of ${input.providerId}/${input.modelId} died after ${toolTurns} tool turn(s): ${reason}`
            )
          );
          throw streamErr;
        }
        overflowRetries = 0;
        maxTokensCap = null;
        const subFinishReason = turnResult.finishReason || (turnResult.toolCalls.length > 0 ? "tool_calls" : void 0);
        const subStreamEnd = classifyStreamEnd({
          finishReason: subFinishReason,
          toolCallsCount: turnResult.toolCalls.length,
          textLength: turnResult.fullText.trim().length,
          streamError: turnResult.streamMeta.error,
          streamDone: turnResult.streamDone === true
        });
        if (subStreamEnd.kind !== "complete" && subStreamEnd.kind !== "truncated") {
          reportBackgroundError("stream-end-abnormal", {
            kind: subStreamEnd.kind,
            providerId: input.providerId,
            modelId: input.modelId,
            finishReason: subFinishReason ?? null,
            textLength: turnResult.fullText.trim().length,
            round: turn
          });
        }
        if (subStreamEnd.finishReasonMissing) {
          const key = `${input.providerId}\0${input.modelId}`;
          if (!missingFinishReasonReported.has(key) && missingFinishReasonReported.size < MISSING_FINISH_REASON_REPORT_LIMIT) {
            missingFinishReasonReported.add(key);
            reportBackgroundError("stream-end-no-finish-reason", {
              providerId: input.providerId,
              modelId: input.modelId,
              textLength: turnResult.fullText.trim().length
            });
          }
        }
        if (subStreamEnd.kind === "incomplete" && turnResult.fullText.trim()) {
          // The stream was cut off mid-reply. Keep what the model wrote, the
          // same as a round that died on the wire, then fail the turn.
          messages.push({ role: "assistant", content: turnResult.fullText.trim() });
          emitProgress(void 0, true);
        }
        applyClassifiedStreamEnd(subStreamEnd, {
          hasPostToolTail: hasPostToolTail(messages),
          textLength: turnResult.fullText.trim().length
        });
        await ledgerSubAgentTurn(input, turnResult);
        if (steer?.aborted && !input.signal.aborted) {
          discardAttempt();
          continue;
        }
        const turnUsage = turnResult.streamMeta.usage ?? {};
        const turnStats = turnResult.streamMeta.stats ?? {};
        if (Object.keys(turnUsage).length > 0) {
          usageSegments.push(turnUsage);
          noteUsage(turnUsage);
          noteContextWindowUsage(
            input.providerId,
            input.modelId,
            (turnUsage.prompt_tokens ?? 0) + (turnUsage.completion_tokens ?? 0)
          );
        }
        if (Object.keys(turnStats).length > 0 || Object.keys(turnUsage).length > 0) {
          statsSegments.push({ stats: turnStats, usage: turnUsage });
        }
        logSubAgentDebug("work_turn", {
          turn,
          toolTurns,
          finishReason: turnResult.finishReason ?? null,
          toolCallCount: turnResult.toolCalls.length,
          proseLen: turnResult.fullText.length
        });
        if (turnResult.toolCalls.length > 0) {
          toolTurns += 1;
          messages.push(
            buildSubAgentToolAssistantMessage(input.modelId, turnResult)
          );
          recordContextMeasurement(turnResult);
          const firstTool = turnResult.toolCalls[0]?.function?.name?.trim();
          emitLiveActivity(
            {
              phase: "tools",
              currentToolName: firstTool || null,
              partialReasoning: void 0
            },
            true
          );
          emitProgress(void 0, true);
          let yielded = false;
          try {
            const readBudget = readBudgetCharsForContext(modelContextLimit);
            const prepareArgs = (name, args) => withReadBudget(name, args, readBudget);
            const batch = runHeadlessToolBatch({
              toolCalls: turnResult.toolCalls,
              constrained: usedConstrained,
              signal: input.signal,
              prepareArgs,
              execute: (name, args, ctx) => input.executeTool(name, prepareArgs(name, args), {
                ...input.toolExecuteContext,
                toolCallId: ctx.toolCallId
              })
            });
            if (steer && input.settleCommand && input.isRunningCommand &&
                firstTool === 'execute_command' && turnResult.toolCalls.length === 1) {
              yielded = await waitForCommand(batch, turnResult.toolCalls[0], turnResult, body, steer);
              if (yielded) continue;
            }
            const outcomes = await batch;
            const imageFollowUps = [];
            for (const outcome of outcomes) {
              const tc = outcome.toolCall;
              if (outcome.parseError) {
                // The tool did not run. Say why, and count the bad call so a model
                // that keeps sending the same broken arguments still gets stopped.
                const toolName = tc?.function?.name ?? "";
                const rawArgs = tc?.function?.arguments ?? "";
                const lengthHint = turnResult.finishReason === "length" ? `\n\n${TOOL_ARGUMENTS_LENGTH_HINT}` : "";
                const repeat = repeatGuard.note(toolName, rawArgs, outcome.parseError);
                if (repeat.warning) input.onNudge?.("repeat_warning");
                if (repeat.stop && !repeatStop) {
                  repeatStop = new RepeatedToolCallError(toolName, rawArgs, repeat.count);
                }
                messages.push({
                  role: "tool",
                  tool_call_id: tc.id,
                  content: outcome.parseError + lengthHint + (repeat.warning ? `\n\n${repeat.warning}` : "")
                });
              } else {
                const toolOut = outcome.result ?? { content: "" };
                // `messages` is the projected prompt, so an earlier result that was
                // elided or folded never counts as still in context.
                const toolName = tc?.function?.name ?? "";
                const unchanged = input.dedupeUnchangedReads === false ? null : unchangedReadStub(
                  messages,
                  toolName,
                  parseToolArguments(tc?.function?.arguments ?? "").args,
                  toolOut.content,
                  { currentTurnIds: turnToolCallIds }
                );
                const repeat = repeatGuard.note(toolName, tc?.function?.arguments ?? "", toolOut.content ?? "");
                if (repeat.warning) input.onNudge?.("repeat_warning");
                if (unchanged != null) input.onNudge?.("unchanged_read");
                if (repeat.stop && !repeatStop) {
                  repeatStop = new RepeatedToolCallError(toolName, tc?.function?.arguments ?? "", repeat.count);
                }
                messages.push({
                  role: "tool",
                  tool_call_id: tc.id,
                  content: (unchanged ?? toolOut.content) + (repeat.warning ? `\n\n${repeat.warning}` : "")
                });
                if (tc?.id) turnToolCallIds.add(tc.id);
                if (unchanged == null && toolOut.attachments?.some((att) => att.type === "image")) imageToolCallIds.add(tc.id);
                if (sendToolImages) {
                  const followUp = toolImageFollowUpFromAttachments(toolOut.attachments, tc.id);
                  if (followUp) imageFollowUps.push(followUp);
                }
              }
              emitProgress(void 0, true);
            }
            // Keep all tool replies adjacent before adding multimodal user rows.
            messages.push(...imageFollowUps);
          } finally {
            if (!yielded) emitRoundEnd(turnResult);
          }
          const reported = input.getReportedSummary?.();
          if (reported !== undefined) {
            return { summary: reported, toolTurns, messages };
          }
          if (repeatStop) {
            emitProgress(void 0, true);
            reportBackgroundError("repeated-tool-call-stop", repeatStop);
            throw repeatStop;
          }
          continue;
        }
        recordContextMeasurement(turnResult);
        emitRoundEnd(turnResult);
        if (subStreamEnd.kind === "incomplete" && !turnResult.fullText.trim()) {
          // Only reasoning arrived before the stream closed. Re-send the same
          // request rather than settle the turn on half a thought.
          if (earlyEndRetries >= MAX_EARLY_END_RETRIES) {
            throw new Error(STREAM_NO_OUTPUT_MESSAGE);
          }
          earlyEndRetries += 1;
          input.onNudge?.("stream_ended_early");
          emitProgress(void 0, true);
          continue;
        }
        let prose;
        try {
          prose = await completionTextForTurn(turnResult, body, provider, sendCaps, generation);
          generation.throwIfAborted();
        } catch (error) {
          if (!steer?.aborted || input.signal.aborted) {
            keepPartialReply(turnResult.fullText);
            throw error;
          }
          discardAttempt();
          continue;
        }
        if (subStreamEnd.kind === "truncated" && reportToolName && input.finalizeStructuredOutcome === false) {
          if (prose) messages.push({ role: "assistant", content: prose });
          messages.push({ role: "user", content: WORK_AGENT_TRUNCATION_CONTINUE_INSTRUCTION, hiddenFromTranscript: true });
          emitProgress(void 0, true);
          continue;
        }
        if (!prose && toolTurns > 0 && hasPostToolTail(messages) && emptyPostToolRetries < MAX_EMPTY_POST_TOOL_RETRIES) {
          emptyPostToolRetries += 1;
          input.onNudge?.("empty_post_tool");
          messages.push({ role: "user", content: EMPTY_POST_TOOL_CONTINUE_INSTRUCTION, hiddenFromTranscript: true });
          emitProgress(void 0, true);
          continue;
        }
        if (hasAskQuestionTool && prose && looksLikeProseStructuredQuestion(prose) && proseQuestionRetries < MAX_PROSE_QUESTION_RETRIES) {
          proseQuestionRetries += 1;
          input.onNudge?.("prose_question");
          messages.push({ role: "assistant", content: prose });
          messages.push({ role: "user", content: PROSE_QUESTION_RETRY_INSTRUCTION, hiddenFromTranscript: true });
          emitProgress(void 0, true);
          continue;
        }
        // Chat keeps nudgeToolUse off so a first-turn essay is not forced into
        // tools. Announce-then-stop ("Let me inspect…") still gets one hidden
        // retry. Truncation stays on the Continue chip, not this path.
        if (
          input.tools.length > 0 &&
          prose &&
          subStreamEnd.kind !== "truncated" &&
          looksLikeIntentToAct(prose) &&
          intentToActRetries < MAX_INTENT_TO_ACT_RETRIES
        ) {
          intentToActRetries += 1;
          input.onNudge?.("intent_to_act");
          messages.push({ role: "assistant", content: prose });
          messages.push({ role: "user", content: INTENT_TO_ACT_RETRY_INSTRUCTION, hiddenFromTranscript: true });
          emitProgress(void 0, true);
          continue;
        }
        if (input.nudgeToolUse !== false && input.tools.length > 0 && toolTurns === 0 && !toolUseNudgeSent) {
          toolUseNudgeSent = true;
          input.onNudge?.("tool_use");
          messages.push({ role: "user", content: SUB_AGENT_TOOL_USE_NUDGE_INSTRUCTION, hiddenFromTranscript: true });
          emitProgress(void 0, true);
          continue;
        }
        if (reportToolName && input.finalizeStructuredOutcome === false && !reportToolNudgeSent) {
          reportToolNudgeSent = true;
          if (prose) {
            messages.push({ role: "assistant", content: prose });
          }
          messages.push({
            role: "user",
            content: buildReportToolNudgeInstruction(reportToolName),
            hiddenFromTranscript: true
          });
          emitProgress(void 0, true);
          continue;
        }
        if (!await enforceContextBudget(turn)) {
          return {
            summary: SUB_AGENT_CONTEXT_BUDGET_ERROR,
            toolTurns,
            messages,
            contextBudgetExhausted: true,
            contextShortfall: contextShortfall(),
            budgetEvents,
            usage: usageSegments.length ? sumUsageSegments(usageSegments) : void 0,
            stats: statsSegments.length ? averageStatsSegments(statsSegments) : void 0
          };
        }
        let proseRecorded = false;
        const recordProse = () => {
          if (proseRecorded) return;
          messages.push({ role: "assistant", content: prose });
          proseRecorded = true;
        };
        if (typeof input.onRoundBoundary === 'function') {
          // A correction can arrive during a prose-only response too. Persist
          // that response before consuming input, then continue the same run.
          recordProse();
          emitProgress(void 0, true);
          flushForcedEmit();
          if (spliceRoundBoundaryRows()) continue;
        }
        const returnProseWithoutFinalization = () => {
          recordProse();
          emitProgress(void 0, true);
          return {
            summary: prose || "",
            toolTurns,
            messages,
            budgetEvents: budgetEvents.length ? budgetEvents : void 0,
            usage: usageSegments.length ? sumUsageSegments(usageSegments) : void 0,
            stats: statsSegments.length ? averageStatsSegments(statsSegments) : void 0
          };
        };
        if (input.finalizeStructuredOutcome === false) {
          return returnProseWithoutFinalization();
        }
        const proseOutcome = tryParseStructuredOutcomeFromAssistantProse(prose, summarySchema);
        if (proseOutcome) {
          recordProse();
          emitProgress(void 0, true);
          return {
            summary: proseOutcome.summary,
            structuredOutcome: proseOutcome,
            toolTurns,
            messages,
            budgetEvents: budgetEvents.length ? budgetEvents : void 0,
            usage: usageSegments.length ? sumUsageSegments(usageSegments) : void 0,
            stats: statsSegments.length ? averageStatsSegments(statsSegments) : void 0
          };
        }
        const returnProseFallbackOutcome = () => {
          recordProse();
          emitProgress(void 0, true);
          const legacy = legacyOutcomeFromSummary(prose);
          logSubAgentDebug("prose_fallback_outcome", { proseLen: prose.length, toolTurns });
          return {
            summary: legacy.summary,
            structuredOutcome: legacy,
            toolTurns,
            messages,
            budgetEvents: budgetEvents.length ? budgetEvents : void 0,
            usage: usageSegments.length ? sumUsageSegments(usageSegments) : void 0,
            stats: statsSegments.length ? averageStatsSegments(statsSegments) : void 0
          };
        };
        try {
          const firstFinal = await requestStructuredOutcome(false);
          const finalized = firstFinal.ok ? firstFinal : await requestStructuredOutcome(true);
          if (finalized.ok === false) {
            if (prose.trim()) {
              return returnProseFallbackOutcome();
            }
            const parseError = finalized.parseError;
            return {
              summary: parseError,
              toolTurns,
              messages,
              structuredOutcomeParseError: parseError,
              budgetEvents: budgetEvents.length ? budgetEvents : void 0,
              usage: usageSegments.length ? sumUsageSegments(usageSegments) : void 0,
              stats: statsSegments.length ? averageStatsSegments(statsSegments) : void 0
            };
          }
          messages.push({ role: "assistant", content: finalized.rawText });
          emitProgress(void 0, true);
          return {
            summary: finalized.outcome.summary,
            structuredOutcome: finalized.outcome,
            toolTurns,
            messages,
            budgetEvents: budgetEvents.length ? budgetEvents : void 0,
            usage: usageSegments.length ? sumUsageSegments(usageSegments) : void 0,
            stats: statsSegments.length ? averageStatsSegments(statsSegments) : void 0
          };
        } catch (finalErr) {
          if (prose.trim()) {
            logSubAgentDebug("finalization_error_prose_fallback", {
              proseLen: prose.length,
              toolTurns,
              error: finalErr instanceof Error ? finalErr.message : String(finalErr)
            });
            return returnProseFallbackOutcome();
          }
          throw finalErr;
        }
      }
    }
  };
  return turnRunner;
}

// ── Clone ────────────────────────────────────────────────────────────────────

function cloneTurnMessages(messages) {
  return structuredClone(messages);
}
export {
  cloneTurnMessages,
  createTurnRunner
};
