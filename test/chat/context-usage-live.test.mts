import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import type { Chat } from '../../src/types.ts';
import { recordNativeContext } from '../../src/chat/native-context.ts';

let estimates = 0;
mock.module('../../src/chat/prompts/token-estimate.ts', { namedExports: {
  resolveOutboundPromptEstimate: async () => {
    estimates++;
    return { total: 1000, history: 700, composedSystem: 200, userRules: 0, tools: 100,
      trimAtShare: 0.8 };
  },
} });
const { getContextBudget } = await import('../../src/chat/context-usage.ts');

function nativeChat(): Chat {
  return { id: 'native-meter', providerId: 'codex-cli', modelId: 'fixture', modeId: 'general',
    history: [], lastNativeContext: { providerId: 'codex-cli', modelId: 'fixture',
      used: 42000, limit: 200000, historyLength: 0 } } as unknown as Chat;
}

test('closed native meter updates measured usage and pending input without estimating history', async () => {
  const chat = nativeChat();
  // Latest request metadata remains cheap; older transcript bodies must stay unread.
  const history = new Array(2000);
  chat.lastNativeContext!.historyLength = history.length;
  history[1999] = { role: 'assistant', content: '', usage: { last_request_usage: null } };
  chat.history = new Proxy(history, { get(target, key, receiver) {
    if (key !== 'length' && key !== '1999') throw new Error(`Live meter read history.${String(key)}`);
    return Reflect.get(target, key, receiver);
  } });
  const before = estimates;
  const first = await getContextBudget({ chat, includeBreakdown: false, pendingComposerText: 'x'.repeat(360),
    pendingAttachmentTokens: 50 });
  assert.equal(first.used, 42150);
  assert.equal(first.limit, 200000);
  assert.equal(first.isEstimate, false);
  assert.equal(first.compressAtTokens, 160000);
  chat.lastNativeContext!.used = 43000;
  const next = await getContextBudget({ chat, includeBreakdown: false });
  assert.equal(next.used, 43000);
  assert.equal(estimates, before);
});

test('opening native context details estimates the section breakdown', async () => {
  const before = estimates;
  const budget = await getContextBudget({ chat: nativeChat(), includeBreakdown: true });
  assert.equal(estimates, before + 1);
  assert.equal(budget.used, 42000);
  assert.ok(budget.breakdown.find(section => section.key === 'system')!.tokens > 0);
});

test('missing, mismatched or rewound native usage retains the estimate fallback', async () => {
  const chat = nativeChat();
  const before = estimates;
  await getContextBudget({ chat, modelId: 'other-model', includeBreakdown: false });
  chat.lastNativeContext!.historyLength = 1;
  await getContextBudget({ chat, includeBreakdown: false });
  delete chat.lastNativeContext;
  await getContextBudget({ chat, includeBreakdown: false });
  assert.equal(estimates, before + 3);
});

test('manual compaction invalidates old native occupancy until a new reading arrives', async () => {
  const chat = nativeChat();
  chat.history.push({
    role: 'context', policy: 'compact', droppedTurns: 1, createdAt: 1,
    compaction: { version: 1, trigger: 'manual', foldThroughIndex: 0, summary: 'Older context',
      tokensBefore: 40_000, tokensAfter: 700 },
  });
  const budget = await getContextBudget({ chat, includeBreakdown: false, pendingAttachmentTokens: 50 });
  assert.equal(budget.used, 1050);
  assert.equal(budget.limit, 200_000);
  assert.equal(budget.isEstimate, true);
  recordNativeContext(chat, { used: 1200, limit: 200_000 }, 'codex-cli', 'fixture');
  const refreshed = await getContextBudget({ chat, includeBreakdown: false });
  assert.equal(refreshed.used, 1200);
  assert.equal(refreshed.isEstimate, false);
});

function apiChat(): Chat {
  return { id: 'api-meter', providerId: 'lmstudio', modelId: 'fixture', modeId: 'general', history: [
    { role: 'user', content: 'go' },
    { role: 'assistant', content: '', usage: { prompt_tokens: 30_000, completion_tokens: 500, total_tokens: 30_500 } },
    { role: 'tool', tool_call_id: 't1', content: 'x'.repeat(4000) },
  ] } as unknown as Chat;
}

test('closed meter with provider-reported usage skips the transcript estimate', async () => {
  const before = estimates;
  const budget = await getContextBudget({ chat: apiChat(), includeBreakdown: false, pendingAttachmentTokens: 50 });
  assert.equal(estimates, before);
  assert.equal(budget.used, 30_550);
  assert.equal(budget.isEstimate, false);
  assert.equal(budget.lastTurnTotalTokens, 30_500);
});

test('provider-reported usage still estimates when details are open or a manual checkpoint is newer', async () => {
  const before = estimates;
  const open = await getContextBudget({ chat: apiChat(), includeBreakdown: true });
  assert.equal(open.used, 30_500);
  const chat = apiChat();
  chat.history.push({
    role: 'context', policy: 'compact', droppedTurns: 1, createdAt: 1,
    compaction: { version: 1, trigger: 'manual', foldThroughIndex: 1, summary: 'Older context',
      tokensBefore: 30_000, tokensAfter: 700 },
  });
  const rewound = await getContextBudget({ chat, includeBreakdown: false });
  assert.equal(rewound.isEstimate, true);
  assert.equal(estimates, before + 2);
});
