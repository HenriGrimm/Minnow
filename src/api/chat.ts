import { statsFromLlamaTimings, fillUsageFromLlamaTimings } from '../../server/runner/response-meta.js';
export { statsFromLlamaTimings, fillUsageFromLlamaTimings, MAX_PLAUSIBLE_TOKENS_PER_SECOND, decodeWindowCompletionTokens, plausibleTokensPerSecond, resolveDecodeSeconds, buildClientStats, reconcileCompletionStats, finalizeResponseMeta } from '../../server/runner/response-meta.js';
import type { OpenAIFunctionDefinition } from '../tools/definitions';
import type {
  ApiMessage,
  ChatCompletionChunk,
  LlamaPromptProgress,
  LlamaTimings,
  ModelInfo,
  Stats,
  ToolCall,
  ToolCallAccumulator,
  Usage,
} from '../types';
import { normalizeUsageTotals } from '../usage/pricing';
import { getActiveProvider } from '../providers/store';
import { streamDeltaContentToText } from './message-content.ts';
import { completeNonStreamingViaGenerations } from '../providers/fetch-chat';

export { parseSsePayloads } from './sse-parse';

// ── Types ────────────────────────────────────────────────────────────────────

/** Accumulated metadata from SSE chunks (stats, usage, model_info). */
export interface StreamMetaAccumulator {
  minnow_cli?: ChatCompletionChunk['minnow_cli'];
  stats?: Stats;
  usage?: Usage;
  model_info?: ModelInfo;
  model?: string;
  finish_reason?: string;
  error?: string;
  /** Latest llama.cpp `timings` block seen on the stream. */
  timings?: LlamaTimings;
  /** Latest llama.cpp `prompt_progress` seen on the stream. */
  prompt_progress?: LlamaPromptProgress;
  /**
   * True once reasoning text has crossed the wire on this round. Providers that
   * think before their first byte report those tokens in `completion_tokens`
   * without ever streaming them, and counting them against the decode window is
   * what used to inflate hosted tok/s several-fold.
   */
  streamed_reasoning?: boolean;
}

/** Non-streaming completion body (multimodal messages + optional tools). */
export interface ChatCompletionBody {
  model?: string;
  messages: ApiMessage[];
  temperature: number;
  max_tokens: number;
  top_p?: number;
  top_k?: number;
  min_p?: number;
  repetition_penalty?: number;
  presence_penalty?: number;
  tools?: OpenAIFunctionDefinition[];
  tool_choice?: 'auto';
  response_format?: {
    type: 'json_schema';
    json_schema: {
      name: string;
      strict?: boolean;
      schema: Record<string, unknown>;
    };
  };
}


/** Re-export reasoning helpers for callers that already import `chat.ts`. */
export {
  extractReasoningDelta,
  extractReasoningMessage,
  splitThinkingSegments,
} from './reasoning';

// ── Stream ───────────────────────────────────────────────────────────────────

/** Provider error payload on an SSE chunk (OpenAI-style `error` or `finish_reason: error`). */
export function extractStreamErrorMessage(chunk: ChatCompletionChunk): string | undefined {
  const raw = chunk.error;
  if (typeof raw === 'string' && raw.trim()) {
    return raw.trim();
  }
  if (raw && typeof raw === 'object') {
    const message = raw.message;
    if (typeof message === 'string' && message.trim()) {
      return message.trim();
    }
  }
  const finish = chunk.choices?.[0]?.finish_reason;
  if (finish === 'error') {
    return 'The provider reported a stream error.';
  }
  return undefined;
}

/** Pull visible assistant text from one SSE JSON chunk. */
export function extractStreamDelta(chunk: ChatCompletionChunk): string {
  const choice = chunk.choices?.[0];
  if (!choice) return '';
  const fromDelta = streamDeltaContentToText(choice.delta?.content);
  if (fromDelta) return fromDelta;
  return streamDeltaContentToText(choice.message?.content);
}

/** Merge streaming `tool_calls` fragments into an accumulator keyed by `index`. */
export function mergeToolCallDelta(
  acc: ToolCallAccumulator,
  chunk: ChatCompletionChunk
): ToolCallAccumulator {
  const deltas = chunk.choices?.[0]?.delta?.tool_calls;
  if (!deltas?.length) return acc;

  const next: ToolCallAccumulator = { ...acc };
  for (const d of deltas) {
    const idx = d.index;
    const existing = next[idx] || { type: 'function' as const, function: { name: '', arguments: '' } };
    const merged: Partial<ToolCall> = {
      ...existing,
      type: 'function',
      function: {
        name: existing.function?.name || '',
        arguments: existing.function?.arguments || '',
      },
    };
    if (d.id) merged.id = d.id;
    if (d.function?.name) {
      merged.function = {
        ...merged.function!,
        name: (merged.function?.name || '') + d.function.name,
      };
    }
    if (d.function?.arguments) {
      merged.function = {
        ...merged.function!,
        arguments: (merged.function?.arguments || '') + d.function.arguments,
      };
    }
    next[idx] = merged;
  }
  return next;
}

export { getLatestStreamingToolName } from './tool-call-stream.ts';

