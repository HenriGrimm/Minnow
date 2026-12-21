import { readMtplxActivity } from './mtplx-activity.js';
import { llamaServerFetch } from '../generations/upstream-fetch.js';
const BUSY_INTERVAL_MS = 400;
const IDLE_INTERVAL_MS = 2_500;
const REQUEST_TIMEOUT_MS = 1_500;
const STALE_AFTER_MS = 10_000;

/**
 * @typedef {object} ServeActivitySlot
 * @property {number} id
 * @property {number | null} taskId
 * @property {'idle' | 'prompt' | 'generating'} state
 * @property {number} promptProcessed
 * @property {number} promptCached
 * @property {number} decoded
 * @property {number | null} remaining
 * @property {number | null} tokensPerSecond
 * @property {number | null} promptTokensPerSecond
 * @property {number | null} contextSize Per-slot context (`n_ctx`).
 * @property {number | null} contextUsed Tokens the slot holds in its KV cache, idle slots included.
 */

/**
 * Cumulative `/metrics` counters since the runtime loaded (`--metrics`).
 * @typedef {object} ServeTotals
 * @property {number} promptTokens Prompt tokens evaluated (cached prefixes excluded).
 * @property {number} promptSeconds
 * @property {number} generatedTokens
 * @property {number} generatedSeconds
 * @property {number} draftTokens Speculative tokens drafted; 0 without speculative decoding.
 * @property {number} acceptedTokens Drafted tokens the model accepted.
 */

/**
 * The most recent request a slot finished. Token counts are exact (an idle slot keeps
 * its last task's figures); rates come from `/metrics` deltas when the request ran
 * alone, else from consecutive `/slots` samples, else null.
 * @typedef {object} ServeLastRequest
 * @property {number} slot
 * @property {number | null} promptTokens Evaluated prompt tokens, when reported.
 * @property {number | null} cachedTokens Prompt prefix reused from the cache, when reported.
 * @property {number} outputTokens
 * @property {number | null} promptTokS
 * @property {number | null} decodeTokS
 * @property {number} finishedAt
 */

/**
 * @typedef {{ promptTokens: number, cachedTokens: number, requests: number | null, source: 'runtime' | 'sampled' }} CacheTotals
 * Prompt tokens include the cached prefix. Some runtimes report tokens without a request count.
 */

/**
 * @typedef {object} ServeActivity
 * @property {string} serveId
 * @property {string} modelLabel
 * @property {string | null} libraryId
 * @property {number} updatedAt
 * @property {boolean} available
 * @property {boolean} stale
 * @property {number} queued
 * @property {ServeActivitySlot[]} slots
 * @property {ServeTotals | null} [totals]
 * @property {CacheTotals | null} [cacheTotals]
 * @property {ServeLastRequest | null} [lastRequest]
 */

/**
 * @typedef {object} RequestWatch
 * @property {number | null} taskId
 * @property {ServeTotals | null} before Counters from the poll before the task was first seen.
 * @property {boolean} solo No other slot was busy while it ran.
 * @property {{ at: number, n: number } | null} promptFirst
 * @property {{ at: number, n: number } | null} promptLast
 * @property {{ at: number, n: number } | null} genFirst
 * @property {{ at: number, n: number } | null} genLast
 * @property {{ processed: number | null, cached: number | null, decoded: number }} counts
 */

/**
 * @typedef {object} RequestTracker
 * @property {Map<number, RequestWatch>} watches
 * @property {Map<number, number>} summarised Last task id summarised per slot.
 * @property {ServeLastRequest | null} last
 * @property {CacheTotals | null} cacheTotals
 * @property {number} [busyBefore] Busy slots at the previous poll.
 */

/** @type {Map<string, { timer: NodeJS.Timeout | null, stopped: boolean, last: ServeActivity | null, prev: Map<number, { taskId: number | null, decoded: number, promptProcessed: number, at: number }>, tracker: RequestTracker, totals: ServeTotals | null }>} */
const pollers = new Map();

