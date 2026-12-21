/**
 * `/slots` normalisation.
 *
 * Every quirk locked here was measured against llama-server b9628, not assumed:
 * idle slots carry four fields; `n_prompt_tokens` mirrors the running processed count
 * during prefill (so there is no denominator to make a percentage from); `n_decoded`
 * is stale from the previous task until the new one has tokens left to produce; and a
 * saturated server simply stops answering.
 */

import assert from 'node:assert/strict';
import { after, describe, it } from 'node:test';

import {
  createLlamaRequestCounter,
  createRequestTracker,
  getServeActivity,
  listServeActivity,
  llamaCacheTotals,
  mtplxCacheTotals,
  normalizeSlots,
  observeRequests,
  parseLlamaCppDeferred,
  parseLlamaCppMetrics,
  totalsFromMetrics,
  resetServeActivityFetchForTests,
  setServeActivityFetchForTests,
  startServeActivity,
  stopAllServeActivity,
  subscribeServeActivity,
} from '../../server/models/serve-activity.js';

after(() => {
  stopAllServeActivity();
  resetServeActivityFetchForTests();
});

/** Wait for the poller to publish, without a fixed sleep. */
function nextActivity(timeoutMs = 2_000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      unsubscribe();
      reject(new Error('no activity sample published'));
    }, timeoutMs);
    const unsubscribe = subscribeServeActivity((activity) => {
      clearTimeout(timer);
      unsubscribe();
      resolve(activity);
    });
  });
}

describe('normalizeSlots', () => {
  it('reads an idle slot from the four fields llama.cpp sends', () => {
    const slots = normalizeSlots(
      [{ id: 0, n_ctx: 16384, speculative: false, is_processing: false }],
      new Map(),
      1_000,
    );
    assert.deepEqual(slots, [
      {
        id: 0,
        taskId: null,
        state: 'idle',
        promptProcessed: 0,
        promptCached: 0,
        decoded: 0,
        remaining: null,
        tokensPerSecond: null,
        promptTokensPerSecond: null,
        contextSize: 16384,
        contextUsed: 0,
      },
    ]);
  });

  it('reports how much of its context each slot holds, idle slots included', () => {
    const [busy, idle] = normalizeSlots(
      [
        {
          id: 0, n_ctx: 32768, is_processing: true, id_task: 9,
          n_prompt_tokens: 18000, n_prompt_tokens_processed: 6000, n_prompt_tokens_cache: 12000,
          next_token: [{ n_remain: 400, n_decoded: 600 }],
        },
        // An idle slot keeps its last sequence cached for the next request.
        { id: 1, n_ctx: 32768, is_processing: false, id_task: 4, n_prompt_tokens: 9100 },
      ],
      new Map(),
      1_000,
    );
    assert.deepEqual([busy.contextSize, busy.contextUsed], [32768, 18600]);
    assert.deepEqual([idle.contextSize, idle.contextUsed], [32768, 9100]);
  });

  it('derives a prompt rate from consecutive prefill samples of the same task', () => {
    const prev = new Map();
    const prefill = (processed) => [{
      id: 0, is_processing: true, id_task: 42,
      n_prompt_tokens_processed: processed, n_prompt_tokens_cache: 0,
      next_token: [{ n_remain: 0, n_decoded: 0 }],
    }];
    assert.equal(normalizeSlots(prefill(2048), prev, 1_000)[0].promptTokensPerSecond, null);
    const [slot] = normalizeSlots(prefill(4096), prev, 1_500);
    assert.equal(slot.state, 'prompt');
    assert.equal(slot.promptTokensPerSecond, 4096);
  });

  it('reports prefill as a token count, because /slots has no total to divide by', () => {
    const slots = normalizeSlots(
      [
        {
          id: 0,
          is_processing: true,
          id_task: 1305,
          // During prefill these two are the same running count, not a part and a whole.
          n_prompt_tokens: 10240,
          n_prompt_tokens_processed: 10240,
          n_prompt_tokens_cache: 0,
          next_token: [{ n_remain: 0, n_decoded: 60 }],
        },
      ],
      new Map(),
      1_000,
    );
    assert.equal(slots[0].state, 'prompt');
    assert.equal(slots[0].promptProcessed, 10240);
    // n_decoded here is left over from the previous task — it must not be shown.
    assert.equal(slots[0].decoded, 0);
    assert.equal(slots[0].remaining, null);
  });

  it('surfaces the cached prefix so a near-instant prefill is explainable', () => {
    const slots = normalizeSlots(
      [
        {
          id: 0,
          is_processing: true,
          id_task: 7,
          n_prompt_tokens_processed: 10016,
          n_prompt_tokens_cache: 10016,
          next_token: [{ n_remain: 0, n_decoded: 0 }],
        },
      ],
      new Map(),
      1_000,
    );
    assert.equal(slots[0].promptCached, 10016);
  });

  it('switches to generating once the task has tokens left to produce', () => {
    const slots = normalizeSlots(
      [
        {
          id: 0,
          is_processing: true,
          id_task: 1305,
          n_prompt_tokens_processed: 16360,
          next_token: [{ n_remain: 295, n_decoded: 5 }],
        },
      ],
      new Map(),
      1_000,
    );
    assert.equal(slots[0].state, 'generating');
    assert.equal(slots[0].decoded, 5);
    assert.equal(slots[0].remaining, 295);
  });

  it('derives tok/s from consecutive samples of the same task', () => {
    const prev = new Map();
    normalizeSlots(
      [{ id: 0, is_processing: true, id_task: 1, next_token: [{ n_remain: 100, n_decoded: 10 }] }],
      prev,
      1_000,
    );
    const second = normalizeSlots(
      [{ id: 0, is_processing: true, id_task: 1, next_token: [{ n_remain: 60, n_decoded: 50 }] }],
      prev,
      2_000,
    );
    // 40 tokens in 1000 ms.
    assert.equal(second[0].tokensPerSecond, 40);
  });

  it('does not carry a rate across a task change', () => {
    const prev = new Map();
    normalizeSlots(
      [{ id: 0, is_processing: true, id_task: 1, next_token: [{ n_remain: 10, n_decoded: 900 }] }],
      prev,
      1_000,
    );
    const second = normalizeSlots(
      [{ id: 0, is_processing: true, id_task: 2, next_token: [{ n_remain: 100, n_decoded: 3 }] }],
      prev,
      2_000,
    );
    assert.equal(second[0].tokensPerSecond, null);
    assert.equal(second[0].decoded, 3);
  });

  it('ignores a body that is not a slot array', () => {
    assert.deepEqual(normalizeSlots(null, new Map(), 0), []);
    assert.deepEqual(normalizeSlots({ error: 'slots disabled' }, new Map(), 0), []);
  });
});

