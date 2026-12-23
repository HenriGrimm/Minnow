/**
 * Splash's `/status` as the telemetry every Minnow surface already reads.
 *
 * Counts are the engine's own. Generated tokens are committed tokens, so drafts
 * the model rejected are never counted. Memory is the engine process's physical
 * footprint as macOS charges it, not the Python server's resident size.
 */

const REQUEST_TIMEOUT_MS = 1_500;

const count = (value) => (Number.isFinite(Number(value)) && value !== null && Number(value) >= 0 ? Number(value) : null);
const positive = (value) => (count(value) > 0 ? Number(value) : null);

/**
 * @param {string} baseUrl
 * @param {typeof fetch} [request]
 */
export async function fetchSplashStatus(baseUrl, request = fetch) {
  const res = await request(`${baseUrl}/status`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`Splash status HTTP ${res.status}`);
  return res.json();
}

/** Tokens per second between two samples of a counter that belongs to one request. */
function rateOf(previous, id, key, value, now) {
  const before = previous?.get(id);
  if (!before || value <= before[key] || now <= before.at) return before?.[`${key}Rate`] ?? null;
  return ((value - before[key]) / (now - before.at)) * 1000;
}

/**
 * @param {any} status `/status` body
 * @param {{ samples: Map<number, any>, last: any, finished: number }} tracker Carried between polls.
 * @param {number} [now]
 */
export function splashActivity(status, tracker, now = Date.now()) {
  const contextSize = positive(status.maximum_context_tokens);
  const lanes = Math.max(1, count(status.memory_plan?.budget?.concurrent_requests) ?? 1);
  const active = Array.isArray(status.active_requests) ? status.active_requests : [];
  const samples = new Map();
  const running = [];
  let queued = 0;

  for (const request of active) {
    const id = count(request.id) ?? 0;
    const prompt = count(request.prompt_tokens) ?? 0;
    const processed = count(request.prompt_processed) ?? 0;
    const output = count(request.generated_tokens) ?? 0;
    if (request.phase === 'queued' || request.phase === 'waiting_resources' || request.phase === 'waiting_prefix') {
      queued += 1;
      continue;
    }
    const sample = { at: now, processed, output };
    // The first step of `prompt_processed` is the cached prefix, which took no time to read.
    sample.processedRate = tracker.samples.get(id)?.processed > 0 ? rateOf(tracker.samples, id, 'processed', processed, now) : null;
    sample.outputRate = rateOf(tracker.samples, id, 'output', output, now);
    samples.set(id, sample);
    const generating = request.phase === 'decode' || request.phase === 'waiting_mask';
    running.push({
      id: running.length, taskId: id, state: generating ? 'generating' : 'prompt',
      promptProcessed: processed, promptTotal: prompt || null, promptCached: 0, decoded: output, remaining: null,
      tokensPerSecond: generating ? sample.outputRate : null,
      promptTokensPerSecond: generating ? null : sample.processedRate,
      contextSize, contextUsed: processed + output,
    });
  }
  tracker.samples = samples;
  while (running.length < lanes) {
    // One lane keeps showing how full its last conversation was.
    const last = lanes === 1 ? tracker.last : null;
    running.push({
      id: running.length, taskId: null, state: 'idle', promptProcessed: 0, promptCached: 0, decoded: 0, remaining: null,
      tokensPerSecond: null, promptTokensPerSecond: null, contextSize,
      contextUsed: last ? last.promptTokens + last.cachedTokens + last.outputTokens : null,
    });
  }

  const metrics = status.metrics ?? {};
  const cache = status.cache ?? {};
  const promptTokens = count(cache.prompt_tokens) ?? 0;
  const cachedTokens = count(cache.reused_tokens) ?? 0;
  const footprint = positive(status.memory_governor?.host_telemetry?.phys_footprint_bytes);
  const experts = status.streamed_experts;
  return {
    updatedAt: now,
    available: true,
    stale: status.transport?.status_stale === true,
    queued: Math.max(queued, count(status.admission?.waiting) ?? 0),
    slots: running,
    totals: {
      promptTokens: count(metrics.prefill_input_tokens) ?? 0,
      promptSeconds: (count(metrics.prefill_wall_ms) ?? 0) / 1000,
      generatedTokens: count(metrics.decode_output_tokens) ?? 0,
      generatedSeconds: (count(metrics.decode_cycle_ms ?? metrics.decode_wall_ms) ?? 0) / 1000,
      draftTokens: count(metrics.drafted_tokens) ?? 0,
      acceptedTokens: count(metrics.accepted_draft_tokens) ?? 0,
    },
    cacheTotals: promptTokens > 0
      ? { source: 'runtime', promptTokens, cachedTokens: Math.min(cachedTokens, promptTokens), requests: count(status.requests?.completed) }
      : null,
    lastRequest: tracker.last,
    engine: {
      footprintBytes: footprint,
      memoryLimitBytes: positive(status.memory_governor?.limit_bytes),
      memoryPressure: String(status.memory_pressure ?? 'normal'),
      thermalState: String(status.thermal_state ?? 'nominal'),
      firstTokenMs: positive(metrics.ttft_ms?.p50),
      weightsReleased: status.weights?.released === true,
      recovering: status.transport?.recovering === true,
      restarts: count(status.transport?.restarts) ?? 0,
      expertStreaming: experts
        ? {
            residentExperts: count(experts.resident) ?? 0,
            totalExperts: count(experts.experts) ?? 0,
            storeBytes: positive(experts.arena_bytes),
            decodeHitRate: count(experts.decode?.routed) ? count(experts.decode.hit_rate) : null,
            readBytes: (count(experts.prefill?.read_bytes) ?? 0) + (count(experts.decode?.read_bytes) ?? 0),
          }
        : null,
    },
  };
}

