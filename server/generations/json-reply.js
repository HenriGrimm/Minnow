/**
 * Some proxies ignore `stream: true` and answer with one plain JSON body. Every
 * consumer of a generation parses SSE, so a raw JSON reply reads as zero events
 * ("the stream ended early") and the real reply or error is lost. The relay
 * classifies the body by its first byte and re-encodes a JSON completion as SSE.
 */

import { parseCompletionResponseBody } from '../runner/sse-parse.js';

/**
 * What a reply body is, judged by its first non-whitespace byte. SSE lines open
 * with `data:`, `event:`, `id:`, `retry:` or a `:` comment; JSON with `{` or `[`.
 * @param {Buffer} buf
 * @returns {'json' | 'sse' | 'unknown'} `unknown` while only whitespace has arrived
 */
export function sniffReplyBody(buf) {
  let i = 0;
  // A UTF-8 byte-order mark is not content.
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) i = 3;
  for (; i < buf.length; i += 1) {
    const byte = buf[i];
    if (byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d) continue;
    return byte === 0x7b || byte === 0x5b ? 'json' : 'sse';
  }
  return 'unknown';
}

/**
 * The status an error body names, when it names a plausible HTTP one.
 * @param {Record<string, unknown>} record
 * @returns {number | null}
 */
function errorStatus(record) {
  const error = record.error && typeof record.error === 'object'
    ? /** @type {Record<string, unknown>} */ (record.error)
    : {};
  for (const value of [error.code, error.status, record.code, record.status]) {
    const status = typeof value === 'string' && /^\d{3}$/.test(value.trim()) ? Number(value) : value;
    if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599) return status;
  }
  return null;
}

/**
 * An error body instead of a completion: `{ "error": ... }`, or a bare
 * `{ "message" | "detail" }` with no choices.
 * @param {unknown} parsed
 * @returns {{ status: number | null } | null}
 */
export function jsonReplyError(parsed) {
  const record = Array.isArray(parsed) ? parsed.at(-1) : parsed;
  if (!record || typeof record !== 'object') return null;
  const row = /** @type {Record<string, unknown>} */ (record);
  if (Array.isArray(row.choices) && row.choices.length > 0) return null;
  const hasError = (row.error !== undefined && row.error !== null && row.error !== false)
    || typeof row.message === 'string' || row.detail !== undefined;
  return hasError ? { status: errorStatus(row) } : null;
}

/**
 * One streaming chunk carrying a whole non-streaming completion, then `[DONE]`.
 * @param {Record<string, any>} completion
 * @returns {string | null} SSE text, or null when the completion has no choice
 */
export function completionToSse(completion) {
  const choice = completion?.choices?.[0];
  if (!choice || typeof choice !== 'object') return null;
  const message = choice.message && typeof choice.message === 'object' ? choice.message : choice.delta ?? {};
  /** @type {Record<string, unknown>} */
  const delta = { role: 'assistant' };
  for (const [key, value] of Object.entries(message)) {
    if (key === 'role' || key === 'tool_calls' || value === null || value === undefined) continue;
    delta[key] = value;
  }
  if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
    // Streaming tool calls merge by index, and their arguments are text.
    delta.tool_calls = message.tool_calls.map((call, index) => ({
      index,
      id: call?.id,
      type: call?.type ?? 'function',
      function: {
        name: call?.function?.name ?? '',
        arguments: typeof call?.function?.arguments === 'string'
          ? call.function.arguments
          : JSON.stringify(call?.function?.arguments ?? {}),
      },
    }));
  }
  const chunk = {
    ...completion,
    object: 'chat.completion.chunk',
    choices: [{ index: 0, delta, finish_reason: choice.finish_reason ?? null }],
  };
  return `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`;
}

/**
 * Read a JSON reply to a streaming request.
 * @param {string} text
 * @returns {{ kind: 'error', status: number | null } | { kind: 'completion', sse: string } | { kind: 'invalid', message: string }}
 */
export function readJsonReply(text) {
  let parsed;
  try { parsed = JSON.parse(text.trim()); } catch { parsed = undefined; }
  const failure = parsed === undefined ? null : jsonReplyError(parsed);
  if (failure) return { kind: 'error', status: failure.status };
  let completion;
  try {
    completion = parseCompletionResponseBody(text);
  } catch (err) {
    return { kind: 'invalid', message: err instanceof Error ? err.message : String(err) };
  }
  const sse = completionToSse(completion);
  if (!sse) {
    return { kind: 'invalid', message: 'Provider returned a JSON reply with no completion choices' };
  }
  return { kind: 'completion', sse };
}