describe('parseLlamaCppDeferred', () => {
  it('reads the colon-form gauge llama.cpp prints', () => {
    const text = [
      '# HELP llamacpp:requests_deferred Number of requests deferred.',
      '# TYPE llamacpp:requests_deferred gauge',
      'llamacpp:requests_deferred 3',
    ].join('\n');
    assert.equal(parseLlamaCppDeferred(text), 3);
  });

  it('reads the underscore form and labelled gauges', () => {
    assert.equal(parseLlamaCppDeferred('llamacpp_requests_deferred{host="x"} 2\n'), 2);
  });

  it('returns 0 when the gauge is missing or the body is not text', () => {
    assert.equal(parseLlamaCppDeferred('llamacpp:requests_processing 1\n'), 0);
    assert.equal(parseLlamaCppDeferred(null), 0);
    assert.equal(parseLlamaCppDeferred(''), 0);
  });
});

const METRICS = (prompt, promptSeconds, generated, generatedSeconds) => [
  '# HELP llamacpp:prompt_tokens_total Number of prompt tokens processed.',
  '# TYPE llamacpp:prompt_tokens_total counter',
  `llamacpp:prompt_tokens_total ${prompt}`,
  `llamacpp:prompt_seconds_total ${promptSeconds}`,
  `llamacpp:tokens_predicted_total ${generated}`,
  `llamacpp:tokens_predicted_seconds_total ${generatedSeconds}`,
  'llamacpp:spec_decode_num_draft_tokens_total 400',
  'llamacpp:spec_decode_num_accepted_tokens_total 300',
  'llamacpp:spec_decode_num_accepted_tokens_per_pos_total{position="0"} 200',
  'llamacpp:requests_deferred 0',
].join('\n');

