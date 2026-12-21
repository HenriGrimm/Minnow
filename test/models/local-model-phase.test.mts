import assert from 'node:assert/strict';
import { describe, it } from 'node:test';


import type { ServeActivity, ServeActivitySlot } from '../../src/models/api-client';
import { localModelPhase } from '../../src/models/local-model-phase';

const base: ServeActivity = {
  serveId: 'serve', modelLabel: 'model', libraryId: 'model', updatedAt: 1,
  available: true, stale: false, queued: 0, slots: [],
};
const slot = (over: Partial<ServeActivitySlot>): ServeActivitySlot => ({
  id: 0, taskId: 1, state: 'idle', promptProcessed: 0, promptCached: 0, decoded: 0,
  remaining: null, tokensPerSecond: null, promptTokensPerSecond: null, ...over,
});




describe('localModelPhase', () => {



  it('shows llama.cpp prefill with a percent only when Minnow owns the stream', () => {
    const activity = { ...base, slots: [slot({ state: 'prompt', promptProcessed: 2048, promptTokensPerSecond: 1200 })] };
    assert.deepEqual(localModelPhase(activity), { phase: 'prompt', rate: 1200, progress: null });
    const overlay = { serveId: 'serve', libraryId: 'model', modelLabel: 'model', processed: 2048, total: 8192, cache: 0, predictedN: 0 };
    assert.deepEqual(localModelPhase(activity, overlay), { phase: 'prompt', rate: 1200, progress: 0.25 });
  });

  it('prefers a generating slot and goes idle when stale', () => {
    const activity = { ...base, slots: [slot({ id: 1, state: 'prompt' }), slot({ state: 'generating', tokensPerSecond: 40 })] };
    assert.equal(localModelPhase(activity).phase, 'generating');
    assert.equal(localModelPhase({ ...activity, stale: true }).phase, 'idle');
  });
});