/** @type {Set<(activity: ServeActivity) => void>} */
const listeners = new Set();

/** @type {typeof fetch} */
let fetchImpl = null;

export function setServeActivityFetchForTests(fn) {
  fetchImpl = fn ?? null;
}

export function resetServeActivityFetchForTests() {
  fetchImpl = null;
}

/**
 * @param {(activity: ServeActivity) => void} listener
 * @returns {() => void}
 */
export function subscribeServeActivity(listener) {
  listeners.add(listener);
  for (const entry of pollers.values()) {
    if (entry.last) {
      try {
        listener(entry.last);
      } catch {
      }
    }
  }
  return () => listeners.delete(listener);
}

/** @param {ServeActivity} activity */
function publish(activity) {
  for (const listener of listeners) {
    try {
      listener(activity);
    } catch {
    }
  }
}

/** @param {unknown} value */
function asInt(value) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : 0;
}

// A missing slot counter is different from a measured cache miss.
function tokenCount(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/**
 * @param {unknown} raw
 * @param {Map<number, { taskId: number | null, decoded: number, at: number }>} prev
 * @param {number} now
 * @returns {ServeActivitySlot[]}
 */
export function normalizeSlots(raw, prev, now) {
  if (!Array.isArray(raw)) return [];
  /** @type {ServeActivitySlot[]} */
  const slots = [];

  for (const entry of raw) {
    if (!entry || typeof entry !== 'object') continue;
    const id = asInt(entry.id);
    const busy = entry.is_processing === true;
    const taskId = entry.id_task == null ? null : asInt(entry.id_task);
    const nextToken = Array.isArray(entry.next_token) ? entry.next_token[0] : null;
    const remaining = nextToken && nextToken.n_remain != null ? asInt(nextToken.n_remain) : null;

    const generating = busy && remaining != null && remaining > 0;
    const decoded = generating && nextToken ? asInt(nextToken.n_decoded) : 0;

    const promptProcessed = busy ? asInt(entry.n_prompt_tokens_processed) : 0;
    const promptCached = busy ? asInt(entry.n_prompt_tokens_cache) : 0;
    const contextSize = asInt(entry.n_ctx) > 0 ? asInt(entry.n_ctx) : null;
    // `n_prompt_tokens` is the slot's cached sequence. While busy, count the
    // request's own figures too, in case a build appends output elsewhere.
    const held = asInt(entry.n_prompt_tokens);
    const contextUsed = busy ? Math.max(held, promptProcessed + promptCached + decoded) : held;
    const before = prev.get(id);
    const sameTask = Boolean(before) && before.taskId === taskId;
    const deltaMs = before ? now - before.at : 0;
    let tokensPerSecond = null;
    if (generating && sameTask && decoded > before.decoded && deltaMs > 0) {
      tokensPerSecond = ((decoded - before.decoded) / deltaMs) * 1000;
    }
    let promptTokensPerSecond = null;
    if (busy && !generating && sameTask && promptProcessed > before.promptProcessed && deltaMs > 0) {
      promptTokensPerSecond = ((promptProcessed - before.promptProcessed) / deltaMs) * 1000;
    }

    slots.push({
      id,
      taskId,
      state: !busy ? 'idle' : generating ? 'generating' : 'prompt',
      promptProcessed,
      promptCached,
      decoded,
      remaining: generating ? remaining : null,
      tokensPerSecond,
      promptTokensPerSecond,
      contextSize,
      contextUsed: contextSize ? Math.min(contextUsed, contextSize) : contextUsed,
    });

    prev.set(id, { taskId, decoded, promptProcessed, at: now });
  }

  return slots;
}

/**
 * @param {unknown} text
 * @returns {number}
 */
export function parseLlamaCppDeferred(text) {
  const n = parseLlamaCppMetrics(text).get('requests_deferred');
  return n == null ? 0 : Math.max(0, Math.trunc(n));
}

/**
 * First sample of each `llamacpp:*` series, keyed without the prefix. Labelled
 * per-position series repeat a name; only the first is kept.
 * @param {unknown} text
 * @returns {Map<string, number>}
 */
export function parseLlamaCppMetrics(text) {
  /** @type {Map<string, number>} */
  const out = new Map();
  if (typeof text !== 'string' || !text) return out;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const match = line.match(/^llamacpp(?::|_)([a-z0-9_]+)(?:\{[^}]*\})?\s+(-?[0-9.]+(?:e[+-]?[0-9]+)?)\b/i);
    if (!match || out.has(match[1])) continue;
    const n = Number(match[2]);
    if (Number.isFinite(n)) out.set(match[1], n);
  }
  return out;
}

