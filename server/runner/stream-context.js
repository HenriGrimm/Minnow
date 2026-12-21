const count = value => Number.isFinite(value) && value >= 0 ? value : null;

/** A snapshot, never a delta. Keep display estimates out of provider usage and billing. */
export function streamContextUsage(prompt, { usage, runtime }) {
  const native = runtime?.minnow_cli?.context;
  if (count(native?.used) > 0) {
    return { ...prompt, used: native.used, isEstimate: false,
      ...(count(native.limit) > 0 ? { limit: native.limit } : {}) };
  }
  // Some CLI handoffs cover several requests. Their billed total isn't a window.
  const request = usage?.last_request_usage === undefined ? usage : usage.last_request_usage;
  const input = count(request?.prompt_tokens);
  const output = count(request?.completion_tokens) ?? count(runtime?.mtplx_progress?.completion_tokens)
    ?? count(runtime?.timings?.predicted_n);
  const progress = runtime?.prompt_progress;
  const total = count(progress?.total);
  const estimatedOutput = count(runtime?.output_tokens_estimate) ?? 0;
  if (total && !output && !estimatedOutput && count(progress.processed) != null) {
    // llama.cpp includes the cached prefix in processed. Don't add it twice.
    return { ...prompt, used: Math.min(total, Math.max(progress.processed, count(progress.cache) ?? 0)), isEstimate: false };
  }
  if (input == null && output == null && count(request?.total_tokens) > 0) {
    return { ...prompt, used: request.total_tokens, isEstimate: false };
  }
  if (input != null && count(request?.completion_tokens) != null && count(request.total_tokens) != null) {
    return { ...prompt, used: request.total_tokens, isEstimate: false };
  }
  const base = input ?? total;
  return { ...prompt, used: (base ?? prompt.used) + (output ?? estimatedOutput),
    isEstimate: base == null || output == null };
}
