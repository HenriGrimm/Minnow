import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { ServeActivity, ServeActivitySlot } from '../../src/models/api-client';
import {
  fullestSlot,
  lastRequestFigures,
  occupancy,
  runtimeNow,
  sinceLoadFigures,
} from '../../src/models/runtime-readout';

const base: ServeActivity = { serveId: 's', modelLabel: 'm', libraryId: null, updatedAt: 1, available: true, stale: false, queued: 0, slots: [] };
const mtplx = (activeRequests: number, live: NonNullable<ServeActivity['mtplx']>['live']): ServeActivity => ({
  ...base,
  mtplx: { activeRequests, requestsCompleted: 214, live, latest: { decode_tok_s: 51, prefill_tok_s: 95.8, ttft_s: 0.35, cached_tokens: 85564, prompt_tokens: 85600 } },
});
const slot = (overrides: Partial<ServeActivitySlot>): ServeActivitySlot => ({
  id: 0, taskId: 1, state: 'idle', promptProcessed: 0, promptCached: 0, decoded: 0, remaining: null, tokensPerSecond: null,
  contextSize: 32768, contextUsed: 0, ...overrides,
});

describe('runtimeNow', () => {
  it('reads MTPLX prefill as prompt progress with its own speed', () => {
    const now = runtimeNow(mtplx(1, { phase: 'prompt', promptTotal: 46130, promptDone: 18400, promptTokS: 1240, decodeTokS: null, completionTokens: null }));
    assert.equal(now.label, 'Reading prompt 39%');
    assert.equal(now.rate, 1240);
    assert.equal(now.detail, '18.4K of 46.1K');
  });

  it('reads MTPLX decode with the live rate and token count', () => {
    const now = runtimeNow(mtplx(1, { phase: 'generating', promptTotal: 46130, promptDone: null, promptTokS: null, decodeTokS: 44.8, completionTokens: 2623 }));
    assert.deepEqual([now.label, now.rate, now.detail], ['Generating', 44.8, '2.6K tokens']);
  });

  it('is Ready with no live rate when nothing runs', () => {
    assert.deepEqual([runtimeNow(mtplx(0, null)).label, runtimeNow(mtplx(0, null)).rate], ['Ready', null]);
  });
});

describe('occupancy', () => {
  it('describes every llama.cpp slot with its work, rate and context fill', () => {
    const view = occupancy({
      ...base,
      queued: 2,
      slots: [
        slot({ state: 'generating', decoded: 612, tokensPerSecond: 41, contextUsed: 16384 }),
        slot({ id: 1, state: 'prompt', promptProcessed: 8100, promptTokensPerSecond: 1200, contextUsed: 8100 }),
        slot({ id: 2, contextUsed: 9100 }),
        slot({ id: 3, contextUsed: 30000 }),
      ],
    });
    assert.equal(view?.kind, 'slots');
    if (view?.kind !== 'slots') return;
    assert.equal(view.summary, '2 of 4 slots busy · 2 queued');
    assert.deepEqual(view.slots.map((s) => [s.label, s.work, s.rate]), [
      ['Generating', '612 out', 41],
      ['Reading prompt', '8.1K read', 1200],
      ['Idle', '9.1K cached', null],
      ['Idle', '30K cached', null],
    ]);
    assert.equal(view.slots[0].fill, 0.5);
    assert.equal(fullestSlot(view)?.id, 3, 'the slot nearest its limit, busy or not');
  });

  it('counts MTPLX requests instead of slots', () => {
    assert.deepEqual(occupancy(mtplx(1, null)), { kind: 'requests', active: 1, queued: 0, summary: '1 request active' });
  });

  it('says nothing until the runtime has answered', () => {
    assert.equal(occupancy({ ...base, available: false }), null);
  });
});