/**
 * Cumulative counters, or null when the runtime has no `/metrics` (no `--metrics`).
 * @param {Map<string, number>} metrics
 * @returns {ServeTotals | null}
 */
export function totalsFromMetrics(metrics) {
  if (!metrics.has('prompt_tokens_total') && !metrics.has('tokens_predicted_total')) return null;
  const read = (name) => Math.max(0, metrics.get(name) ?? 0);
  return {
    promptTokens: read('prompt_tokens_total'),
    promptSeconds: read('prompt_seconds_total'),
    generatedTokens: read('tokens_predicted_total'),
    generatedSeconds: read('tokens_predicted_seconds_total'),
    draftTokens: read('spec_decode_num_draft_tokens_total'),
    acceptedTokens: read('spec_decode_num_accepted_tokens_total'),
  };
}

/** @returns {RequestTracker} */
export function createRequestTracker() {
  return { watches: new Map(), summarised: new Map(), last: null, cacheTotals: null };
}

/**
 * llama.cpp reports cumulative tokens but no completion count. Count its normal
 * per-task timing lines, keeping only a bounded fragment across output chunks.
 * Never derive token totals from logs or retain prompts.
 */
export function createLlamaRequestCounter() {
  const fragments = { stdout: '', stderr: '' };
  const lastTask = new Map();
  let requests = 0;
  let evaluated = 0;
  return {
    observe({ type, text }) {
      if ((type !== 'stdout' && type !== 'stderr') || typeof text !== 'string') return;
      const lines = (fragments[type] + text).split('\n');
      fragments[type] = lines.pop().slice(-512);
      for (const line of lines) {
        if (!line.includes('prompt eval time')) continue;
        const match = /\bslot\s+print_timing[s]?:\s+id\s+(\d+)\s*\|\s*task\s+(\d+)\s*\|\s*prompt eval time\s*=\s*[\d.]+ ms\s*\/\s*(\d+) tokens/.exec(line);
        if (!match || lastTask.get(match[1]) === match[2]) continue;
        lastTask.set(match[1], match[2]);
        evaluated += Number(match[3]);
        requests++;
      }
    },
    // Hide the count if a log line is missing or a prompt is still in progress.
    countFor(processed) {
      return requests > 0 && evaluated === processed ? requests : null;
    },
  };
}

/** Use both counters from one scrape. Cached prefixes are excluded from prompt_tokens_total. */
export function llamaCacheTotals(metrics, counter) {
  const processed = tokenCount(metrics?.get('prompt_tokens_total'));
  const cached = tokenCount(metrics?.get('prompt_tokens_cached_total'));
  if (processed == null || cached == null) return null;
  return {
    source: 'runtime',
    promptTokens: processed + cached,
    cachedTokens: cached,
    requests: counter?.countFor(processed) ?? null,
  };
}

/** Keep published snapshots immutable and both sides of the ratio on the same requests. */
function addCacheCounts(totals, prompt, cached) {
  if (tokenCount(prompt) == null || !prompt || tokenCount(cached) == null || cached > prompt) return totals;
  return {
    source: 'sampled',
    promptTokens: (totals?.promptTokens ?? 0) + prompt,
    cachedTokens: (totals?.cachedTokens ?? 0) + cached,
    requests: (totals?.requests ?? 0) + 1,
  };
}

