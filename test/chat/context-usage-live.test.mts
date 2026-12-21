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

test('live context supersedes the previous request through tool rounds, compaction and settlement', async () => {
  const { registerChatStreamText } = await import('../../src/chat/streaming-state.ts');
  const chat = apiChat();
  const execution = chat.agentExecution = {
    executionId: 'active', status: 'running' as const,
    resolvedModel: { providerId: 'lmstudio', modelId: 'fixture' },
    contextUsage: { historyLength: chat.history.length, used: 80_000, limit: 94_208, isEstimate: true, compressAtTokens: 76_000 },
  };
  const budget = (includeBreakdown = false) => getContextBudget({ chat, includeBreakdown });
  let stream = { lastDelta: '', lastThinking: 'reasoning', toolCallCount: 0, epoch: 'previous',
    contextUsage: { ...execution.contextUsage, used: 83_000, isEstimate: false } };
  const unregister = registerChatStreamText(chat.id, () => stream);
  try {
    const before = estimates;
    const started = await budget();
    assert.equal(started.used, 80_000, 'stale execution ignored');
    assert.equal(started.isEstimate, true);
    assert.equal(started.compressAtTokens, 76_000);
    assert.equal(started.willCompress, true);
    stream.epoch = 'active';
    const live = await budget();
    assert.equal(live.used, 83_000);
    assert.equal(live.percent, 88);
    assert.equal(live.lastTurnTotalTokens, 30_500);
    assert.equal(live.isEstimate, false);
    assert.equal(estimates, before, 'no transcript prediction per live tick');
    const open = await budget(true);
    assert.equal(open.breakdown.reduce((n, row) => n + row.tokens, 0), 83_000);
    assert.equal(open.used, live.used);
    stream.contextUsage.used += 50;
    assert.equal((await budget(true)).used, 83_050);
    assert.equal(estimates, before + 1, 'the open panel reuses the same transcript breakdown across ticks');
    chat.history.push({ role: 'context', policy: 'compact', droppedTurns: 1, createdAt: 1,
      compaction: { version: 1, trigger: 'auto', foldThroughIndex: 1, summary: 'Prior',
        tokensBefore: 83_000, tokensAfter: 40_000 } });
    unregister();
    assert.equal((await budget()).used, 1000, 'the checkpoint invalidates even an old execution estimate');
    execution.contextUsage.historyLength = chat.history.length;
    execution.contextUsage.used = 40_000;
    assert.equal((await budget()).used, 40_000);
    assert.equal((await budget()).willCompress, false);
    chat.history.push({ role: 'assistant', content: 'Done', usage: { prompt_tokens: 40_000, completion_tokens: 200 } });
    chat.agentExecution = { ...execution, status: 'completed', contextUsage: { ...execution.contextUsage, used: 40_200, isEstimate: false } };
    const done = await budget();
    assert.equal(done.used, 40_200);
    assert.equal(done.isEstimate, false);
    assert.equal(done.lastTurnTotalTokens, 40_200);
    for (const modelId of ['another', 'other-provider\u001ffixture']) {
      const changed = await getContextBudget({ chat, modelId, includeBreakdown: false });
      assert.equal(changed.used, 1000);
      assert.equal(changed.isEstimate, true);
    }
  } finally { unregister(); }
});

for (const trigger of ['auto', 'overflow'] as const) {
  test(trigger + ' checkpoint supersedes recorded request and native occupancy', async () => {
    for (const chat of [apiChat(), nativeChat()]) {
      chat.agentExecution = { executionId: 'old', status: 'completed',
        contextUsage: { used: 50_000, limit: 65_536, isEstimate: false } };
      chat.history.push({ role: 'context', policy: 'compact', droppedTurns: 1, createdAt: 1,
        compaction: { version: 1, trigger, foldThroughIndex: 0, summary: 'Prior', tokensBefore: 50_000, tokensAfter: 700 } });
      const budget = await getContextBudget({ chat, includeBreakdown: false });
      assert.equal(budget.isEstimate, true);
      assert.equal(budget.used, 1000);
    }
  });
}

test('a routed execution retains its actual window and separate native and billed counts', async () => {
  const chat = apiChat();
  chat.providerId = 'minnow-router';
  chat.modelId = 'pool';
  chat.agentExecution = { executionId: 'routed', status: 'completed',
    modelSelection: { providerId: 'minnow-router', modelId: 'pool' },
    resolvedModel: { providerId: 'codex-cli', modelId: 'fixture' },
    contextUsage: { used: 51_000, limit: 200_000, isEstimate: false, compressAtTokens: 160_000 } };
  const budget = await getContextBudget({ chat, includeBreakdown: false });
  assert.equal(budget.limit, 200_000);
  assert.equal(budget.used, 51_000);
  assert.equal(budget.lastTurnTotalTokens, 30_500);
});