describe('/metrics totals', () => {
  it('reads cached and evaluated counts from one scrape, including a cold cache', () => {
    const sample = (extra) => parseLlamaCppMetrics(METRICS(172, 1, 8, 1) + '\n' + extra);
    assert.equal(llamaCacheTotals(sample('')), null);
    assert.equal(llamaCacheTotals(sample('llamacpp:prompt_tokens_cached_total -1')), null);
    assert.equal(llamaCacheTotals(parseLlamaCppMetrics('llamacpp:prompt_tokens_cached_total 10')), null);
    assert.deepEqual(llamaCacheTotals(sample('llamacpp_prompt_tokens_cached_total 0')), {
      source: 'runtime', promptTokens: 172, cachedTokens: 0, requests: null,
    });
    assert.deepEqual(llamaCacheTotals(sample('llamacpp:prompt_tokens_cached_total 3.96e+02')), {
      source: 'runtime', promptTokens: 568, cachedTokens: 396, requests: null,
    });
  });

  it('counts split and interleaved timing lines only when the evaluated total agrees', () => {
    const counter = createLlamaRequestCounter();
    const line = 'slot print_timing: id  0 | task 16 | prompt eval time = 53.49 ms /     5 tokens\r\n';
    counter.observe({ type: 'stderr', text: line.slice(0, 40) });
    counter.observe({ type: 'stdout', text: line.replace('id  0', 'id  1') });
    counter.observe({ type: 'stderr', text: line.slice(40) + line });
    assert.equal(counter.countFor(10), 2);
    assert.equal(counter.countFor(15), null);
    counter.observe({ type: 'stderr', text: line.replace('task 16', 'task 17') });
    assert.equal(counter.countFor(15), 3);
  });

  it('reads cumulative counters since load', () => {
    assert.deepEqual(totalsFromMetrics(parseLlamaCppMetrics(METRICS(12000, 10, 900, 20))), {
      promptTokens: 12000, promptSeconds: 10, generatedTokens: 900, generatedSeconds: 20,
      draftTokens: 400, acceptedTokens: 300,
    });
  });

  it('is null for a runtime started without --metrics', () => {
    assert.equal(totalsFromMetrics(parseLlamaCppMetrics('')), null);
    assert.equal(totalsFromMetrics(parseLlamaCppMetrics('error: metrics disabled')), null);
  });
});