describe('request figures', () => {
  it('labels MTPLX figures from the last completed request', () => {
    const set = lastRequestFigures(mtplx(0, null));
    assert.deepEqual(set?.figures.map((f) => `${f.label} ${f.value}${f.note ? ` (${f.note})` : ''}`), [
      'Prompt 95.8 tok/s', 'Generation 51.0 tok/s', 'First token 0.35 s', 'Prompt tokens 85.6K (85.6K cached)', 'Cache hit rate >99.9%',
    ]);
    assert.deepEqual(sinceLoadFigures(mtplx(0, null)), [{ label: 'Requests', value: '214' }]);
  });

  it('summarises the last llama.cpp request, counting cached tokens in the prompt', () => {
    const set = lastRequestFigures({
      ...base,
      lastRequest: { slot: 0, promptTokens: 3100, cachedTokens: 18400, outputTokens: 642, promptTokS: 1318, decodeTokS: null, finishedAt: 99 },
    });
    assert.equal(set?.finishedAt, 99);
    assert.deepEqual(set?.figures.map((f) => `${f.label} ${f.value}`), [
      'Prompt 1,318 tok/s', 'Generation —', 'Prompt tokens 21.5K', 'Output tokens 642', 'Cache hit rate 85.6%',
    ]);
  });

  it('distinguishes a cold prompt and full reuse from missing or empty llama.cpp counts', () => {
    const rate = (promptTokens: number | null, cachedTokens: number | null) => lastRequestFigures({
      ...base,
      lastRequest: { slot: 0, promptTokens, cachedTokens, outputTokens: 20, promptTokS: null, decodeTokS: null, finishedAt: 99 },
    })?.figures.find((f) => f.label === 'Cache hit rate')?.value;
    assert.equal(rate(100, 0), '0%');
    assert.equal(rate(0, 100), '100%');
    assert.equal(rate(10000, 1), '<0.1%');
    assert.equal(rate(0, 0), undefined);
    assert.equal(rate(100, null), undefined);
    assert.equal(rate(null, 100), undefined);
  });

  it('uses the inclusive MTPLX prompt total only when the cache count fits', () => {
    const rate = (prompt_tokens?: number, cached_tokens?: number) => lastRequestFigures({
      ...base, mtplx: { activeRequests: 0, latest: { prompt_tokens, cached_tokens } },
    })?.figures.find((f) => f.label === 'Cache hit rate')?.value;
    assert.equal(rate(100, 75), '75%');
    assert.equal(rate(100), undefined);
    assert.equal(rate(undefined, 75), undefined);
    assert.equal(rate(100, 101), undefined);
  });

  it('averages since load from /metrics, with draft acceptance when speculating', () => {
    const figures = sinceLoadFigures({
      ...base,
      cacheTotals: { source: 'runtime', promptTokens: 20000, cachedTokens: 8000, requests: 12 },
      totals: { promptTokens: 12000, promptSeconds: 10, generatedTokens: 900, generatedSeconds: 20, draftTokens: 400, acceptedTokens: 300 },
    });
    assert.deepEqual(figures?.map((f) => `${f.label} ${f.value}`), [
      'Prompt 1,200 tok/s', 'Generation 45.0 tok/s', 'Prompt tokens 12K', 'Output tokens 900', 'Cache hit rate 40%', 'Draft acceptance 75%',
    ]);
    assert.equal(sinceLoadFigures({ ...base, totals: null }), null, 'no --metrics, no averages');
  });

  it('shows the token-weighted rate and number of measured requests for either runtime', () => {
    const cacheTotals = { source: 'runtime', promptTokens: 1000, cachedTokens: 90, requests: 2 } as const;
    const rate = { label: 'Cache hit rate', value: '9%', note: '2 requests' };
    assert.deepEqual(sinceLoadFigures({ ...base, cacheTotals, totals: null }), [rate]);
    assert.deepEqual(sinceLoadFigures({ ...mtplx(0, null), cacheTotals }), [{ label: 'Requests', value: '214' }, rate]);
    assert.deepEqual(sinceLoadFigures({ ...base, cacheTotals: { source: 'runtime', promptTokens: 10, cachedTokens: 0, requests: 1 } }),
      [{ label: 'Cache hit rate', value: '0%', note: '1 request' }]);
    assert.equal(sinceLoadFigures({ ...base, available: false, cacheTotals }), null);
    assert.deepEqual(sinceLoadFigures({ ...base, cacheTotals: { ...cacheTotals, source: 'sampled' } }), [{ ...rate, note: '2 sampled' }]);
    assert.deepEqual(sinceLoadFigures({ ...base, cacheTotals: { ...cacheTotals, requests: null } }), [{ ...rate, note: 'all prompts' }]);
    assert.equal(sinceLoadFigures({ ...base, cacheTotals: { source: 'runtime', promptTokens: 0, cachedTokens: 0, requests: 0 } }), null);
  });
});