/** MTPLX returns a rolling history, oldest first, including latest. */
export function mtplxCacheTotals(current, previous) {
  // MTPLX lifetime prompts already include hits. The recent window is bounded.
  const prompt = tokenCount(current.lifetime?.prompt_tokens_total);
  const cached = tokenCount(current.lifetime?.cached_tokens_total);
  if (prompt != null && cached != null && cached <= prompt) {
    return { source: 'runtime', promptTokens: prompt, cachedTokens: cached, requests: tokenCount(current.lifetime.requests_total) };
  }
  const completed = tokenCount(current.requestsCompleted);
  const before = tokenCount(previous?.mtplx?.requestsCompleted);
  const reset = completed != null && before != null && completed < before;
  let totals = reset ? null : previous?.cacheTotals ?? null;
  if (totals?.source === 'runtime') return totals;
  const rows = Array.isArray(current.recent) && current.recent.length
    ? current.recent : current.latest ? [current.latest] : [];
  if (!rows.length) return totals;

  // Health and metrics can describe different instants. Prefer the overlap in
  // request IDs, falling back to the completion counter for older runtimes.
  const prior = reset ? null : previous?.mtplx;
  const lastId = prior?.latest?.request_id ?? prior?.recent?.at(-1)?.request_id;
  let start = 0;
  if (rows.every((row) => row?.request_id != null) && (lastId != null || !totals)) {
    if (lastId != null) start = rows.findLastIndex((row) => row.request_id === lastId) + 1;
  } else {
    if (completed == null || (totals && before == null)) return totals;
    const added = completed - (reset ? 0 : before ?? 0);
    start = Math.max(0, rows.length - added);
  }
  for (const row of rows.slice(start)) {
    totals = addCacheCounts(totals, row?.prompt_tokens, row?.cached_tokens);
  }
  return totals;
}

/** @param {number} tokens @param {number} seconds */
function rate(tokens, seconds) {
  return tokens > 0 && seconds > 0 ? tokens / seconds : null;
}

/** @param {{ at: number, n: number } | null} first @param {{ at: number, n: number } | null} last */
function sampledRate(first, last) {
  if (!first || !last || last.at <= first.at || last.n <= first.n) return null;
  return ((last.n - first.n) / (last.at - first.at)) * 1000;
}

/**
 * Follow each slot's task so the one that just finished can be summarised.
 *
 * `before` is the previous poll's counters: the task was not running then, so the
 * delta to the counters after it finished is exactly its own work — provided no
 * other slot was busy meanwhile.
 *
 * @param {unknown} raw `/slots` body
 * @param {RequestTracker} tracker
 * @param {number} now
 * @param {ServeTotals | null} before Counters from the previous poll.
 * @param {ServeTotals | null} after Counters from this poll.
 * @returns {ServeLastRequest | null}
 */