describe('observeRequests', () => {
  const totals = (prompt, promptSeconds, generated, generatedSeconds) =>
    totalsFromMetrics(parseLlamaCppMetrics(METRICS(prompt, promptSeconds, generated, generatedSeconds)));
  const prefill = (task, processed, cached = 0) => ({
    id: 0, is_processing: true, id_task: task,
    n_prompt_tokens_processed: processed, n_prompt_tokens_cache: cached,
    next_token: [{ n_remain: 0, n_decoded: 77 }],
  });
  const decode = (task, processed, decoded, cached = 0) => ({
    id: 0, is_processing: true, id_task: task,
    n_prompt_tokens_processed: processed, n_prompt_tokens_cache: cached,
    next_token: [{ n_remain: 100, n_decoded: decoded }],
  });
  const done = (task, processed, decoded, cached = 0) => ({
    id: 0, is_processing: false, id_task: task,
    n_prompt_tokens_processed: processed, n_prompt_tokens_cache: cached,
    next_token: [{ n_remain: 0, n_decoded: decoded }],
  });

  it('summarises a finished request with exact counter deltas when it ran alone', () => {
    const tracker = createRequestTracker();
    const t0 = totals(0, 0, 0, 0);
    observeRequests([{ id: 0, is_processing: false }], tracker, 0, null, t0);
    observeRequests([prefill(5, 2000, 6000)], tracker, 400, t0, t0);
    observeRequests([decode(5, 4000, 10, 6000)], tracker, 800, t0, totals(4000, 2, 0, 0));
    const last = observeRequests([done(5, 4000, 500, 6000)], tracker, 1200, totals(4000, 2, 0, 0), totals(4000, 2, 500, 10));
    assert.deepEqual(last, {
      slot: 0, promptTokens: 4000, cachedTokens: 6000, outputTokens: 500,
      promptTokS: 2000, decodeTokS: 50, finishedAt: 1200,
    });
  });

  it('distinguishes missing prompt counters from a measured cache miss', () => {
    const tracker = createRequestTracker();
    const missing = { id: 0, is_processing: false, id_task: 5, n_prompt_tokens_processed: 10 };
    assert.equal(observeRequests([missing], tracker, 0, null, null).cachedTokens, null);
    assert.equal(observeRequests([done(6, 10, 2, 0)], tracker, 400, null, null).cachedTokens, 0);
    assert.equal(observeRequests([done(7, null, 2, 10)], tracker, 800, null, null).promptTokens, null);
    assert.deepEqual(tracker.cacheTotals, { source: 'sampled', promptTokens: 10, cachedTokens: 0, requests: 1 });
  });

  it('counts each completed slot task once and keeps past snapshots intact', () => {
    const tracker = createRequestTracker();
    const first = done(1, 10, 5, 90);
    const second = { ...done(2, 900, 2), id: 1 };
    observeRequests([first, second], tracker, 0, null, null);
    const snapshot = tracker.cacheTotals;
    assert.deepEqual(snapshot, { source: 'sampled', promptTokens: 1000, cachedTokens: 90, requests: 2 });
    observeRequests([first, second], tracker, 400, null, null);
    assert.equal(tracker.cacheTotals, snapshot);
    observeRequests([prefill(3, 50, 200), second], tracker, 800, null, null);
    assert.equal(tracker.cacheTotals, snapshot);
    observeRequests([done(3, 100, 12, 200), second], tracker, 1200, null, null);
    assert.deepEqual(tracker.cacheTotals, { source: 'sampled', promptTokens: 1300, cachedTokens: 290, requests: 3 });
    assert.deepEqual(snapshot, { source: 'sampled', promptTokens: 1000, cachedTokens: 90, requests: 2 });
  });

  it('counts a replaced decoding task but skips a partial prefill', () => {
    const tracker = createRequestTracker();
    observeRequests([prefill(1, 60, 50)], tracker, 0, null, null);
    observeRequests([decode(2, 80, 3, 20)], tracker, 400, null, null);
    assert.equal(tracker.cacheTotals, null);
    observeRequests([done(3, 100, 3, 0)], tracker, 800, null, null);
    assert.deepEqual(tracker.cacheTotals, { source: 'sampled', promptTokens: 200, cachedTokens: 20, requests: 2 });
  });

  it('falls back to sampled rates without /metrics, and never reuses a stale n_decoded', () => {
    const tracker = createRequestTracker();
    observeRequests([prefill(8, 1000)], tracker, 0, null, null);
    observeRequests([prefill(8, 3000)], tracker, 1000, null, null);
    observeRequests([decode(8, 3000, 20)], tracker, 1500, null, null);
    observeRequests([decode(8, 3000, 60)], tracker, 2500, null, null);
    const last = observeRequests([done(8, 3000, 64)], tracker, 2600, null, null);
    assert.deepEqual(
      [last.promptTokens, last.outputTokens, last.promptTokS, last.decodeTokS],
      [3000, 64, 2000, 40],
    );
  });

  it('records a request that started and finished between two polls, without rates when slots overlapped', () => {
    const tracker = createRequestTracker();
    const busyOther = { id: 1, is_processing: true, id_task: 99, next_token: [{ n_remain: 5, n_decoded: 1 }] };
    observeRequests([{ id: 0, is_processing: false }, busyOther], tracker, 0, null, totals(0, 0, 0, 0));
    const last = observeRequests([done(3, 800, 40, 100), busyOther], tracker, 400, totals(0, 0, 0, 0), totals(800, 1, 40, 1));
    assert.deepEqual([last.promptTokens, last.cachedTokens, last.outputTokens], [800, 100, 40]);
    assert.equal(last.promptTokS, null, 'another slot was busy, so the deltas are not this request alone');
    // The same idle slot on the next poll is not summarised twice.
    const again = observeRequests([done(3, 800, 40, 100), busyOther], tracker, 800, null, null);
    assert.equal(again.finishedAt, 400);
  });
});

