import { mergeStreamUsage, statsFromLlamaTimings } from './response-meta.js';
export { fillUsageFromLlamaTimings, statsFromLlamaTimings } from './response-meta.js';
import { streamDeltaContentToText } from './message-content.js';

/** @param {{ error?: unknown, choices?: Array<{ finish_reason?: string, delta?: { content?: unknown, tool_calls?: unknown[] }, message?: { content?: unknown } }> }} chunk */
export function extractStreamErrorMessage(chunk) {
  const raw = chunk.error;
  if (typeof raw === 'string' && raw.trim()) {
    return raw.trim();
  }
  if (raw && typeof raw === 'object') {
    const message = /** @type {{ message?: unknown }} */ (raw).message;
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
export function extractStreamDelta(chunk) {
  const choice = chunk.choices?.[0];
  if (!choice) return '';
  const fromDelta = streamDeltaContentToText(choice.delta?.content);
  if (fromDelta) return fromDelta;
  return streamDeltaContentToText(choice.message?.content);
}

/** Merge streaming `tool_calls` fragments into an accumulator keyed by `index`. */
export function mergeToolCallDelta(acc, chunk) {
  const deltas = chunk.choices?.[0]?.delta?.tool_calls;
  if (!deltas?.length) return acc;

  const next = { ...acc };
  for (const d of deltas) {
    const idx = d.index;
    const existing = next[idx] || { type: 'function', function: { name: '', arguments: '' } };
    const merged = {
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
        ...merged.function,
        name: (merged.function?.name || '') + d.function.name,
      };
    }
    if (d.function?.arguments) {
      merged.function = {
        ...merged.function,
        arguments: (merged.function?.arguments || '') + d.function.arguments,
      };
    }
    next[idx] = merged;
  }
  return next;
}

/** Turn a streaming accumulator into complete `tool_calls` rows (sorted by index). */
export function finalizeToolCalls(acc) {
  return Object.keys(acc)
    .map((k) => Number(k))
    .filter((idx) => Number.isFinite(idx))
    .sort((a, b) => a - b)
    .map((idx) => {
      const partial = acc[idx];
      return {
        id: partial?.id || `call_${idx}`,
        type: 'function',
        function: {
          name: partial?.function?.name || '',
          arguments: partial?.function?.arguments || '',
        },
      };
    })
    .filter((tc) => Boolean(tc.function.name));
}

/** Plain message content from a non-streaming completion. */
export function extractMessageText(message) {
  if (!message?.content) return '';
  if (typeof message.content === 'string') return message.content;
  return streamDeltaContentToText(message.content);
}

/**
 * Assistant text from a completion message: prose content, structured parsed JSON, or refusal.
 */
export function extractAssistantCompletionText(message) {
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

/** Merge stats, usage, model_info, and finish_reason from successive chunks. */
export function mergeStreamMeta(acc, chunk) {
  if (chunk.minnow_cli) acc = { ...(acc ?? {}), minnow_cli: chunk.minnow_cli };
  const next = { ...(acc || {}) };
  if (chunk.timings) {
    next.timings = { ...next.timings, ...chunk.timings };
    const derived = statsFromLlamaTimings(next.timings);
    if (derived) next.stats = { ...next.stats, ...derived };
  }
  if (chunk.prompt_progress) next.prompt_progress = chunk.prompt_progress;
  if (chunk.mtplx_progress && typeof chunk.mtplx_progress === 'object' && !Array.isArray(chunk.mtplx_progress)) {
    next.mtplx_progress = { ...next.mtplx_progress, ...chunk.mtplx_progress };
  }
  if (chunk.stats) next.stats = { ...next.stats, ...chunk.stats };
  mergeStreamUsage(next, chunk.usage);
  if (chunk.model_info) next.model_info = { ...next.model_info, ...chunk.model_info };
  if (chunk.model) next.model = chunk.model;
  const finish = chunk.choices?.[0]?.finish_reason;
  if (finish) next.finish_reason = finish;
  const streamError = extractStreamErrorMessage(chunk);
  if (streamError) next.error = streamError;
  return next;
}