export function observeRequests(raw, tracker, now, before, after) {
  if (!Array.isArray(raw)) return tracker.last;
  const entries = raw.filter((entry) => entry && typeof entry === 'object');
  const busyCount = entries.filter((entry) => entry.is_processing === true).length;

  const busyBefore = tracker.busyBefore ?? 0;
  tracker.busyBefore = busyCount;

  const finish = (slot, counts, watch, promptComplete = true) => {
    if (promptComplete && counts.processed != null && counts.cached != null) {
      tracker.cacheTotals = addCacheCounts(tracker.cacheTotals, counts.processed + counts.cached, counts.cached);
    }
    const solo = (watch ? watch.solo : busyCount === 0 && busyBefore === 0) &&
      Boolean(watch ? watch.before : before) && Boolean(after);
    const start = watch ? watch.before : before;
    const exact = solo && start && after
      ? {
          prompt: rate(after.promptTokens - start.promptTokens, after.promptSeconds - start.promptSeconds),
          decode: rate(after.generatedTokens - start.generatedTokens, after.generatedSeconds - start.generatedSeconds),
        }
      : null;
    tracker.last = {
      slot,
      promptTokens: counts.processed,
      cachedTokens: counts.cached,
      outputTokens: counts.decoded,
      promptTokS: exact?.prompt ?? (watch ? sampledRate(watch.promptFirst, watch.promptLast) : null),
      decodeTokS: exact?.decode ?? (watch ? sampledRate(watch.genFirst, watch.genLast) : null),
      finishedAt: now,
    };
  };

  for (const entry of entries) {
    const id = asInt(entry.id);
    const busy = entry.is_processing === true;
    const taskId = entry.id_task == null ? null : asInt(entry.id_task);
    const nextToken = Array.isArray(entry.next_token) ? entry.next_token[0] : null;
    const remaining = nextToken && nextToken.n_remain != null ? asInt(nextToken.n_remain) : null;
    const generating = busy && remaining != null && remaining > 0;
    // `n_decoded` is the previous task's until the new one starts generating.
    const counts = {
      processed: tokenCount(entry.n_prompt_tokens_processed),
      cached: tokenCount(entry.n_prompt_tokens_cache),
      decoded: !busy || generating ? asInt(nextToken?.n_decoded) : 0,
    };

    const watch = tracker.watches.get(id);
    if (watch && (!busy || watch.taskId !== taskId)) {
      // A slot can switch tasks between polls. Only final or decoding samples
      // contain the full prompt. A prefill sample may still be partial.
      const final = !busy && watch.taskId === taskId;
      finish(id, final ? counts : watch.counts, watch, final || watch.genFirst != null);
      tracker.summarised.set(id, watch.taskId ?? -1);
      tracker.watches.delete(id);
    }

    if (busy) {
      let current = tracker.watches.get(id);
      if (!current) {
        current = {
          taskId, before, solo: busyBefore === 0,
          promptFirst: null, promptLast: null, genFirst: null, genLast: null,
          counts,
        };
        tracker.watches.set(id, current);
      }
      if (busyCount > 1) current.solo = false;
      current.counts = counts;
      const sample = { at: now, n: generating ? counts.decoded : counts.processed };
      if (generating) {
        current.genFirst ??= sample;
        current.genLast = sample;
      } else {
        current.promptFirst ??= sample;
        current.promptLast = sample;
      }
    } else if (taskId != null && tracker.summarised.get(id) !== taskId) {
      // Started and finished between two polls.
      finish(id, counts, null);
      tracker.summarised.set(id, taskId);
    }
  }
  return tracker.last;
}

/**
 * @param {string} baseUrl
 * @returns {Promise<unknown | null>}
 */