describe('MTPLX cache totals', () => {
  it('uses the inclusive lifetime counters across history rollover and snapshot outages', () => {
    const lifetime = { prompt_tokens_total: 10000, cached_tokens_total: 8123, requests_total: 150 };
    const mtplx = { requestsCompleted: 150, lifetime, recent: [{ prompt_tokens: 100, cached_tokens: 0 }] };
    const cacheTotals = mtplxCacheTotals(mtplx);
    assert.deepEqual(cacheTotals, { source: 'runtime', promptTokens: 10000, cachedTokens: 8123, requests: 150 });
    assert.equal(mtplxCacheTotals({ ...mtplx, lifetime: undefined, requestsCompleted: 151 }, { mtplx, cacheTotals }), cacheTotals);
    const reset = { prompt_tokens_total: 100, cached_tokens_total: 0, requests_total: 1 };
    assert.deepEqual(mtplxCacheTotals({ lifetime: reset }, { mtplx, cacheTotals }),
      { source: 'runtime', promptTokens: 100, cachedTokens: 0, requests: 1 });
  });

  const poll = (requestsCompleted, recent, previous) => {
    const mtplx = { requestsCompleted, recent, latest: recent.at(-1) };
    return { mtplx, cacheTotals: mtplxCacheTotals(mtplx, previous) };
  };

  it('counts overlapping histories once even when the health count lags metrics', () => {
    const a = { request_id: 'a', prompt_tokens: 100, cached_tokens: 90 };
    const b = { request_id: 'b', prompt_tokens: 900, cached_tokens: 0 };
    const c = { request_id: 'c', prompt_tokens: 500, cached_tokens: 500 };
    const first = poll(0, [a]);
    assert.deepEqual(first.cacheTotals, { source: 'sampled', promptTokens: 100, cachedTokens: 90, requests: 1 });
    const next = poll(2, [a, b, c], first);
    assert.deepEqual(next.cacheTotals, { source: 'sampled', promptTokens: 1500, cachedTokens: 590, requests: 3 });
    assert.equal(poll(3, [b, c], next).cacheTotals, next.cacheTotals);
    assert.equal(poll(0, [], next).cacheTotals, null);
  });

  it('uses completed count deltas without IDs and ignores missing or invalid counts', () => {
    const row = { prompt_tokens: 500, cached_tokens: 100 };
    const first = poll(1, [row]);
    const next = poll(4, [row, row, { prompt_tokens: 20 }, { prompt_tokens: 20, cached_tokens: 30 }], first);
    assert.deepEqual(next.cacheTotals, { source: 'sampled', promptTokens: 1000, cachedTokens: 200, requests: 2 });
    assert.equal(poll(4, [row], next).cacheTotals, next.cacheTotals);
    assert.deepEqual(poll(1, [row], next).cacheTotals, first.cacheTotals);
  });
});

function slotsFetch(slots, metricsBody = 'llamacpp:requests_deferred 0\n') {
  return async (url) => {
    const href = String(url);
    if (href.includes('/metrics')) {
      return { ok: true, text: async () => metricsBody };
    }
    return { ok: true, json: async () => slots };
  };
}

