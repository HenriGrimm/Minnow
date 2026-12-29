/** The summary an imported chat arrives with is still there after Minnow compacts the chat itself. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { emptyCompactionState, formatCompactionSummary, normalizeCompactionCheckpoint } from '../../server/runner/compaction/index.js';
import { cloneCompactionState } from '../../server/runner/compaction/merge.js';

test('a later summary carries the imported one', () => {
  const state = { ...emptyCompactionState(), handover: 'Prices include tax.\nOrders are packed on Mondays.' };
  const checkpoint = normalizeCompactionCheckpoint(JSON.parse(JSON.stringify({ foldThroughRow: 3, state, trigger: 'manual', summary: 'x' })));
  const next = cloneCompactionState(checkpoint.state);
  next.goal = 'Style the cart';
  assert.match(formatCompactionSummary(next, { budgetTokens: 1000 }), /Prices include tax\.\nOrders are packed on Mondays\./);
});

test('chats without an imported summary say nothing about one', () => {
  assert.doesNotMatch(formatCompactionSummary({ ...emptyCompactionState(), goal: 'Style the cart' }, { budgetTokens: 1000 }), /imported/);
});