/**
 * Measure time until the first real delta, including admission and prefill. A progress
 * event or assistant role is not a token. Never modify the SSE going to the caller.
 */
export function observeSplashStream(onTimings, now = () => performance.now()) {
  const started = now();
  let firstTokenMs = null;
  let tail = '';
  const decoder = new TextDecoder();
  return (chunk) => {
    const lines = (tail + decoder.decode(chunk, { stream: true })).split('\n');
    tail = lines.pop().slice(-65_536);
    for (const line of lines) {
      if (!line.startsWith('data:') || (firstTokenMs != null && !line.includes('"timings"'))) continue;
      let event;
      try { event = JSON.parse(line.slice(5)); } catch { continue; }
      const delta = event.choices?.[0]?.delta;
      if (firstTokenMs == null && (delta?.content || delta?.reasoning_content || delta?.tool_calls?.length)) {
        firstTokenMs = now() - started;
      }
      if (event.timings) onTimings({ ...event.timings, firstTokenMs });
    }
  };
}

/**
 * The last finished request, from the timings Splash sends with it. Exact, unlike polled deltas.
 * @param {any} timings `timings` of a completion's last chunk
 * @param {number} [now]
 */
export function splashLastRequest(timings, now = Date.now()) {
  if (!timings || typeof timings !== 'object') return null;
  const total = count(timings.prompt_n);
  const cached = count(timings.cache_n) ?? 0;
  if (total == null) return null;
  return {
    slot: 0,
    promptTokens: Math.max(0, total - cached),
    cachedTokens: cached,
    outputTokens: count(timings.predicted_n) ?? 0,
    promptTokS: positive(timings.prompt_per_second),
    decodeTokS: positive(timings.predicted_per_second),
    firstTokenMs: positive(timings.firstTokenMs),
    draftTokens: count(timings.draft_n) ?? 0,
    acceptedTokens: count(timings.draft_n_accepted) ?? 0,
    finishedAt: now,
  };
}