describe('the /slots poller', () => {
  it('covers a burst between polls without counting the two visible slot tasks again', async () => {
    stopAllServeActivity();
    const requestCounter = createLlamaRequestCounter();
    // Captured counts from eight one-token completions on llama.cpp b12973.
    const processed = [71, 5, 5, 5, 5, 5, 5, 71];
    for (const [id, tokens] of processed.entries()) {
      requestCounter.observe({ type: 'stderr', text:
        `0.02.301.907 I slot print_timing: id  ${id === 7 ? 1 : 0} | task ${id} | prompt eval time = 53.49 ms / ${tokens} tokens\n` });
    }
    const slots = [
      { id: 0, id_task: 6, is_processing: false, n_prompt_tokens_processed: 5, n_prompt_tokens_cache: 66 },
      { id: 1, id_task: 7, is_processing: false, n_prompt_tokens_processed: 71, n_prompt_tokens_cache: 0 },
    ];
    setServeActivityFetchForTests(slotsFetch(slots, METRICS(172, 0.65, 8, 0.1) + '\nllamacpp:prompt_tokens_cached_total 396'));
    startServeActivity({ id: 'burst', baseUrl: 'http://127.0.0.1:9999', runtime: 'llama-cpp', requestCounter });
    const activity = await nextActivity();
    assert.deepEqual(activity.cacheTotals, { source: 'runtime', promptTokens: 568, cachedTokens: 396, requests: 8 });
    assert.equal(activity.lastRequest.promptTokens, 71);
    stopAllServeActivity();
  });

  it('publishes the running cache counts and starts fresh on reload', async () => {
    stopAllServeActivity();
    const serve = { id: 'serve-cache', baseUrl: 'http://127.0.0.1:9999', runtime: 'llama-cpp' };
    setServeActivityFetchForTests(slotsFetch([
      { id: 0, id_task: 1, is_processing: false, n_prompt_tokens_processed: 40, n_prompt_tokens_cache: 60 },
    ]));
    startServeActivity(serve);
    assert.deepEqual((await nextActivity()).cacheTotals, { source: 'sampled', promptTokens: 100, cachedTokens: 60, requests: 1 });
    stopAllServeActivity();
    setServeActivityFetchForTests(slotsFetch([]));
    startServeActivity(serve);
    assert.equal((await nextActivity()).cacheTotals, null);
    stopAllServeActivity();
  });

  it('publishes a normalised sample for a running serve', async () => {
    stopAllServeActivity();
    setServeActivityFetchForTests(
      slotsFetch(
        [
          {
            id: 0,
            is_processing: true,
            id_task: 42,
            n_prompt_tokens_processed: 2048,
            next_token: [{ n_remain: 0, n_decoded: 0 }],
          },
        ],
        'llamacpp:requests_deferred 0\n',
      ),
    );

    startServeActivity({ id: 'serve-a', baseUrl: 'http://127.0.0.1:9999', runtime: 'llama-cpp' });
    const activity = await nextActivity();
    assert.equal(activity.serveId, 'serve-a');
    assert.equal(activity.available, true);
    assert.equal(activity.stale, false);
    assert.equal(activity.queued, 0);
    assert.equal(activity.slots[0].state, 'prompt');
    assert.equal(activity.slots[0].promptProcessed, 2048);
    stopAllServeActivity();
  });

  it('surfaces llama.cpp deferred requests as queue depth', async () => {
    stopAllServeActivity();
    setServeActivityFetchForTests(
      slotsFetch(
        [{ id: 0, is_processing: true, id_task: 1, next_token: [{ n_remain: 10, n_decoded: 4 }] }],
        'llamacpp:requests_deferred 2\n',
      ),
    );

    startServeActivity({ id: 'serve-q', baseUrl: 'http://127.0.0.1:9999', runtime: 'llama-cpp' });
    const activity = await nextActivity();
    assert.equal(activity.queued, 2);
    stopAllServeActivity();
  });

  it('marks a serve stale instead of idle when /slots stops answering', async () => {
    stopAllServeActivity();
    setServeActivityFetchForTests(async () => {
      throw new Error('timeout');
    });

    startServeActivity({ id: 'serve-b', baseUrl: 'http://127.0.0.1:9999', runtime: 'llama-cpp' });
    const activity = await nextActivity();
    assert.equal(activity.available, false);
    assert.equal(activity.stale, true);
    // Crucially not an empty "Ready" — a saturated server must not read as idle.
    assert.deepEqual(activity.slots, []);
    stopAllServeActivity();
  });

  it('keeps the last good sample when a later poll fails', async () => {
    stopAllServeActivity();
    let slotPolls = 0;
    setServeActivityFetchForTests(async (url) => {
      const href = String(url);
      if (href.includes('/metrics')) {
        return { ok: true, text: async () => 'llamacpp:requests_deferred 1\n' };
      }
      slotPolls += 1;
      if (slotPolls > 1) throw new Error('busy');
      return {
        ok: true,
        json: async () => [
          { id: 0, is_processing: true, id_task: 5, next_token: [{ n_remain: 50, n_decoded: 12 }] },
        ],
      };
    });

    startServeActivity({ id: 'serve-c', baseUrl: 'http://127.0.0.1:9999', runtime: 'llama-cpp' });
    const first = await nextActivity();
    assert.equal(first.stale, false);
    // subscribeServeActivity replays the last sample; ignore that and wait for the failed poll.
    const afterFailure = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        unsubscribe();
        reject(new Error('stale sample never published'));
      }, 3_000);
      const unsubscribe = subscribeServeActivity((activity) => {
        if (!activity.stale) return;
        clearTimeout(timer);
        unsubscribe();
        resolve(activity);
      });
    });
    assert.equal(afterFailure.stale, true);
    assert.equal(afterFailure.slots[0].decoded, 12, 'last good sample is kept, not discarded');
    stopAllServeActivity();
  });

  it('does not poll a non-llama.cpp serve', () => {
    stopAllServeActivity();
    startServeActivity({ id: 'serve-mlx', baseUrl: 'http://127.0.0.1:9999', runtime: 'mlx-lm' });
    assert.equal(getServeActivity('serve-mlx'), null);
    assert.deepEqual(listServeActivity(), []);
  });
});
