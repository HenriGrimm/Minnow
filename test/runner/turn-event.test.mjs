/**
 * P10-B — TurnEvent contract (MIN-767).
 *
 * One test per new member, plus parseError / abort `tool_result` and ordering.
 * Chat-shaped options (no report tool, no nudge, no finalization) so a prose
 * or tool round is not followed by extra inner completions.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, test } from 'node:test';
import {
  createFakeModelServer,
  proseSseChunks,
} from '../../scripts/fake-model-server.mjs';
import {
  createMemoryTranscriptStore,
  isHighFrequencyTurnEvent,
  shouldEmitSubAgentLiveTurnEvent,
  postChatCompletionsHttp,
  runTurn,
} from '../../server/runner/index.js';
import {
  executeToolCallBatch,
  STOPPED_TOOL_MSG,
} from '../../server/runner/tool-batch.js';

const CHAT_UUID = '550e8400-e29b-41d4-a716-446655440000';

const DATETIME_TOOL = {
  type: 'function',
  function: {
    name: 'get_datetime',
    description: 'Get the current date and time',
    parameters: { type: 'object', properties: {} },
  },
};

function functionCallChunks(name, args, toolCallId = 'call_1') {
  const argStr = typeof args === 'string' ? args : JSON.stringify(args);
  const delta = JSON.stringify({
    choices: [
      {
        delta: {
          tool_calls: [
            {
              index: 0,
              id: toolCallId,
              type: 'function',
              function: { name, arguments: argStr },
            },
          ],
        },
      },
    ],
  });
  const finish = JSON.stringify({
    choices: [{ delta: {}, finish_reason: 'tool_calls' }],
  });
  return [
    `data: ${delta}\n\n`,
    `data: ${finish}\n\n`,
    'event: end\ndata: {"status":"complete"}\n\n',
  ];
}

function reasoningThenProseChunks(reasoning, prose) {
  return [
    `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: reasoning } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: { content: prose } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`,
    'event: end\ndata: {"status":"complete"}\n\n',
  ];
}

function reasoningXmlToolChunks(reasoning, name, args) {
  const xml = `<tool_call>{"name":${JSON.stringify(name)},"arguments":${JSON.stringify(args)}}</tool_call>`;
  return [
    `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: reasoning } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: xml } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`,
    'event: end\ndata: {"status":"complete"}\n\n',
  ];
}

function reasoningQwenXmlToolChunks(reasoning, name) {
  const xml = `<tool_call>\n<function=${name}>\n</function>\n</tool_call>`;
  return [
    `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: reasoning } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: xml } }] })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`,
    'event: end\ndata: {"status":"complete"}\n\n',
  ];
}

function reasoningThenToolChunks(reasoning, name, args, toolCallId = 'call_1') {
  const argStr = typeof args === 'string' ? args : JSON.stringify(args);
  return [
    `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: reasoning } }] })}\n\n`,
    `data: ${JSON.stringify({
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: toolCallId,
                type: 'function',
                function: { name, arguments: argStr },
              },
            ],
          },
        },
      ],
    })}\n\n`,
    `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
    'event: end\ndata: {"status":"complete"}\n\n',
  ];
}

function proseSseChunksWithUsage(text, usage, cli) {
  const delta = JSON.stringify({
    choices: [{ delta: { content: text } }],
  });
  const finish = JSON.stringify({
    choices: [{ delta: {}, finish_reason: 'stop' }],
    usage,
    stats: { tokens_per_second: 12 },
    ...(cli ? { minnow_cli: cli } : {}),
    model: 'fake-model',
  });
  return [
    `data: ${delta}\n\n`,
    `data: ${finish}\n\n`,
    'event: end\ndata: {"status":"complete"}\n\n',
  ];
}

async function passthroughBatch(options) {
  const toolCalls = options.toolCalls ?? [];
  const outcomes = [];
  for (const toolCall of toolCalls) {
    let args = {};
    try {
      args = JSON.parse(toolCall.function?.arguments || '{}');
    } catch {
      args = {};
    }
    const result = await options.execute(toolCall.function.name, args, {
      toolCallId: toolCall.id,
    });
    const outcome = { toolCall, result };
    options.onToolDone?.(outcome);
    outcomes.push(outcome);
  }
  return outcomes;
}

function stubDeps(baseUrl, overrides = {}) {
  return {
    transcriptStore: createMemoryTranscriptStore(),
    postChatCompletions: postChatCompletionsHttp,
    runHeadlessToolBatch: runHeadlessToolBatchDefault,
    resolveProvider: async () => ({
      id: 'local-fake',
      label: 'Local fake',
      baseUrl,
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
    resolveModelContextLimit: () => null,
    applyContextPolicy: async (input) => ({
      applied: false,
      messages: input.messages,
    }),
    ...overrides,
  };
}

async function runHeadlessToolBatchDefault(options) {
  return passthroughBatch(options);
}

const CHAT_SHAPED = {
  injectReportTool: false,
  nudgeToolUse: false,
  finalizeStructuredOutcome: false,
};

async function withFake(scenario, fn) {
  const fake = createFakeModelServer({ scenario });
  fake.reset();
  const port = await fake.listen(0);
  try {
    await fn(`http://127.0.0.1:${port}`, fake);
  } finally {
    await fake.close();
  }
}

describe('isHighFrequencyTurnEvent', () => {
  const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

  test('classifies stream chrome and token deltas, not round_end', () => {
    for (const type of [
      'stream_meta',
      'phase',
      'round_start',
      'reasoning_end',
      'token',
      'delta',
      'reasoning_delta',
    ]) {
      assert.equal(isHighFrequencyTurnEvent(type), true, type);
    }
    assert.equal(isHighFrequencyTurnEvent('round_end'), false);
    assert.equal(isHighFrequencyTurnEvent('tool_call'), false);
    assert.equal(isHighFrequencyTurnEvent('tool_result'), false);
    assert.equal(isHighFrequencyTurnEvent('thinking'), false);
  });

  test('transcripts.js uses the runner predicate, not a second list', () => {
    const source = fs.readFileSync(
      path.join(PROJECT_ROOT, 'server', 'sub-agents', 'transcripts.js'),
      'utf8',
    );
    assert.match(source, /isHighFrequencyTurnEvent/);
    assert.equal(source.includes("type === 'token' || type === 'delta'"), false);
  });

  test('live SSE forwards phase; only the disk transcript still drops it (P10-L)', () => {
    assert.equal(shouldEmitSubAgentLiveTurnEvent('phase'), true);
    assert.equal(shouldEmitSubAgentLiveTurnEvent('tool_call'), true);
    assert.equal(shouldEmitSubAgentLiveTurnEvent('thinking'), true);
    for (const type of ['stream_meta', 'delta', 'token', 'reasoning_delta', 'round_start', 'reasoning_end']) {
      assert.equal(shouldEmitSubAgentLiveTurnEvent(type), false, type);
      assert.equal(isHighFrequencyTurnEvent(type), true, type);
    }
    assert.equal(isHighFrequencyTurnEvent('phase'), true);

    // The transcript is the durable record and phase says nothing durable.
    const transcripts = fs.readFileSync(
      path.join(PROJECT_ROOT, 'server', 'sub-agents', 'transcripts.js'),
      'utf8',
    );
    assert.match(transcripts, /isHighFrequencyTurnEvent/);
    assert.equal(transcripts.includes('shouldEmitSubAgentLiveTurnEvent'), false);

    const effector = fs.readFileSync(path.join(PROJECT_ROOT, 'server', 'sub-agents', 'effector-runner.js'), 'utf8');
    assert.match(effector, /shouldEmitSubAgentLiveTurnEvent/);
  });
});

describe('TurnEvent members (P10-B)', () => {
  test('phase: forwards generating then thinking then generating', { timeout: 20_000 }, async () => {
    await withFake([{ emit: reasoningThenProseChunks('hmm', 'Hello.') }], async (baseUrl) => {
      const events = [];
      await runTurn({
        chatId: CHAT_UUID,
        seed: 'Hi.',
        tools: [],
        model: { providerId: 'local-fake', id: 'fake-model' },
        onEvent: (event) => events.push(event),
        deps: stubDeps(baseUrl),
        ...CHAT_SHAPED,
      });
      const phases = events.filter((e) => e.type === 'phase').map((e) => e.phase);
      assert.ok(phases.includes('generating'), 'expected generating phase');
      assert.ok(phases.includes('thinking'), 'expected thinking phase');
    });
  });

  test('reasoning_end: fires once when the round leaves the reasoning channel', { timeout: 20_000 }, async () => {
    await withFake([{ emit: reasoningThenProseChunks('plan first', 'Done.') }], async (baseUrl) => {
      const events = [];
      await runTurn({
        chatId: CHAT_UUID,
        seed: 'Hi.',
        tools: [],
        model: { providerId: 'local-fake', id: 'fake-model' },
        onEvent: (event) => events.push(event),
        deps: stubDeps(baseUrl),
        ...CHAT_SHAPED,
      });
      const ends = events.filter((e) => e.type === 'reasoning_end');
      assert.equal(ends.length, 1);
      const types = events.map((e) => e.type);
      assert.ok(types.indexOf('thinking') < types.indexOf('reasoning_end'));
      assert.ok(types.indexOf('reasoning_end') < types.lastIndexOf('delta') || types.includes('delta'));
    });
  });

  test('stream_meta: forwards merged usage and stats', { timeout: 20_000 }, async () => {
    const usage = { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 };
    const cli = { transport: 'stream-json', continuation: 'reused', cost_usd: 0.01 };
    await withFake([{ emit: proseSseChunksWithUsage('Hi.', usage, cli) }], async (baseUrl) => {
      const events = [];
      await runTurn({
        chatId: CHAT_UUID,
        seed: 'Hi.',
        tools: [],
        model: { providerId: 'local-fake', id: 'fake-model' },
        onEvent: (event) => events.push(event),
        deps: stubDeps(baseUrl),
        ...CHAT_SHAPED,
      });
      const metas = events.filter((e) => e.type === 'stream_meta');
      assert.ok(metas.length >= 1, 'expected at least one stream_meta');
      const withUsage = metas.find((e) => e.usage?.prompt_tokens === 10);
      assert.ok(withUsage, 'expected usage on stream_meta');
      assert.equal(withUsage.stats?.tokens_per_second, 12);
      assert.equal(withUsage.model, 'fake-model');
      assert.equal(withUsage.finishReason, 'stop');
      const round = events.find(e => e.type === 'round_end');
      assert.deepEqual(round.usage, usage);
      assert.deepEqual(round.runtime, { minnow_cli: cli }, 'board transcripts receive CLI metrics at round boundaries');
    });
  });

  test('round_start and round_end: one pair for a prose round', { timeout: 20_000 }, async () => {
    await withFake([{ emit: proseSseChunks('Hello.') }], async (baseUrl) => {
      const events = [];
      await runTurn({
        chatId: CHAT_UUID,
        seed: 'Hi.',
        tools: [],
        model: { providerId: 'local-fake', id: 'fake-model' },
        onEvent: (event) => events.push(event),
        deps: stubDeps(baseUrl),
        ...CHAT_SHAPED,
      });
      const starts = events.filter((e) => e.type === 'round_start');
      const ends = events.filter((e) => e.type === 'round_end');
      assert.equal(starts.length, 1);
      assert.equal(ends.length, 1);
      assert.equal(starts[0].index, 0);
      assert.equal(ends[0].index, 0);
      assert.equal(ends[0].text, 'Hello.');
      assert.equal(ends[0].toolCallCount, 0);
      assert.equal(typeof ends[0].t0, 'number');
      assert.equal(typeof ends[0].tEnd, 'number');
      assert.ok(ends[0].tFirst === null || typeof ends[0].tFirst === 'number');
    });
  });

  test('stream_meta: estimates output tokens when the provider sends no llama timings (MIN-337)', { timeout: 20_000 }, async () => {
    const args = { timezone: 'Europe/Berlin', format: 'iso-8601-with-offset' };
    await withFake(
      [
        { match: { nth: 0 }, emit: functionCallChunks('get_datetime', args, 'call_dt') },
        { emit: proseSseChunks('It is noon.') },
      ],
      async (baseUrl) => {
        const events = [];
        await runTurn({
          chatId: CHAT_UUID,
          seed: 'What time is it?',
          tools: [DATETIME_TOOL],
          model: { providerId: 'local-fake', id: 'fake-model' },
          onEvent: (event) => events.push(event),
          deps: stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch }),
          execute: async () => ({ content: '2026-09-01T12:00:00.000Z' }),
          ...CHAT_SHAPED,
        });
        const firstEnd = events.findIndex((e) => e.type === 'round_end');
        const toolRoundMetas = events
          .slice(0, firstEnd)
          .filter((e) => e.type === 'stream_meta');
        const last = toolRoundMetas.at(-1);
        const payloadChars = 'get_datetime'.length + JSON.stringify(args).length;
        assert.equal(last?.runtime?.output_tokens_estimate, Math.round(payloadChars / 3));
        assert.equal(last.runtime.timings, undefined, 'estimate must not pose as llama timings');
        const prompt = events.find(event => event.type === 'context_usage');
        assert.equal(last.contextUsage.used, prompt.used + last.runtime.output_tokens_estimate);
        assert.equal(last.contextUsage.isEstimate, true);
        assert.equal(last.usage, undefined);
      },
    );
  });

  test('stream_meta: forwards MTPLX progress before buffered output without billing it', { timeout: 20_000 }, async () => {
    const progress = { completion_tokens: 128, decode_elapsed_s: 2, decode_tok_s: 64 };
    const usage = { prompt_tokens: 10, completion_tokens: 120, total_tokens: 130 };
    const chunks = [
      `data: ${JSON.stringify({ choices: [{ delta: {} }], mtplx_progress: progress })}\n\n`,
      ...proseSseChunksWithUsage('Hi.', usage),
    ];
    await withFake([{ emit: chunks }], async (baseUrl) => {
      const events = [];
      await runTurn({
        chatId: CHAT_UUID,
        seed: 'Hi.',
        tools: [],
        model: { providerId: 'mtplx-local', id: 'fake-model' },
        onEvent: (event) => events.push(event),
        deps: stubDeps(baseUrl),
        ...CHAT_SHAPED,
      });
      const first = events.find((e) => e.type === 'stream_meta');
      assert.deepEqual(first.runtime?.mtplx_progress, progress);
      assert.equal(first.contextUsage.used, events.find(e => e.type === 'context_usage').used + 128);
      assert.equal(first.contextUsage.isEstimate, true);
      assert.equal(events.findLast(e => e.type === 'context_usage').used, 130);
      assert.equal(first.usage, undefined, 'progress must not become billed usage');
      assert.equal(first.runtime?.output_tokens_estimate, undefined, 'no text has streamed yet');
      const metas = events.filter((e) => e.type === 'stream_meta');
      assert.deepEqual(metas.at(-1).runtime?.mtplx_progress, progress, 'ordinary deltas retain native progress');
      assert.deepEqual(events.find((e) => e.type === 'round_end').usage, usage, 'final provider usage is authoritative');
    });
  });

  test('stream_meta: no estimate when llama timings report predicted_n', { timeout: 20_000 }, async () => {
    const chunks = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'Hello there.' } }], timings: { predicted_n: 3 } })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`,
      'event: end\ndata: {"status":"complete"}\n\n',
    ];
    await withFake([{ emit: chunks }], async (baseUrl) => {
      const events = [];
      await runTurn({
        chatId: CHAT_UUID,
        seed: 'Hi.',
        tools: [],
        model: { providerId: 'local-fake', id: 'fake-model' },
        onEvent: (event) => events.push(event),
        deps: stubDeps(baseUrl),
        ...CHAT_SHAPED,
      });
      const metas = events.filter((e) => e.type === 'stream_meta');
      assert.ok(metas.some((e) => e.runtime?.timings?.predicted_n === 3));
      assert.ok(metas.every((e) => e.runtime?.output_tokens_estimate === undefined));
    });
  });

  test('round_end: a tool-call-only round still stamps tFirst (MIN-337)', { timeout: 20_000 }, async () => {
    // Hosted APIs send no llama timings, so client tok/s / TTFT chips hang on tFirst.
    await withFake(
      [
        { match: { nth: 0 }, emit: functionCallChunks('get_datetime', {}, 'call_dt') },
        { emit: proseSseChunks('It is noon.') },
      ],
      async (baseUrl) => {
        const events = [];
        await runTurn({
          chatId: CHAT_UUID,
          seed: 'What time is it?',
          tools: [DATETIME_TOOL],
          model: { providerId: 'local-fake', id: 'fake-model' },
          onEvent: (event) => events.push(event),
          deps: stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch }),
          execute: async () => ({ content: '2026-09-01T12:00:00.000Z' }),
          ...CHAT_SHAPED,
        });
        const ends = events.filter((e) => e.type === 'round_end');
        assert.equal(ends.length, 2);
        assert.equal(ends[0].toolCallCount, 1);
        assert.equal(ends[0].text, '');
        for (const end of ends) {
          assert.equal(typeof end.tFirst, 'number');
          assert.ok(end.tFirst >= end.t0 && end.tFirst <= end.tEnd);
        }
      },
    );
  });

  test('ordering: round_start then reasoning_end then tools then round_end', { timeout: 20_000 }, async () => {
    await withFake(
      [
        {
          match: { nth: 0 },
          emit: reasoningThenToolChunks('think', 'get_datetime', {}, 'call_dt'),
        },
        { emit: proseSseChunks('It is noon.') },
      ],
      async (baseUrl) => {
        const events = [];
        await runTurn({
          chatId: CHAT_UUID,
          seed: 'What time is it?',
          tools: [DATETIME_TOOL],
          model: { providerId: 'local-fake', id: 'fake-model' },
          onEvent: (event) => events.push(event),
          deps: stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch }),
          execute: async () => ({ content: '2026-09-01T12:00:00.000Z' }),
          ...CHAT_SHAPED,
        });
        const types = events.map((e) => e.type);
        const start0 = types.indexOf('round_start');
        const reasoningEnd = types.indexOf('reasoning_end');
        const streaming = types.indexOf('tool_streaming');
        const call = types.indexOf('tool_call');
        const result = types.indexOf('tool_result');
        const end0 = types.indexOf('round_end');
        assert.ok(start0 !== -1 && end0 !== -1);
        assert.ok(start0 < reasoningEnd, 'round_start before reasoning_end');
        assert.ok(reasoningEnd < call, 'reasoning_end before tool_call');
        if (streaming !== -1) {
          assert.ok(reasoningEnd <= streaming, 'reasoning_end before or at tool_streaming');
          assert.ok(streaming < call, 'tool_streaming before tool_call');
        }
        assert.ok(call < result, 'tool_call before tool_result');
        assert.ok(result < end0, 'tool_result before round_end');
        assert.equal(events[end0].toolCallCount, 1);
      },
    );
  });

  // One read() can carry the last reasoning token and the first tool-call delta.
  // A thinking event published after reasoning_end reopens the live "Thinking…"
  // row on the client, which then sits there while the arguments stream.
  for (const [label, toolEvent] of [
    ['native tool_calls', { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_dt', type: 'function', function: { name: 'get_datetime', arguments: '' } }] } }] }],
    ['tool envelope in reasoning', { choices: [{ delta: { reasoning_content: ' Now.<tool_call>{"name":"get_datetime","arguments":' } }] }],
  ]) {
    test(`no thinking after reasoning_end when reasoning and ${label} share a read`, { timeout: 20_000 }, async () => {
      const events = [];
      const sse = (chunk) => `data: ${JSON.stringify(chunk)}\n\n`;
      const reads = [
        sse({ choices: [{ delta: { reasoning_content: 'I should check the clock.' } }] }),
        sse({ choices: [{ delta: { reasoning_content: ' Calling it.' } }] }) + sse(toolEvent),
        label === 'native tool_calls'
          ? sse({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{}' } }] } }] })
          : sse({ choices: [{ delta: { reasoning_content: '{}}</tool_call>' } }] }),
        sse({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
      ];
      await withFake([{ emit: proseSseChunks('It is noon.') }], async (baseUrl) => {
        let requests = 0;
        await runTurn({
          chatId: CHAT_UUID,
          seed: 'What time is it?',
          tools: [DATETIME_TOOL],
          model: { providerId: 'local-fake', id: 'fake-model' },
          onEvent: (event) => events.push(event),
          deps: stubDeps(baseUrl, {
            runHeadlessToolBatch: passthroughBatch,
            postChatCompletions: async (...args) => {
              if (requests++ > 0) return postChatCompletionsHttp(...args);
              let index = 0;
              return new Response(new ReadableStream({
                pull(controller) {
                  if (index < reads.length) controller.enqueue(new TextEncoder().encode(reads[index++]));
                  else controller.close();
                },
              }, { highWaterMark: 0 }));
            },
          }),
          execute: async () => ({ content: 'noon' }),
          ...CHAT_SHAPED,
        });
      });
      const firstRound = events.slice(0, events.findIndex((e) => e.type === 'round_end'));
      const types = firstRound.map((e) => e.type);
      const reasoningEnd = types.indexOf('reasoning_end');
      assert.ok(reasoningEnd !== -1, 'expected reasoning_end');
      assert.deepEqual(types.slice(reasoningEnd).filter((t) => t === 'thinking'), [], `thinking after reasoning_end: ${types.join(',')}`);
      const lastThinking = firstRound.filter((e) => e.type === 'thinking').at(-1);
      assert.match(String(lastThinking?.text), /Calling it\./, 'the last reasoning token still reaches the client');
      assert.ok(types.indexOf('tool_streaming') > reasoningEnd);
    });
  }

  for (const [format, fragments] of [
    ['JSON', ['<tool_', 'call>{"name":"get_date', 'time","arguments":', '{}}</tool_call>']],
    ['Qwen XML', ['<tool_', 'call><function=get_date', 'time>', '</function></tool_call>']],
    ['bare Qwen XML', ['<func', 'tion=get_date', 'time>', '{}</function>']],
    ['Harmony', ['<|channel|>commentary to=functions.get_date', 'time<|message|>', '{}<|call|>']],
  ]) {
    test(`content ${format} signals tool streaming before the envelope closes`, { timeout: 20_000 }, async () => {
      const events = [];
      let checkedPartial = false;
      const chunks = ['Checking the clock.', ...fragments];
      await withFake([{ emit: proseSseChunks('It is noon.') }], async (baseUrl) => {
        let requests = 0;
        await runTurn({
          chatId: CHAT_UUID,
          seed: 'What time is it?',
          tools: [DATETIME_TOOL],
          model: { providerId: 'local-fake', id: 'fake-model' },
          onEvent: (event) => events.push(event),
          deps: stubDeps(baseUrl, {
            runHeadlessToolBatch: passthroughBatch,
            postChatCompletions: async (...args) => {
              if (requests++ > 0) return postChatCompletionsHttp(...args);
              let index = 0;
              return new Response(new ReadableStream({
                pull(controller) {
                  if (index === chunks.length - 1) {
                    // The previous pull named the function, but arguments and
                    // the closing envelope have not reached the runner yet.
                    checkedPartial = true;
                    assert.equal(events.find((e) => e.type === 'tool_streaming')?.name, 'get_datetime');
                    assert.equal(events.some((e) => e.type === 'tool_call'), false);
                  }
                  if (index < chunks.length) {
                    const chunk = { choices: [{ delta: { content: chunks[index++] } }] };
                    controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`));
                  } else {
                    controller.close();
                  }
                },
              }, { highWaterMark: 0 }));
            },
          }),
          execute: async () => ({ content: 'noon' }),
          ...CHAT_SHAPED,
        });
      });
      assert.ok(checkedPartial);
      assert.equal(events.find((e) => e.type === 'tool_call')?.name, 'get_datetime');
      assert.ok(events.some((e) => e.type === 'tool_result'));
      assert.ok(events.filter((e) => e.type === 'delta').every((e) => !e.text.includes('<tool_')));
    });
  }

  test('recovers a JSON tool_call from native reasoning_content (MTPLX)', { timeout: 20_000 }, async () => {
    await withFake(
      [
        {
          match: { nth: 0 },
          emit: reasoningXmlToolChunks('I should check the clock.', 'get_datetime', {}),
        },
        { emit: proseSseChunks('It is noon.') },
      ],
      async (baseUrl) => {
        const events = [];
        await runTurn({
          chatId: CHAT_UUID,
          seed: 'What time is it?',
          tools: [DATETIME_TOOL],
          model: { providerId: 'local-fake', id: 'fake-model' },
          onEvent: (event) => events.push(event),
          deps: stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch }),
          execute: async () => ({ content: '2026-09-01T12:00:00.000Z' }),
          ...CHAT_SHAPED,
        });
        const thinking = events.filter((e) => e.type === 'thinking').at(-1);
        assert.equal(thinking?.text?.includes('tool_call'), false, 'markup must not stay in Thoughts');
        assert.match(String(thinking?.text ?? ''), /I should check the clock/);
        const streaming = events.find((e) => e.type === 'tool_streaming');
        assert.equal(streaming?.name, 'get_datetime');
        const call = events.find((e) => e.type === 'tool_call');
        assert.equal(call?.name, 'get_datetime');
        const result = events.find((e) => e.type === 'tool_result');
        assert.ok(result, 'tool must execute');
      },
    );
  });

  test('recovers a Qwen XML tool_call from native reasoning_content', { timeout: 20_000 }, async () => {
    await withFake(
      [
        {
          match: { nth: 0 },
          emit: reasoningQwenXmlToolChunks('Need the clock.', 'get_datetime'),
        },
        { emit: proseSseChunks('It is noon.') },
      ],
      async (baseUrl) => {
        const events = [];
        await runTurn({
          chatId: CHAT_UUID,
          seed: 'What time is it?',
          tools: [DATETIME_TOOL],
          model: { providerId: 'local-fake', id: 'fake-model' },
          onEvent: (event) => events.push(event),
          deps: stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch }),
          execute: async () => ({ content: '2026-09-01T12:00:00.000Z' }),
          ...CHAT_SHAPED,
        });
        const thinking = events.filter((e) => e.type === 'thinking').at(-1);
        assert.equal(thinking?.text?.includes('function='), false);
        assert.equal(events.some((e) => e.type === 'tool_call' && e.name === 'get_datetime'), true);
      },
    );
  });

  test('tool_result carries attachments and codeChange', { timeout: 20_000 }, async () => {
    await withFake(
      [
        {
          match: { nth: 0 },
          emit: functionCallChunks('get_datetime', {}, 'call_dt'),
        },
        { emit: proseSseChunks('It is noon.') },
      ],
      async (baseUrl) => {
        const events = [];
        await runTurn({
          chatId: CHAT_UUID,
          seed: 'What time is it?',
          tools: [DATETIME_TOOL],
          model: { providerId: 'local-fake', id: 'fake-model' },
          onEvent: (event) => events.push(event),
          deps: stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch }),
          execute: async () => ({
            content: 'noon',
            attachments: [{ kind: 'image', url: 'data:image/png;base64,xx' }],
            codeChange: { additions: 1, deletions: 0 },
          }),
          ...CHAT_SHAPED,
        });
        const result = events.find((e) => e.type === 'tool_result');
        assert.ok(result);
        assert.equal(result.content, 'noon');
        assert.equal(result.attachments.length, 1);
        assert.equal(result.codeChange.additions, 1);
      },
    );
  });

  test('tool_result fires for a parseError outcome', { timeout: 20_000 }, async () => {
    await withFake(
      [
        {
          match: { nth: 0 },
          emit: functionCallChunks('get_datetime', '{', 'call_bad'),
        },
        { emit: proseSseChunks('Recovered.') },
      ],
      async (baseUrl) => {
        let executed = 0;
        const events = [];
        await runTurn({
          chatId: CHAT_UUID,
          seed: 'Call it.',
          tools: [DATETIME_TOOL],
          model: { providerId: 'local-fake', id: 'fake-model' },
          onEvent: (event) => events.push(event),
          deps: stubDeps(baseUrl, {
            runHeadlessToolBatch: (opts) =>
              executeToolCallBatch({ ...opts, constrained: true }),
          }),
          execute: async () => {
            executed += 1;
            return { content: 'should not run' };
          },
          ...CHAT_SHAPED,
        });
        assert.equal(executed, 0, 'parseError must not call execute');
        const result = events.find((e) => e.type === 'tool_result' && e.id === 'call_bad');
        assert.ok(result, 'parseError must still emit tool_result');
        assert.equal(result.isError, true);
        assert.match(String(result.content), /JSON/i);
      },
    );
  });

  test('tool_result fires for an abort-fill outcome', { timeout: 20_000 }, async () => {
    await withFake(
      [
        {
          match: { nth: 0 },
          emit: functionCallChunks('get_datetime', {}, 'call_aborted'),
        },
        { emit: proseSseChunks('Stopped.') },
      ],
      async (baseUrl) => {
        let executed = 0;
        const events = [];
        const aborted = new AbortController();
        aborted.abort();
        await runTurn({
          chatId: CHAT_UUID,
          seed: 'Call it.',
          tools: [DATETIME_TOOL],
          model: { providerId: 'local-fake', id: 'fake-model' },
          onEvent: (event) => events.push(event),
          deps: stubDeps(baseUrl, {
            runHeadlessToolBatch: (opts) =>
              executeToolCallBatch({ ...opts, signal: aborted.signal }),
          }),
          execute: async () => {
            executed += 1;
            return { content: 'should not run' };
          },
          ...CHAT_SHAPED,
        });
        assert.equal(executed, 0, 'abort fill must not call execute');
        const result = events.find((e) => e.type === 'tool_result' && e.id === 'call_aborted');
        assert.ok(result, 'abort fill must still emit tool_result');
        assert.equal(result.content, STOPPED_TOOL_MSG);
        assert.equal(result.isError, true);
      },
    );
  });

  function burstProseChunks(parts, finishReason = 'stop') {
    // One TCP dump of many content deltas — used to leave the UI on the first word.
    return [
      ...parts.map((text) => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`),
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: finishReason }] })}\n\n`,
      'event: end\ndata: {"status":"complete"}\n\n',
    ];
  }

  function proseThenToolArgChunks(proseParts, name, argFragments, toolCallId = 'call_save') {
    // Prose first, then a long argument stream (the save_file screenshot case).
    const chunks = proseParts.map(
      (text) => `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`,
    );
    chunks.push(
      `data: ${JSON.stringify({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: toolCallId,
                  type: 'function',
                  function: { name, arguments: '' },
                },
              ],
            },
          },
        ],
      })}\n\n`,
    );
    for (const frag of argFragments) {
      chunks.push(
        `data: ${JSON.stringify({
          choices: [
            {
              delta: {
                tool_calls: [{ index: 0, function: { arguments: frag } }],
              },
            },
          ],
        })}\n\n`,
      );
    }
    chunks.push(
      `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\n`,
    );
    chunks.push('event: end\ndata: {"status":"complete"}\n\n');
    return chunks;
  }

  test('burst content deltas emit the full prose, not only the first token', { timeout: 20_000 }, async () => {
    // Leading-only persist used to paint "Paths" and drop the rest of this burst.
    const parts = ['Paths', ' verified.', ' Writing the plan file now.'];
    const full = parts.join('');
    await withFake([{ emit: burstProseChunks(parts) }], async (baseUrl) => {
      const events = [];
      await runTurn({
        chatId: CHAT_UUID,
        seed: 'Write the plan.',
        tools: [],
        model: { providerId: 'local-fake', id: 'fake-model' },
        onEvent: (event) => events.push(event),
        deps: stubDeps(baseUrl),
        ...CHAT_SHAPED,
      });
      const deltas = events.filter((e) => e.type === 'delta').map((e) => e.text);
      assert.ok(
        deltas.some((text) => text === full),
        `expected a live delta with full prose, got ${JSON.stringify(deltas)}`,
      );
    });
  });

  test('full prose is live before a long tool-argument stream finishes', { timeout: 20_000 }, async () => {
    // Screenshot case: first word + Calling… until save_file args finished.
    const parts = ['Paths', ' verified.', ' Writing the plan file now.'];
    const full = parts.join('');
    const argFrags = ['{"path":', '"documentation/plans/x.md",', '"content":"', 'x'.repeat(200), '"}'];
    await withFake(
      [
        { match: { nth: 0 }, emit: proseThenToolArgChunks(parts, 'get_datetime', argFrags, 'call_dt') },
        { emit: proseSseChunks('Done.') },
      ],
      async (baseUrl) => {
        const events = [];
        let proseBeforeExecute = '';
        await runTurn({
          chatId: CHAT_UUID,
          seed: 'Write the plan.',
          tools: [DATETIME_TOOL],
          model: { providerId: 'local-fake', id: 'fake-model' },
          onEvent: (event) => events.push(event),
          deps: stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch }),
          execute: async () => {
            const deltas = events.filter((e) => e.type === 'delta').map((e) => e.text);
            proseBeforeExecute = deltas.find((text) => text === full) ?? deltas[deltas.length - 1] ?? '';
            return { content: 'ok' };
          },
          ...CHAT_SHAPED,
        });
        assert.equal(proseBeforeExecute, full, 'full prose must be live before execute');
        const streamingAt = events.findIndex((e) => e.type === 'tool_streaming');
        assert.ok(streamingAt >= 0, 'expected tool_streaming');
        const deltasBeforeStreaming = events
          .slice(0, streamingAt + 1)
          .filter((e) => e.type === 'delta')
          .map((e) => e.text);
        assert.ok(
          deltasBeforeStreaming.includes(full),
          `expected full prose at or before tool_streaming, got ${JSON.stringify(deltasBeforeStreaming)}`,
        );
      },
    );
  });
});

test('identical tool and reasoning progress is emitted again in each model round', async () => {
  await withFake([
    { match: { nth: 0 }, emit: reasoningThenToolChunks('Checking.', 'get_datetime', {}, 'first') },
    { match: { nth: 1 }, emit: reasoningThenToolChunks('Checking.', 'get_datetime', {}, 'second') },
    { emit: proseSseChunks('Done.') },
  ], async baseUrl => {
    const events = [];
    await runTurn({ chatId: CHAT_UUID, seed: 'Check twice.', tools: [DATETIME_TOOL],
      model: { providerId: 'local-fake', id: 'fake-model' }, onEvent: event => events.push(event),
      deps: stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch }),
      execute: async () => ({ content: String(Date.now()) }), ...CHAT_SHAPED });
    assert.equal(events.filter(e => e.type === 'tool_streaming' && e.name === 'get_datetime').length, 2);
    assert.equal(events.filter(e => e.type === 'thinking' && e.text === 'Checking.').length, 2);
  });
});

for (const [name, content] of [
  ['Harmony analysis', '<|channel|>analysis<|message|>Checking.<tool_call>{"name":"get_datetime","arguments":{}}</tool_call><|end|>'],
  ['bare Qwen function', '<think>Checking.<function=get_datetime>{}</function></think>'],
]) test(`${name} keeps tool envelopes out of Thoughts`, async () => {
  await withFake([{ match: { nth: 0 }, emit: proseSseChunks(content) }, { emit: proseSseChunks('Done.') }], async baseUrl => {
    const events = [];
    await runTurn({ chatId: CHAT_UUID, seed: 'Check.', tools: [DATETIME_TOOL],
      model: { providerId: 'local-fake', id: 'fake-model' }, onEvent: event => events.push(event),
      deps: stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch }),
      execute: async () => ({ content: 'noon' }), ...CHAT_SHAPED });
    assert.equal(events.find(e => e.type === 'tool_streaming')?.name, 'get_datetime');
    assert.equal(events.find(e => e.type === 'tool_call')?.name, 'get_datetime');
    assert.ok(events.filter(e => e.type === 'thinking').every(e => !/<tool_call>|<function=/.test(e.text)));
  });
});


test('interleaved reasoning gets an end event for each phase', async () => {
  const emit = [
    { reasoning_content: 'First.' }, { content: 'Checking.' },
    { reasoning_content: ' Second.' }, { content: ' Done.' },
  ].map(delta => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
  await withFake([{ emit }], async baseUrl => {
    const events = [];
    await runTurn({ chatId: CHAT_UUID, seed: 'Check.', tools: [],
      model: { providerId: 'local-fake', id: 'fake-model' }, onEvent: event => events.push(event),
      deps: stubDeps(baseUrl), ...CHAT_SHAPED });
    assert.equal(events.filter(e => e.type === 'reasoning_end').length, 2);
    assert.equal(events.filter(e => e.type === 'thinking').at(-1).text, 'First. Second.');
  });
});

describe('live context follows the current provider request', () => {
  const chunk = value => 'data: ' + JSON.stringify(value) + '\n\n';
  const fixtures = [
    ['llama-cpp-local', 'Qwen3.5-9B', { prompt_progress: { cache: 468, processed: 980, total: 984 },
      timings: { cache_n: 468, prompt_n: 512, predicted_n: 0 } }, { timings: { prompt_n: 516, predicted_n: 12 } }, 980, 996],
    ['mlx-lm-local', 'gemma', { prompt_progress: { cache: 0, processed: 512, total: 1024 } },
      { usage: { prompt_tokens: 1024, completion_tokens: 19 } }, 512, 1043],
    ['openai', 'gpt-4o', {}, { usage: { prompt_tokens: 3000, completion_tokens: 28 } }, null, 3028],
    ['anthropic', 'sonnet', { usage: { prompt_tokens: 1800 } }, { usage: { completion_tokens: 34 } }, 1800, 1834],
    ['codex-cli', 'codex', {}, { minnow_cli: { context: { used: 22_000, limit: 200_000 } },
      usage: { total_tokens: 73_000, last_request_usage: null } }, null, 22_000],
    ...['claude-code-cli', 'cursor-agent-cli', 'antigravity-cli'].map(id => [id, 'fixture', {},
      { usage: { prompt_tokens: 42_000, completion_tokens: 200, total_tokens: 42_200,
        last_request_usage: { prompt_tokens: 24_000, completion_tokens: 75 } } }, null, 24_075]),
  ];
  for (const [providerId, id, first, last, prefill, final] of fixtures) {
    test(providerId + ' / ' + id, async () => {
      const events = [];
      const result = await runTurn({
        chatId: CHAT_UUID, seed: 'Count.', tools: [], model: { providerId, id },
        limits: { modelContextLimit: 94_208 }, ...CHAT_SHAPED, onEvent: event => events.push(event),
        deps: stubDeps('http://127.0.0.1:9', { postChatCompletions: async () => new Response([
          chunk({ choices: [{ delta: {} }], ...first }),
          chunk({ choices: [{ delta: { content: 'Done.' }, finish_reason: 'stop' }], ...last }),
          'data: [DONE]\n\n',
        ].join(''), { headers: { 'Content-Type': 'text/event-stream' } }) }),
      });
      assert.notEqual(result.outcome, 'crashed', result.error);
      const ticks = events.filter(e => e.type === 'stream_meta');
      if (prefill != null) assert.equal(ticks[0].contextUsage.used, prefill);
      assert.equal(ticks.at(-1).contextUsage.used, final);
      const saved = events.findLast(e => e.type === 'context_usage');
      assert.equal(saved.used, final);
      assert.equal(saved.limit, providerId === 'codex-cli' ? 200_000 : 94_208);
      assert.equal(saved.isEstimate, false);
      if (providerId === 'codex-cli') {
        assert.equal(ticks.at(-1).contextUsage.compressAtTokens, 160_000);
        assert.equal(saved.compressAtTokens, 160_000);
      }
    });
  }
});
