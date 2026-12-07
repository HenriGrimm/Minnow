/**
 * A provider stream that closes after reasoning, with no finish reason, prose
 * or tool call, died mid-generation. The round is re-sent; its reasoning must
 * never become the turn's final answer (a 59-round build once settled as
 * "completed" on a half-written CSS plan).
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  functionCallChunks,
  proseSseChunks,
} from '../../scripts/fake-model-server.mjs';
import {
  createMemoryTranscriptStore,
  runTurn,
} from '../../server/runner/index.js';

const CHAT_UUID = '22222222-2222-2222-2222-222222222222';

const DATETIME_TOOL = {
  type: 'function',
  function: {
    name: 'get_datetime',
    description: 'Get the current date and time',
    parameters: { type: 'object', properties: {} },
  },
};

const HALF_THOUGHT = 'Background design: radial gradients, then the app shell. Pane';

function sseResponse(chunks) {
  return new Response(chunks.join(''), {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

/** Reasoning deltas, then the stream closes: no finish_reason, no usage. */
function reasoningOnlyCutoff() {
  return sseResponse([
    `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: HALF_THOUGHT } }] })}\n\n`,
    'data: [DONE]\n\n',
  ]);
}

async function passthroughBatch(options) {
  const outcomes = [];
  for (const toolCall of options.toolCalls ?? []) {
    const result = await options.execute(toolCall.function.name, {}, { toolCallId: toolCall.id });
    const outcome = { toolCall, result };
    options.onToolDone?.(outcome);
    outcomes.push(outcome);
  }
  return outcomes;
}

function stubDeps(postChatCompletions, transcriptStore) {
  return {
    transcriptStore,
    postChatCompletions,
    runHeadlessToolBatch: passthroughBatch,
    resolveProvider: async () => ({
      id: 'local-fake',
      label: 'Local fake',
      baseUrl: 'http://127.0.0.1:9',
      apiKind: 'openai-v1',
      chatCompletionsPath: '/v1/chat/completions',
    }),
    getSubAgentTypeConfig: async () => ({}),
    resolveSamplerPreset: () => ({ preset: {}, maxTokens: 256 }),
    resolveThinkingMode: () => ({ mode: 'off' }),
    resolveThinkingBudgetTokens: () => ({ budgetTokens: null }),
    loadToolCallsMeta: async () => {},
    getToolCallsMetaSync: () => ({ useConstrainedDecoding: false }),
    isConstrainedDecodingEnabledForProvider: () => false,
    readProviderCapabilities: async () => null,
    isStructuredOutcomeResponseFormatAvailable: () => false,
    resolveSendCapabilities: () => ({}),
    resolveModelContextLimit: () => 89088,
    applyContextPolicy: async (input) => ({ applied: false, messages: input.messages }),
  };
}

async function turn(postChatCompletions) {
  const store = createMemoryTranscriptStore();
  const result = await runTurn({
    chatId: CHAT_UUID,
    seed: 'What time is it?',
    tools: [DATETIME_TOOL],
    model: { providerId: 'local-fake', id: 'qwen' },
    injectReportTool: false,
    nudgeToolUse: false,
    finalizeStructuredOutcome: false,
    execute: async () => ({ content: '2026-08-31T12:00:00.000Z' }),
    deps: stubDeps(postChatCompletions, store),
  });
  const { messages } = await store.load(CHAT_UUID);
  return { ...result, messages };
}

describe('stream that ends after reasoning only', () => {
  test('the round is re-sent and the reasoning never becomes the answer', async () => {
    let posts = 0;
    const result = await turn(async () => {
      posts += 1;
      if (posts === 1) return sseResponse(functionCallChunks('get_datetime', {}, 'call_dt'));
      if (posts === 2) return reasoningOnlyCutoff();
      return sseResponse(proseSseChunks('It is noon.'));
    });
    assert.equal(result.outcome, 'no_report');
    assert.equal(posts, 3);
    const last = result.messages.at(-1);
    assert.equal(last.role, 'assistant');
    assert.equal(last.content, 'It is noon.');
    assert.ok(!JSON.stringify(result.messages).includes(HALF_THOUGHT), 'the cut-off reasoning must not be kept');
  });

  test('a stream that keeps dying fails the turn instead of completing it', async () => {
    let posts = 0;
    const result = await turn(async () => {
      posts += 1;
      if (posts === 1) return sseResponse(functionCallChunks('get_datetime', {}, 'call_dt'));
      return reasoningOnlyCutoff();
    });
    assert.equal(result.outcome, 'crashed');
    assert.match(String(result.error), /stream ended early/);
    assert.equal(posts, 4, 'one tool round, then the cut-off round sent three times');
  });
});