async function fetchSlots(baseUrl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await (fetchImpl ?? llamaServerFetch)(`${baseUrl.replace(/\/+$/, '')}/slots`, {
      signal: controller.signal,
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @param {string} baseUrl
 * @returns {Promise<string | null>}
 */
async function fetchMetricsText(baseUrl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
  try {
    const res = await (fetchImpl ?? llamaServerFetch)(`${baseUrl.replace(/\/+$/, '')}/metrics`, {
      signal: controller.signal,
    });
    if (!res.ok) return null;
    if (typeof res.text === 'function') return await res.text();
    return null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * @param {{ id: string, baseUrl: string, runtime?: string, modelLabel?: string, libraryId?: string, requestCounter?: ReturnType<typeof createLlamaRequestCounter> }} serve
 */
export function startServeActivity(serve) {
  if (!serve?.id || !serve.baseUrl) return;
  if (serve.runtime && !['llama-cpp', 'mtplx'].includes(serve.runtime)) return;
  if (pollers.has(serve.id)) return;

  const identity = {
    modelLabel: String(serve.modelLabel ?? ''),
    libraryId: serve.libraryId ? String(serve.libraryId) : null,
  };

  const entry = { timer: null, stopped: false, last: null, prev: new Map(), tracker: createRequestTracker(), totals: null };
  pollers.set(serve.id, entry);

  const tick = async () => {
    if (entry.stopped) return;
    if (serve.runtime === 'mtplx') {
      let activity;
      try {
        activity = await readMtplxActivity(serve, fetchImpl ?? fetch);
        activity.cacheTotals = mtplxCacheTotals(activity.mtplx, entry.last);
      } catch {
        activity = entry.last ? { ...entry.last, stale: true } : { serveId: serve.id, ...identity, updatedAt: Date.now(), available: false, stale: true, queued: 0, slots: [] };
      }
      if (entry.stopped) return;
      entry.last = activity;
      publish(activity);
      entry.timer = setTimeout(() => void tick(), activity.mtplx?.activeRequests > 0 && !activity.stale ? BUSY_INTERVAL_MS : IDLE_INTERVAL_MS);
      entry.timer.unref?.();
      return;
    }
    const [raw, metricsText] = await Promise.all([
      fetchSlots(serve.baseUrl),
      fetchMetricsText(serve.baseUrl),
    ]);
    if (entry.stopped) return;

    const now = Date.now();
    const metrics = metricsText != null ? parseLlamaCppMetrics(metricsText) : null;
    const queued = metrics
      ? Math.max(0, Math.trunc(metrics.get('requests_deferred') ?? 0))
      : (entry.last?.queued ?? 0);
    const totals = metrics ? totalsFromMetrics(metrics) : null;
    let activity;
    if (raw == null) {
      activity = entry.last
        ? { ...entry.last, queued, stale: true, totals: totals ?? entry.last.totals ?? null }
        : {
            serveId: serve.id,
            ...identity,
            updatedAt: now,
            available: false,
            stale: true,
            queued,
            slots: [],
            totals,
            lastRequest: null,
          };
    } else {
      const lastRequest = observeRequests(raw, entry.tracker, now, entry.totals, totals);
      activity = {
        serveId: serve.id,
        ...identity,
        updatedAt: now,
        available: true,
        stale: false,
        queued,
        slots: normalizeSlots(raw, entry.prev, now),
        totals,
        lastRequest,
      };
    }
    // Never replace a lifetime reading with a partial sample on a failed scrape.
    const previous = entry.last?.cacheTotals;
    activity.cacheTotals = llamaCacheTotals(metrics, serve.requestCounter)
      ?? (previous?.source === 'runtime' ? previous : entry.tracker.cacheTotals);
    if (totals) entry.totals = totals;

    entry.last = activity;
    publish(activity);

    const busy =
      activity.queued > 0 || activity.slots.some((slot) => slot.state !== 'idle');
    entry.timer = setTimeout(() => {
      void tick();
    }, busy && !activity.stale ? BUSY_INTERVAL_MS : IDLE_INTERVAL_MS);
    entry.timer.unref?.();
  };

  void tick();
}

export function stopServeActivity(serveId) {
  const entry = pollers.get(serveId);
  if (!entry) return;
  entry.stopped = true;
  if (entry.timer) clearTimeout(entry.timer);
  pollers.delete(serveId);
}

export function stopAllServeActivity() {
  for (const serveId of [...pollers.keys()]) stopServeActivity(serveId);
}

/**
 * @param {string} serveId
 * @returns {ServeActivity | null}
 */
export function getServeActivity(serveId) {
  const entry = pollers.get(serveId);
  if (!entry?.last) return null;
  const stale = entry.last.stale || Date.now() - entry.last.updatedAt > STALE_AFTER_MS;
  return stale === entry.last.stale ? entry.last : { ...entry.last, stale };
}

export function listServeActivity() {
  const out = [];
  for (const serveId of pollers.keys()) {
    const activity = getServeActivity(serveId);
    if (activity) out.push(activity);
  }
  return out;
}
