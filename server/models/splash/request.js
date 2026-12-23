/**
 * What Splash needs changed in a completion request.
 *
 * Splash answers 400 for a parameter it knows and cannot honour, but ignores one
 * it has never heard of. So every llama.cpp spelling Minnow uses is translated
 * here, and a parameter that would change the answer if it were lost is refused.
 */

import crypto from 'node:crypto';

/** Sampling and grammar fields of other local servers that Splash would ignore. */
const WOULD_BE_IGNORED = [
  'grammar', 'json_schema', 'guided_json', 'guided_regex', 'guided_grammar', 'typical_p', 'tfs_z', 'top_a',
  'mirostat', 'mirostat_tau', 'mirostat_eta', 'xtc_probability', 'xtc_threshold', 'dry_multiplier',
  'dynatemp_range', 'repeat_last_n', 'n_probs', 'samplers',
];
const MAX_STOPS = 4;

const isSet = (value) => value !== undefined && value !== null && value !== 0 && value !== '' && value !== false;

/**
 * @param {Record<string, any>} body Already sanitized for a local template runtime.
 * @param {{ prefixCache?: 'shared' | 'chat' | 'off', chatId?: string | null, background?: boolean }} context
 * @returns {Record<string, any>}
 */
export function toSplashCompletionBody(body, context = {}) {
  const next = { ...body };
  const lost = WOULD_BE_IGNORED.filter((name) => isSet(next[name]));
  if (lost.length) {
    throw new Error(`Splash does not support ${lost.join(', ')}. Remove the setting, or run this model with llama.cpp.`);
  }

  if (typeof next.thinking_budget_tokens === 'number') {
    // Zero is how llama.cpp is told not to think. Splash takes that as an effort.
    if (next.thinking_budget_tokens > 0) next.thinking_token_budget = next.thinking_budget_tokens;
    else next.reasoning_effort = 'none';
  }
  delete next.thinking_budget_tokens;
  if (next.thinking?.type === 'disabled') next.reasoning_effort = 'none';
  if (typeof next.reasoning?.effort === 'string') next.reasoning_effort ??= next.reasoning.effort;
  if (next.reasoning_effort === 'off') next.reasoning_effort = 'none';
  delete next.thinking;
  delete next.reasoning;

  // One switch only: Splash refuses a request whose enable_thinking disagrees with itself.
  const kwargs = next.chat_template_kwargs && typeof next.chat_template_kwargs === 'object' ? { ...next.chat_template_kwargs } : {};
  const enable = next.enable_thinking ?? kwargs.enable_thinking;
  if (enable === false) next.reasoning_effort = 'none';
  if (typeof kwargs.reasoning_effort === 'string' && next.reasoning_effort === undefined) next.reasoning_effort = kwargs.reasoning_effort;
  delete next.enable_thinking;
  delete kwargs.enable_thinking;
  delete kwargs.reasoning_effort;
  if (typeof kwargs.preserve_thinking === 'boolean') {
    next.preserve_thinking ??= kwargs.preserve_thinking;
    delete kwargs.preserve_thinking;
  }
  if (Object.keys(kwargs).length) next.chat_template_kwargs = kwargs;
  else delete next.chat_template_kwargs;

  if (isSet(next.repeat_penalty)) next.repetition_penalty ??= next.repeat_penalty;
  delete next.repeat_penalty;
  if (Array.isArray(next.stop) && next.stop.length > MAX_STOPS) {
    throw new Error(`Splash takes up to ${MAX_STOPS} stop sequences. This request has ${next.stop.length}.`);
  }
  delete next.timings_per_token;
  delete next.cache_prompt;
  if (next.stream === true) next.return_progress = true;

  // A chat goes ahead of titles and summaries that wait for the same model.
  next.priority = context.background ? 'background' : 'foreground';

  // Isolate chats unless their owner explicitly opted into cross-chat reuse.
  const policy = context.prefixCache ?? 'chat';
  if (policy === 'chat' && context.chatId) {
    next.cache_salt = crypto.createHash('sha256').update(`minnow-chat:${context.chatId}`).digest('hex').slice(0, 32);
  } else if (policy === 'off' || policy === 'chat') {
    next.cache_salt = crypto.randomUUID();
  }
  return next;
}