/** Turn a streaming accumulator into complete `ToolCall` rows (sorted by index). */
export function finalizeToolCalls(acc: ToolCallAccumulator): ToolCall[] {
  return Object.keys(acc)
    .map((k) => Number(k))
    .filter((idx) => Number.isFinite(idx))
    .sort((a, b) => a - b)
    .map((idx) => {
      const partial = acc[idx];
      return {
        id: partial?.id || `call_${idx}`,
        type: 'function' as const,
        function: {
          name: partial?.function?.name || '',
          arguments: partial?.function?.arguments || '',
        },
      };
    })
    .filter((tc) => Boolean(tc.function.name));
}

// ── Text ─────────────────────────────────────────────────────────────────────

/** Plain message content from a non-streaming completion. */
export function extractMessageText(
  message: { content?: string | unknown } | null | undefined,
): string {
  if (!message?.content) return '';
  if (typeof message.content === 'string') return message.content;
  return streamDeltaContentToText(message.content);
}

/**
 * Assistant text from a completion message: prose content, structured parsed JSON, or refusal.
 */
export function extractAssistantCompletionText(
  message:
    | {
        content?: string | unknown;
        parsed?: unknown;
        refusal?: string;
      }
    | null
    | undefined,
): string {
  const fromContent = extractMessageText(message).trim();
  if (fromContent) return fromContent;

  const parsed = message?.parsed;
  if (parsed != null && typeof parsed === 'object') {
    return JSON.stringify(parsed);
  }
  if (typeof parsed === 'string' && parsed.trim()) {
    return parsed.trim();
  }

  const refusal = message?.refusal;
  if (typeof refusal === 'string' && refusal.trim()) {
    return refusal.trim();
  }

  return '';
}

// ── Stats ────────────────────────────────────────────────────────────────────

/** Merge stats, usage, model_info, and finish_reason from successive chunks. */
export function mergeStreamMeta(
  acc: StreamMetaAccumulator | null | undefined,
  chunk: ChatCompletionChunk
): StreamMetaAccumulator {
  const next: StreamMetaAccumulator = { ...(acc || {}) };
  if (chunk.timings) {
    next.timings = { ...next.timings, ...chunk.timings };
    const derived = statsFromLlamaTimings(next.timings);
    if (derived) next.stats = { ...next.stats, ...derived };
  } else if (deltaHasGeneratedText(chunk)) {
    const prev = Number(next.timings?.predicted_n) || 0;
    next.timings = { ...next.timings, predicted_n: prev + 1 };
  }
  if (chunk.prompt_progress) next.prompt_progress = chunk.prompt_progress;
  if (chunk.minnow_cli) next.minnow_cli = chunk.minnow_cli;
  if (deltaHasReasoning(chunk)) next.streamed_reasoning = true;
  if (chunk.stats) next.stats = { ...next.stats, ...chunk.stats };
  if (chunk.usage) next.usage = { ...next.usage, ...chunk.usage };
  if (chunk.model_info) next.model_info = { ...next.model_info, ...chunk.model_info };
  if (chunk.model) next.model = chunk.model;
  const finish = chunk.choices?.[0]?.finish_reason;
  if (finish) next.finish_reason = finish;
  const streamError = extractStreamErrorMessage(chunk);
  if (streamError) next.error = streamError;
  // Prefer real usage fields; fill gaps from llama timings when the provider omitted them.
  if (next.timings) {
    const filled = fillUsageFromLlamaTimings(next.usage, next.timings);
    if (
      filled.prompt_tokens != null ||
      filled.completion_tokens != null ||
      filled.total_tokens != null
    ) {
      next.usage = filled;
    }
  } else if (next.usage) {
    next.usage = normalizeUsageTotals(next.usage);
  }
  return next;
}

/** True when this chunk carried reasoning text, so its tokens are in the window. */
function deltaHasReasoning(chunk: ChatCompletionChunk): boolean {
  const delta = chunk.choices?.[0]?.delta;
  if (!delta || typeof delta !== 'object') return false;
  const reasoning = delta.reasoning ?? delta.reasoning_content;
  return typeof reasoning === 'string' && reasoning.length > 0;
}

/** True when this chunk added assistant prose or reasoning (one mlx-lm token). */
function deltaHasGeneratedText(chunk: ChatCompletionChunk): boolean {
  const delta = chunk.choices?.[0]?.delta;
  if (!delta || typeof delta !== 'object') return false;
  const content = delta.content;
  const reasoning = delta.reasoning ?? delta.reasoning_content;
  if (typeof content === 'string' && content.length > 0) return true;
  if (typeof reasoning === 'string' && reasoning.length > 0) return true;
  return false;
}

// ── Fallback ─────────────────────────────────────────────────────────────────

/** Non-streaming fallback when SSE yields no assistant text. */
export async function tryNonStreamingFallback(
  body: ChatCompletionBody,
  signal: AbortSignal,
  chatProviderId?: string,
): Promise<ChatCompletionChunk> {
  const provider = await getActiveProvider(chatProviderId);
  return completeNonStreamingViaGenerations(provider, body, signal);
}
