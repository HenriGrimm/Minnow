/**
 * P2-B — `runTurn()` board-agnostic entry (MIN-699).
 *
 * Plain `node --test` like P2-A. Fake host is `scripts/fake-model-server.mjs`.
 */
import assert from 'node:assert/strict';
import { createPauseGate } from '../../server/runner/pause-gate.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';
import {
  createFakeModelServer,
  proseSseChunks,
} from '../../scripts/fake-model-server.mjs';
import {
  createMemoryTranscriptStore,
  DEFAULT_REPORT_TOOL_NAME,
  ASK_QUESTION_TOOL_NAME,
  ASK_QUESTION_TIMEOUT_ERROR,
  ASK_QUESTION_UNAVAILABLE_ERROR,
  DEFAULT_ASK_TIMEOUT_MS,
  postChatCompletionsHttp,
  resolveTurnTools,
  runHeadlessToolBatchStub,
  runTurn,
  buildOpeningMessages,
} from '../../server/runner/index.js';
import {
  INTENT_TO_ACT_RETRY_INSTRUCTION,
  SUB_AGENT_TOOL_USE_NUDGE_INSTRUCTION,
  WORK_AGENT_TRUNCATION_CONTINUE_INSTRUCTION,
} from '../../server/runner/turn-continuation.js';
import { withSubAgentReportTool } from '../../server/chats/sub-agent-report-tool.js';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const RUN_TURN_JS = path.join(PROJECT_ROOT, 'server', 'runner', 'run-turn.js');

/** Hardcoded UUID — proves chatId is opaque, not a board lookup. */
const CHAT_UUID = '550e8400-e29b-41d4-a716-446655440000';

const ASK_QUESTION_TOOL = {
  type: 'function',
  function: {
    name: 'ask_question',
    description: 'Ask the user a question',
    parameters: {
      type: 'object',
      properties: { prompt: { type: 'string' } },
      required: ['prompt'],
    },
  },
};

/**
 * OpenAI-v1 tool-call SSE, same shape as the fake host's report_outcome helper
 * but with an injected tool name so this suite never hardcodes a role tool.
 * @param {string} name
 * @param {unknown} args
 * @param {string} [toolCallId]
 */
function functionCallChunks(name, args, toolCallId = 'call_report') {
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

/**
 * The same tool-call stream, but with the provider reporting usage on the
 * finish chunk — which is where OpenAI-v1 puts it.
 *
 * @param {string} name
 * @param {unknown} args
 * @param {Record<string, number>} usage
 */
function functionCallChunksWithUsage(name, args, usage) {
  const chunks = functionCallChunks(name, args);
  const finish = JSON.stringify({
    choices: [{ delta: {}, finish_reason: 'tool_calls' }],
    usage,
  });
  // Replace the finish chunk; keep the delta and the end event around it.
  return [chunks[0], `data: ${finish}\n\n`, chunks[2]];
}

/** P2-D will replace this. Tests that need execute to run inject it. */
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
    runHeadlessToolBatch: runHeadlessToolBatchStub,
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

/**
 * @param {unknown[]} scenario
 * @param {(baseUrl: string, fake: ReturnType<typeof createFakeModelServer>) => Promise<void>} fn
 */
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

test('pool selection and failover emit actual model assignments without evaluator noise', async () => {
  const control = payload => `data: ${JSON.stringify({ minnow_router: payload, choices: [] })}\n\n`;
  await withFake([{ emit: [
    control({ routerId: 'pool', phase: 'evaluated' }),
    control({ routerId: 'pool', phase: 'loading', providerId: 'library', modelId: 'entry' }),
    control({ routerId: 'pool', phase: 'generating', providerId: 'host-a', modelId: 'model-a', reasoning: 'high', reasoningStatus: 'applied', reset: false }),
    control({ routerId: 'pool', phase: 'generating', providerId: 'minnow-library', modelId: 'library-entry', resolvedProviderId: 'host-b', resolvedModelId: 'model-b', reset: true, warning: 'Failover' }),
    ...proseSseChunks('Finished.'),
  ] }], async baseUrl => {
    const events = [];
    await runTurn({ chatId: CHAT_UUID, seed: 'Build', tools: [],
      model: { providerId: 'minnow-router', id: 'pool' }, deps: stubDeps(baseUrl),
      injectReportTool: false, nudgeToolUse: false, finalizeStructuredOutcome: false,
      onEvent: event => events.push(event),
    });
    assert.deepEqual(events.filter(e => e.type === 'model_selected'), [
      { type: 'model_selected', providerId: 'host-a', modelId: 'model-a', routerId: 'pool', reasoning: 'high', reasoningStatus: 'applied' },
      { type: 'model_selected', providerId: 'host-b', modelId: 'model-b', routerId: 'pool' },
    ]);
    assert.ok(events.some(e => e.type === 'response_restart'));
  });
});

test('CLI phase hints reach the runner presentation before streamed model text', async () => {
  const phase = value => `data: ${JSON.stringify({ minnow_agent_cli: { phase: value }, choices: [{ delta: {} }] })}\n\n`;
  const events = [];
  const result = await runTurn({ chatId: CHAT_UUID, seed: 'Build', tools: [],
    model: { providerId: 'codex-cli', id: 'fixture' }, injectReportTool: false,
    nudgeToolUse: false, finalizeStructuredOutcome: false,
    deps: stubDeps('', {
      resolveProvider: async () => ({ id: 'codex-cli', apiKind: 'agent-cli-v1' }),
      postChatCompletions: async () => new Response([phase('thinking'), phase('generating'), ...proseSseChunks('Done.')].join(''), {
        headers: { 'Content-Type': 'text/event-stream' },
      }),
    }),
    onEvent: event => events.push(event),
  });
  assert.equal(result.outcome, 'no_report', result.error);
  const thinking = events.findIndex(event => event.type === 'phase' && event.phase === 'thinking');
  const generating = events.findIndex((event, index) => index > thinking && event.type === 'phase' && event.phase === 'generating');
  assert.ok(thinking >= 0 && thinking < generating && generating < events.findIndex(event => event.type === 'delta'));
});

test('prose after a CLI thinking block with no visible reasoning announces generating again', async () => {
  const phase = value => `data: ${JSON.stringify({ minnow_agent_cli: { phase: value }, choices: [{ delta: {} }] })}\n\n`;
  const content = value => `data: ${JSON.stringify({ choices: [{ delta: { content: value } }] })}\n\n`;
  const events = [];
  const result = await runTurn({ chatId: CHAT_UUID, seed: 'Build', tools: [],
    model: { providerId: 'claude-cli', id: 'fixture' }, injectReportTool: false,
    nudgeToolUse: false, finalizeStructuredOutcome: false,
    deps: stubDeps('', {
      resolveProvider: async () => ({ id: 'claude-cli', apiKind: 'agent-cli-v1' }),
      postChatCompletions: async () => new Response([
        content('Checking the docks. '), phase('thinking'), content('All four render.'),
        `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`, 'data: [DONE]\n\n',
      ].join(''), { headers: { 'Content-Type': 'text/event-stream' } }),
    }),
    onEvent: event => events.push(event),
  });
  assert.equal(result.outcome, 'no_report', result.error);
  const phases = events.filter(event => event.type === 'phase').map(event => event.phase);
  assert.equal(phases.at(-1), 'generating', `phases: ${phases.join(', ')}`);
  assert.ok(phases.lastIndexOf('thinking') < phases.lastIndexOf('generating'));
});

test('prose snapshots replace cumulative text while preserving reasoning, tools and persisted history', async () => {
  const delta = value => `data: ${JSON.stringify({ choices: [{ delta: value }] })}\n\n`;
  const snapshot = `data: ${JSON.stringify({ minnow_text_snapshot: { version: 1, content: 'Correct.' } })}\n\n`;
  const tool = { type: 'function', function: { name: 'read_page', parameters: { type: 'object' } } };
  await withFake([
    { match: { nth: 0 }, emit: [delta({ reasoning: 'Checking.' }), delta({ content: 'Wrong.' }), snapshot, snapshot,
      ...functionCallChunks('read_page', { path: 'a' })] },
    { match: { nth: 1 }, emit: proseSseChunks('Finished.') },
  ], async (baseUrl, fake) => {
    const events = [], transcript = createMemoryTranscriptStore();
    await runTurn({ chatId: CHAT_UUID, seed: 'Check', tools: [tool], lazyTools: false, transcript,
      limits: { maxTurns: 3 }, injectReportTool: false, nudgeToolUse: false, finalizeStructuredOutcome: false,
      model: { providerId: 'local-fake', id: 'fixture' },
      deps: stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch }), execute: async () => ({ content: 'Read once.' }),
      onEvent: event => events.push(event),
    });
    const round = events.find(event => event.type === 'round_end');
    assert.equal(round.text, 'Correct.');
    assert.equal(round.reasoning, 'Checking.');
    assert.equal(round.toolCallCount, 1);
    assert.equal(events.some(event => event.type === 'response_restart'), false);
    assert.ok(events.some(event => event.type === 'delta' && event.text === 'Correct.'));
    assert.equal(events.some(event => event.type === 'delta' && event.text.includes('Wrong.Correct.')), false);
    const requests = fake.requests.filter(row => row.pathname === '/v1/chat/completions');
    assert.equal(requests[1].body.messages.find(row => row.tool_calls?.length).content, 'Correct.');
    const saved = await transcript.load(CHAT_UUID);
    assert.equal(saved.messages.find(row => row.tool_calls?.length).content, 'Correct.');
  });
});

test('signed Anthropic blocks survive a tool round and reach the next request unchanged', async () => {
  const blocks = [
    { type: 'thinking', thinking: '  Check pricing.\n\n\nThen compare.  ', signature: 'sig-1' },
    { type: 'redacted_thinking', data: 'opaque-data' },
    { type: 'thinking', thinking: 'Use the page tool.', signature: 'sig-2' },
  ];
  const reasoning = blocks.filter(b => b.type === 'thinking').map(b => b.thinking).join('');
  const delta = value => `data: ${JSON.stringify({ choices: [{ delta: value }] })}\n\n`;
  const tool = { type: 'function', function: { name: 'read_page', parameters: { type: 'object' } } };
  await withFake([
    { match: { nth: 0 }, emit: [delta({ reasoning, reasoning_format: 'summary' }), ...blocks.map(b => delta({ reasoning_blocks: [b] })), ...functionCallChunks('read_page', {})] },
    { match: { nth: 1 }, emit: proseSseChunks('Finished.') },
  ], async (baseUrl, fake) => {
    const events = [];
    await runTurn({ chatId: CHAT_UUID, seed: 'Check pricing', tools: [tool], lazyTools: false,
      limits: { maxTurns: 3 }, injectReportTool: false, nudgeToolUse: false, finalizeStructuredOutcome: false,
      model: { providerId: 'local-fake', id: 'claude-opus-5' },
      deps: stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch }),
      execute: async () => ({ content: '$20' }), onEvent: event => events.push(event),
    });
    const requests = fake.requests.filter(row => row.pathname === '/v1/chat/completions');
    const replay = requests[1].body.messages.find(row => row.tool_calls?.length);
    assert.deepEqual(replay.reasoning_blocks, blocks);
    assert.deepEqual(events.find(e => e.type === 'round_end').reasoningBlocks, blocks);
    assert.equal(events.find(e => e.type === 'round_end').reasoningFormat, 'summary');
    assert.equal(events.find(e => e.type === 'thinking').reasoningFormat, 'summary');
    assert.equal(events.filter(e => e.type === 'round_end')[1].reasoningFormat, undefined);
    assert.ok(events.some(e => e.type === 'thinking' && e.text.includes('Check pricing')));
  });
});

test('streamed write progress exposes only a basename and size', async () => {
  const args = { path: 'private\\notes.txt', content: 'private body' };
  await withFake([
    { match: { nth: 0 }, emit: functionCallChunks('save_file', args) },
    { match: { nth: 1 }, emit: proseSseChunks('Finished.') },
  ], async baseUrl => {
    const updates = [];
    await runTurn({ chatId: CHAT_UUID, seed: 'Write', tools: [{ type: 'function', function: { name: 'save_file' } }],
      model: { providerId: 'local-fake', id: 'test-model' }, streamToolProgress: true,
      deps: stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch }),
      execute: async () => ({ content: 'Saved' }),
      injectReportTool: false, nudgeToolUse: false, finalizeStructuredOutcome: false,
      onEvent: event => { if (event.type === 'tool_streaming') updates.push(event); },
    });
    assert.equal(updates[0].fileName, 'notes.txt');
    assert.equal(updates[0].argumentChars, JSON.stringify(args).length);
    assert.doesNotMatch(JSON.stringify(updates), /private/);
  });
});

test('agent CLI tool input progress reports the full size and file name, not the opening alone', async () => {
  const cli = value => `data: ${JSON.stringify({ minnow_agent_cli: value, choices: [{ delta: {} }] })}\n\n`;
  const updates = [];
  const result = await runTurn({ chatId: CHAT_UUID, seed: 'Write', tools: [],
    model: { providerId: 'claude-cli', id: 'fixture' }, streamToolProgress: true,
    injectReportTool: false, nudgeToolUse: false, finalizeStructuredOutcome: false,
    deps: stubDeps('', {
      resolveProvider: async () => ({ id: 'claude-cli', apiKind: 'agent-cli-v1' }),
      postChatCompletions: async () => new Response([
        cli({ phase: 'tools', toolName: 'save_file', argumentChars: 40960, argumentsHead: '{"path":"site\\\\index.html","content":"<!doc' }),
        ...proseSseChunks('Done.'),
      ].join(''), { headers: { 'Content-Type': 'text/event-stream' } }),
    }),
    onEvent: event => { if (event.type === 'tool_streaming') updates.push(event); },
  });
  assert.equal(result.outcome, 'no_report', result.error);
  assert.deepEqual(updates[0], { type: 'tool_streaming', name: 'save_file', argumentChars: 40960, fileName: 'index.html' });
});

test('runner timings cover model, tools, refresh and between-round gaps without payloads', async () => {
  await withFake([
    { match: { nth: 0 }, emit: functionCallChunks('read_file', { path: 'private-path' }) },
    { match: { nth: 1 }, emit: proseSseChunks('Finished.') },
  ], async baseUrl => {
    const timings = [];
    await runTurn({ chatId: CHAT_UUID, seed: 'Read file', tools: [{ type: 'function', function: { name: 'read_file' } }],
      model: { providerId: 'local-fake', id: 'test-model' },
      deps: stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch }),
      execute: async () => ({ content: 'private contents' }),
      injectReportTool: false, nudgeToolUse: false, finalizeStructuredOutcome: false,
      onEvent: event => { if (event.type === 'runner_timing') timings.push(event); },
    });
    for (const stage of ['setup', 'request_headers', 'model_round', 'tool', 'tool_batch', 'between_rounds', 'turn']) {
      assert.ok(timings.some(event => event.stage === stage), stage);
    }
    assert.ok(timings.every(event => event.durationMs >= 0 && Number.isFinite(event.durationMs)));
    assert.doesNotMatch(JSON.stringify(timings), /private/);
  });
});

test('browser failure advice leaves later probes available', async () => {
  const scenario = Array.from({ length: 4 }, (_, i) => ({ match: { nth: i }, emit: functionCallChunks('browser_eval', { expression: `probe${i}` }, `call_${i}`) }));
  scenario.push({ match: { nth: 4 }, emit: proseSseChunks('Blocked: runtime acceptance check remains unverified after failed probes.') });
  await withFake(scenario, async (baseUrl, fake) => {
    let executed = 0;
    await runTurn({ chatId: CHAT_UUID, seed: 'Fix behavior', tools: [{ type: 'function', function: { name: 'browser_eval' } }],
      limits: { progressGuard: true }, model: { providerId: 'local-fake', id: 'test-model' },
      deps: stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch }),
      execute: async () => { executed++; return { content: 'Error: invalid probe' }; },
      injectReportTool: false, nudgeToolUse: false, finalizeStructuredOutcome: false,
    });
    assert.equal(executed, 4);
    const requests = fake.requests.filter(row => row.pathname === '/v1/chat/completions');
    assert.equal(requests.length, 5);
    assert.ok(requests[3].body.messages.some(row => row.role === 'tool' && row.content.includes('3 consecutive failures')));
  });
});

test('build checkpoint lets the agent edit after repeated probes', async () => {
  const scenario = Array.from({ length: 13 }, (_, i) => ({ match: { nth: i }, emit: functionCallChunks('browser_eval', { expression: `probe${i}` }, `call_${i}`) }));
  scenario.push({ match: { nth: 13 }, emit: functionCallChunks('apply_patch', { patch: 'change' }, 'edit') });
  scenario.push({ match: { nth: 14 }, emit: proseSseChunks('Implemented and verified.') });
  await withFake(scenario, async baseUrl => {
    let calls = 0, edits = 0;
    const result = await runTurn({ chatId: CHAT_UUID, seed: 'Fix feature', tools: [
      { type: 'function', function: { name: 'browser_eval' } },
      { type: 'function', function: { name: 'apply_patch' } },
    ],
      limits: { progressGuard: true, investigationCalls: 12 },
      model: { providerId: 'local-fake', id: 'test-model' },
      deps: stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch }),
      execute: async name => name === 'apply_patch'
        ? (edits++, { content: 'applied', codeChange: { additions: 1, deletions: 0 } })
        : { content: `new observation ${++calls}` },
      injectReportTool: false, nudgeToolUse: false, finalizeStructuredOutcome: false,
    });
    assert.equal(calls, 13);
    assert.equal(edits, 1);
    assert.notEqual(result.outcome, 'crashed');
  });
});

test('lazy discovery returns schemas without changing the tool list, runs direct calls, and supports opt-out', async () => {
  const deferred = { type: 'function', function: { name: 'git_log',
    description: 'Inspect repository changes', parameters: { type: 'object', properties: {} } } };
  for (const lazyTools of [true, false]) {
    const scenario = [
      ...(lazyTools ? [{ emit: functionCallChunks('search_tools', { list_only: true }, 'list') }] : []),
      ...(lazyTools ? [{ emit: functionCallChunks('search_tools', { query: 'git_log', limit: 1 }, 'search') }] : []),
      { emit: functionCallChunks('git_log', {}, 'diff') },
      { emit: proseSseChunks('Finished.') },
    ];
    await withFake(scenario.map((step, nth) => ({ ...step, match: { nth } })), async (baseUrl, fake) => {
      const executed = [];
      await runTurn({ chatId: CHAT_UUID, seed: 'Inspect changes', tools: [deferred], lazyTools,
        refreshRoundConfig: async () => ({ systemPrompt: 'Inspect changes', tools: [deferred] }),
        limits: { maxTurns: 4 },
        injectReportTool: false, nudgeToolUse: false, finalizeStructuredOutcome: false,
        model: { providerId: 'local-fake', id: 'fake-model' },
        deps: stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch }),
        execute: async name => { executed.push(name); return { content: 'A diff' }; },
      });
      assert.deepEqual(executed, ['git_log']);
      const requests = fake.requests.filter(row => row.pathname === '/v1/chat/completions');
      const names = row => row.body.tools.map(t => t.function.name);
      const fixed = lazyTools ? ['search_tools', 'call_deferred_tool'] : ['git_log'];
      // One list for the whole turn: the cached prompt prefix never changes.
      for (const request of requests) assert.deepEqual(names(request), fixed);
      if (lazyTools) {
        const listing = requests[1].body.messages.find(row => row.tool_call_id === 'list');
        assert.deepEqual(JSON.parse(listing.content).names, ['git_log']);
        const result = requests[2].body.messages.find(row => row.tool_call_id === 'search');
        // The schema comes back in the result, so the model can call it.
        assert.deepEqual(JSON.parse(result.content).tools.map(fn => fn.name), ['git_log']);
      }
    });
  }
});

test('CLI deferred discovery keeps schemas fixed and sends original arguments to the permission gate', async () => {
  const tool = { type: 'function', function: { name: 'issue_update', parameters: { type: 'object' } } };
  await withFake([
    { match: { nth: 0 }, emit: functionCallChunks('search_tools', { query: 'select:issue_update' }, 'find') },
    { match: { nth: 1 }, emit: functionCallChunks('call_deferred_tool', { name: 'issue_update', arguments: { id: 'a' } }, 'invoke') },
    { match: { nth: 2 }, emit: functionCallChunks('call_deferred_tool', { name: 'issue_delete', arguments: {} }, 'blocked') },
    { match: { nth: 3 }, emit: proseSseChunks('Finished.') },
  ], async (baseUrl, fake) => {
    const deps = stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch });
    const provider = await deps.resolveProvider();
    deps.resolveProvider = async () => ({ ...provider, apiKind: 'agent-cli-v1' });
    const executed = [];
    await runTurn({ chatId: CHAT_UUID, seed: 'Inspect', tools: [tool], lazyTools: true,
      refreshRoundConfig: async () => ({ systemPrompt: 'Inspect', tools: [tool] }),
      limits: { maxTurns: 5 }, injectReportTool: false, nudgeToolUse: false, finalizeStructuredOutcome: false,
      model: { providerId: 'local-fake', id: 'fake-model' }, deps,
      execute: async (name, args, ctx) => { executed.push([name, args, ctx.toolCallId]); return { content: 'Error: permission denied' }; },
    });
    assert.deepEqual(executed, [['issue_update', { id: 'a' }, 'invoke']]);
    const requests = fake.requests.filter(row => row.pathname === '/v1/chat/completions');
    assert.equal(requests.length, 4);
    for (const request of requests) assert.deepEqual(request.body.tools, requests[0].body.tools);
    assert.deepEqual(JSON.parse(requests[1].body.messages.find(row => row.tool_call_id === 'find').content).tools, [tool.function]);
    assert.match(requests[3].body.messages.find(row => row.tool_call_id === 'blocked').content, /not available or permitted/);
  });
});

test('CLI turns keep the permitted catalog stable across tool rounds and refreshes', async () => {
  const deferred = { type: 'function', function: { name: 'git_status', parameters: { type: 'object' } } };
  await withFake([
    { match: { nth: 0 }, emit: functionCallChunks('git_status', {}, 'log') },
    { match: { nth: 1 }, emit: proseSseChunks('Finished.') },
  ], async (baseUrl, fake) => {
    const deps = stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch });
    const provider = await deps.resolveProvider();
    deps.resolveProvider = async () => ({ ...provider, apiKind: 'agent-cli-v1' });
    const executed = [];
    await runTurn({ chatId: CHAT_UUID, seed: 'Inspect', tools: [deferred], lazyTools: true,
      refreshRoundConfig: async () => ({ systemPrompt: 'Inspect', tools: [deferred] }),
      limits: { maxTurns: 3 }, injectReportTool: false, nudgeToolUse: false, finalizeStructuredOutcome: false,
      model: { providerId: 'local-fake', id: 'fake-model' }, deps,
      execute: async name => { executed.push(name); return { content: 'A commit' }; },
    });
    assert.deepEqual(executed, ['git_status']);
    const requests = fake.requests.filter(row => row.pathname === '/v1/chat/completions');
    assert.equal(requests.length, 2);
    for (const request of requests) assert.deepEqual(request.body.tools.map(t => t.function.name),
      ['git_status', 'search_mcp_tools', 'call_mcp_tool']);
  });
});

test('CLI MCP discovery and invocation keep schemas fixed and dispatch through the original executor', async () => {
  const mcp = { type: 'function', function: { name: 'mcp__resend__list_domains', description: 'Find email domains',
    parameters: { type: 'object', properties: { limit: { type: 'integer' } } } } };
  await withFake([
    { match: { nth: 0 }, emit: functionCallChunks('search_mcp_tools', { query: 'email domains', limit: 1 }, 'find') },
    { match: { nth: 1 }, emit: functionCallChunks('call_mcp_tool', { name: mcp.function.name, arguments: { limit: 2 } }, 'invoke') },
    { match: { nth: 2 }, emit: proseSseChunks('Finished.') },
  ], async (baseUrl, fake) => {
    const deps = stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch });
    const provider = await deps.resolveProvider();
    deps.resolveProvider = async () => ({ ...provider, apiKind: 'agent-cli-v1' });
    const executed = [];
    const result = await runTurn({ chatId: CHAT_UUID, seed: 'Find email domains', tools: [mcp], lazyTools: true,
      refreshRoundConfig: async () => ({ systemPrompt: 'Find email domains', tools: [mcp] }),
      limits: { maxTurns: 4 }, injectReportTool: false, nudgeToolUse: false, finalizeStructuredOutcome: false,
      model: { providerId: 'local-fake', id: 'fake-model' }, deps,
      execute: async (name, args, ctx) => { executed.push({ name, args, ctx }); return { content: 'Error: permission denied' }; },
    });
    assert.equal(result.outcome, 'no_report');
    assert.deepEqual(executed, [{ name: mcp.function.name, args: { limit: 2 }, ctx: { toolCallId: 'invoke', chatId: CHAT_UUID, cwd: undefined } }]);
    const requests = fake.requests.filter(row => row.pathname === '/v1/chat/completions');
    assert.equal(requests.length, 3);
    for (const request of requests) {
      assert.deepEqual(request.body.tools.map(t => t.function.name), ['search_mcp_tools', 'call_mcp_tool']);
      assert.deepEqual(request.body.tools, requests[0].body.tools);
    }
    assert.deepEqual(JSON.parse(requests[1].body.messages.find(row => row.tool_call_id === 'find').content).tools, [mcp.function]);
    assert.equal(requests[2].body.messages.find(row => row.tool_call_id === 'invoke').content, 'Error: permission denied');
  });
});

test('CLI MCP calls reject removed and direct tools without executing them', async () => {
  const mcp = { type: 'function', function: { name: 'mcp__docs__read', parameters: { type: 'object' } } };
  await withFake([
    { match: { nth: 0 }, emit: functionCallChunks('search_mcp_tools', { query: mcp.function.name }, 'find') },
    { match: { nth: 1 }, emit: functionCallChunks('call_mcp_tool', { name: mcp.function.name, arguments: {} }, 'removed') },
    { match: { nth: 2 }, emit: functionCallChunks(mcp.function.name, {}, 'direct') },
    { match: { nth: 3 }, emit: proseSseChunks('Unavailable.') },
  ], async (baseUrl, fake) => {
    const deps = stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch });
    const provider = await deps.resolveProvider();
    deps.resolveProvider = async () => ({ ...provider, apiKind: 'agent-cli-v1' });
    let refreshes = 0;
    await runTurn({ chatId: CHAT_UUID, seed: 'Read docs', tools: [mcp],
      refreshRoundConfig: async () => ({ systemPrompt: 'Read docs', tools: ++refreshes <= 1 ? [mcp] : [] }),
      limits: { maxTurns: 5 }, injectReportTool: false, nudgeToolUse: false, finalizeStructuredOutcome: false,
      model: { providerId: 'local-fake', id: 'fake-model' }, deps,
      execute: async () => { assert.fail('Unavailable tools must not execute'); },
    });
    const last = fake.requests.filter(row => row.pathname === '/v1/chat/completions').at(-1);
    for (const id of ['removed', 'direct']) assert.match(last.body.messages.find(row => row.tool_call_id === id).content, /^Error:/);
  });
});

test('lazy discovery keeps pinned MCP tools and one fixed list across round refreshes', async () => {
  const context7 = { type: 'function', function: { name: 'mcp__context7__query_docs',
    description: 'Query library documentation', parameters: { type: 'object', properties: {} } } };
  const deferred = { type: 'function', function: { name: 'git_log',
    description: 'Inspect repository changes', parameters: { type: 'object', properties: {} } } };
  await withFake([
    { match: { nth: 0 }, emit: functionCallChunks('mcp__context7__query_docs', {}, 'docs') },
    { match: { nth: 1 }, emit: proseSseChunks('Finished.') },
  ], async (baseUrl, fake) => {
    const executed = [];
    await runTurn({ chatId: CHAT_UUID, seed: 'Check library docs',
      tools: [context7, deferred], lazyTools: true,
      alwaysLoadedToolNames: ['mcp__context7__query_docs', 'mcp__context7__missing'],
      refreshRoundConfig: async () => ({ systemPrompt: 'Use the docs.', tools: [context7, deferred] }),
      limits: { maxTurns: 3 },
      injectReportTool: false, nudgeToolUse: false, finalizeStructuredOutcome: false,
      model: { providerId: 'local-fake', id: 'fake-model' },
      deps: stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch }),
      execute: async name => { executed.push(name); return { content: 'Documented API' }; },
    });
    assert.deepEqual(executed, ['mcp__context7__query_docs']);
    const requests = fake.requests.filter(row => row.pathname === '/v1/chat/completions');
    for (const request of requests) {
      assert.deepEqual(request.body.tools.map(t => t.function.name),
        ['mcp__context7__query_docs', 'search_tools', 'call_deferred_tool']);
    }
  });
});

test('lazy mode runs a permitted deferred call by name and rejects unauthorized ones before execution', async () => {
  const deferred = { type: 'function', function: { name: 'git_log', parameters: { type: 'object' } } };
  await withFake([
    { match: { nth: 0 }, emit: functionCallChunks('git_log', {}, 'direct') },
    { match: { nth: 1 }, emit: functionCallChunks('delete_path', {}, 'forbidden') },
    { match: { nth: 2 }, emit: proseSseChunks('Finished.') },
  ], async (baseUrl, fake) => {
    const executed = [];
    await runTurn({ chatId: CHAT_UUID, seed: 'Inspect', tools: [deferred], lazyTools: true,
      limits: { maxTurns: 4 },
      injectReportTool: false, nudgeToolUse: false, finalizeStructuredOutcome: false,
      model: { providerId: 'local-fake', id: 'fake-model' },
      deps: stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch }),
      execute: async name => { executed.push(name); return { content: 'A log' }; },
    });
    assert.deepEqual(executed, ['git_log']);
    const last = fake.requests.filter(row => row.pathname === '/v1/chat/completions').at(-1);
    const results = last.body.messages.filter(row => row.role === 'tool');
    assert.equal(results.length, 2);
    assert.equal(results[0].content, 'A log');
    assert.match(results[1].content, /unavailable in this execution/);
  });
});

test('file reads get a context-scaled budget and an identical re-read is stubbed', async () => {
  const tool = { type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } };
  const body = Array.from({ length: 120 }, (_, i) => `${i + 1}: export const v${i} = ${i};`).join('\n');
  await withFake([
    { match: { nth: 0 }, emit: functionCallChunks('read_file', { path: 'src/a.ts' }, 'first') },
    { match: { nth: 1 }, emit: functionCallChunks('read_file', { path: 'src/a.ts' }, 'again') },
    { match: { nth: 2 }, emit: proseSseChunks('Finished.') },
  ], async (baseUrl, fake) => {
    const executed = [];
    await runTurn({ chatId: CHAT_UUID, seed: 'Read it', tools: [tool], lazyTools: false,
      limits: { maxTurns: 4, modelContextLimit: 32_000 },
      injectReportTool: false, nudgeToolUse: false, finalizeStructuredOutcome: false,
      model: { providerId: 'local-fake', id: 'fake-model' },
      deps: stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch }),
      execute: async (_name, args) => { executed.push(args); return { content: body }; },
    });
    assert.equal(executed.length, 2);
    assert.ok(executed.every(args => args.max_output_chars > 0 && args.max_output_chars < 20_000));
    const last = fake.requests.filter(row => row.pathname === '/v1/chat/completions').at(-1);
    const byId = id => last.body.messages.find(row => row.tool_call_id === id).content;
    assert.equal(byId('first'), body);
    assert.match(byId('again'), /^\[Unchanged: this read_file of src\/a\.ts/);
  });
});

test('a call that keeps returning the same result is warned, then stops an unattended turn', async () => {
  const tool = { type: 'function', function: { name: 'execute_command', parameters: { type: 'object' } } };
  const args = { command: 'node -e "console.log(1+1)"' };
  await withFake(
    Array.from({ length: 6 }, (_, nth) => ({
      match: { nth },
      emit: functionCallChunks('execute_command', args, `loop${nth}`),
    })),
    async (baseUrl, fake) => {
      let executions = 0;
      const result = await runTurn({ chatId: CHAT_UUID, seed: 'Check node', tools: [tool], lazyTools: false,
        limits: { maxTurns: 10, maxRepeatedToolCalls: 4 },
        injectReportTool: false, nudgeToolUse: false, finalizeStructuredOutcome: false,
        model: { providerId: 'local-fake', id: 'fake-model' },
        deps: stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch }),
        execute: async () => { executions++; return { content: 'node -e (exit 1)\n\n(no output)' }; },
      });
      assert.equal(result.outcome, 'crashed');
      assert.match(result.error, /repeated the same execute_command call 4 times/);
      assert.equal(executions, 4, 'the fourth identical result ends the turn');
      const last = fake.requests.filter(row => row.pathname === '/v1/chat/completions').at(-1);
      const byId = id => last.body.messages.find(row => row.tool_call_id === id).content;
      assert.doesNotMatch(byId('loop1'), /Minnow: this exact/);
      assert.match(byId('loop2'), /returned this same result 3 times/);
    },
  );
});

// ── Source contract ──────────────────────────────────────────────────────────

describe('runTurn source contract', () => {
  const source = fs.readFileSync(RUN_TURN_JS, 'utf8');
  const runnerDir = path.join(PROJECT_ROOT, 'server', 'runner');

  test('does not import the sub-agent prose outcome parser', () => {
    // pass/fail/blocked must come from the report tool, not transcript scraping.
    assert.equal(source.includes('tryParseStructuredOutcomeFromAssistantProse'), false);
    assert.equal(source.includes('legacyOutcomeFromSummary'), false);
    assert.equal(source.includes('sub-agent-structured-outcome'), false);
  });

  test('does not branch on isBoard for tool availability', () => {
    // Injection (`ask`) decides ask_question — never a product-shaped board check.
    const files = fs.readdirSync(runnerDir).filter((name) => name.endsWith('.js'));
    for (const name of files) {
      const code = fs.readFileSync(path.join(runnerDir, name), 'utf8');
      assert.equal(/\bisBoard\b/.test(code), false, `${name} must not mention isBoard`);
      assert.equal(code.includes('if (isBoard)'), false, `${name} must not branch on isBoard`);
    }
  });
});

// ── Report tool ──────────────────────────────────────────────────────────────

describe('runTurn report tool → verbatim outcome', () => {
  test('a recovered tool failure and negative review findings preserve completed assignment status', { timeout: 20_000 }, async () => {
    const payload = { outcome: 'pass', summary: 'Review complete: found a P2 bug. Runtime validation was unavailable.', evidence: ['src/review.ts:12'] };
    await withFake([
      { match: { nth: 0 }, emit: functionCallChunks('read_file', { path: 'missing.ts' }, 'failed-read') },
      { match: { nth: 1 }, emit: functionCallChunks(DEFAULT_REPORT_TOOL_NAME, payload) },
    ], async baseUrl => {
      const events = [];
      const result = await runTurn({
        chatId: CHAT_UUID, seed: 'Review the source.',
        tools: withSubAgentReportTool([{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }]),
        model: { providerId: 'local-fake', id: 'fake-model' },
        execute: async () => ({ content: 'Error: File not found', isError: true }),
        onEvent: event => events.push(event), deps: stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch }),
      });
      assert.deepEqual(result, payload);
      assert.ok(events.some(event => event.type === 'tool_result' && event.id === 'failed-read' && event.isError));
    });
  });

  test('pass payload is returned as-is', { timeout: 20_000 }, async () => {
    const payload = {
      outcome: 'pass',
      summary: 'All checks green.',
      evidence: ['tests/foo.test.js'],
    };
    await withFake([{ emit: functionCallChunks(DEFAULT_REPORT_TOOL_NAME, payload) }], async (baseUrl) => {
      const events = [];
      const result = await runTurn({
        chatId: CHAT_UUID,
        seed: 'Do the work, then report.',
        tools: [],
        model: { providerId: 'local-fake', id: 'fake-model' },
        onEvent: (event) => events.push(event),
        deps: stubDeps(baseUrl),
      });
      assert.deepEqual(result, payload);
      assert.ok(
        events.some((event) => event.type === 'tool_call' && event.name === DEFAULT_REPORT_TOOL_NAME),
        'onEvent should see the report tool call',
      );
    });
  });

  test('custom systemPrompt is forwarded as the system row (Phase 6 finding)', { timeout: 20_000 }, async () => {
    const payload = {
      outcome: 'pass',
      summary: 'Prompt injection ok.',
      evidence: [],
    };
    await withFake([{ emit: functionCallChunks(DEFAULT_REPORT_TOOL_NAME, payload) }], async (baseUrl, fake) => {
      await runTurn({
        chatId: CHAT_UUID,
        seed: 'Do the work, then report.',
        tools: [],
        model: { providerId: 'local-fake', id: 'fake-model' },
        systemPrompt: 'You are the P2-F systemPrompt injection test.',
        deps: stubDeps(baseUrl),
      });
      const completion = fake.requests.find(
        (row) => row.method === 'POST' && String(row.pathname ?? row.url ?? '').includes('chat/completions'),
      );
      assert.ok(completion, 'expected a chat completions request');
      const messages = completion.body?.messages;
      assert.ok(Array.isArray(messages), 'expected messages on the request body');
      const system = messages.find((msg) => msg.role === 'system');
      assert.match(String(system?.content ?? ''), /P2-F systemPrompt injection test/);
    });
  });

  test('fail payload is returned as-is', { timeout: 20_000 }, async () => {
    const payload = {
      outcome: 'fail',
      summary: 'Tests red.',
      blockers: ['assert.equal failed'],
    };
    await withFake([{ emit: functionCallChunks(DEFAULT_REPORT_TOOL_NAME, payload) }], async (baseUrl) => {
      const result = await runTurn({
        chatId: CHAT_UUID,
        seed: 'Do the work, then report.',
        tools: [],
        model: { providerId: 'local-fake', id: 'fake-model' },
        deps: stubDeps(baseUrl),
      });
      assert.deepEqual(result, payload);
    });
  });

  test('blocked payload is returned as-is', { timeout: 20_000 }, async () => {
    const payload = {
      outcome: 'blocked',
      summary: 'Need a runtime.',
      needs: ['python3'],
    };
    await withFake([{ emit: functionCallChunks(DEFAULT_REPORT_TOOL_NAME, payload) }], async (baseUrl) => {
      const result = await runTurn({
        chatId: CHAT_UUID,
        seed: 'Do the work, then report.',
        tools: [],
        model: { providerId: 'local-fake', id: 'fake-model' },
        deps: stubDeps(baseUrl),
      });
      assert.deepEqual(result, payload);
    });
  });
});

// ── Missing report ───────────────────────────────────────────────────────────

describe('runTurn without a successful report', () => {
  test('prose that looks like a pass is still no_report', { timeout: 20_000 }, async () => {
    // Tempt the inner sub-agent JSON parser. runTurn must not adopt that guess.
    const forged = JSON.stringify({
      outcome: 'pass',
      summary: 'forged from assistant prose',
      evidence: ['there was no tool call'],
    });
    await withFake([{ emit: proseSseChunks(forged) }], async (baseUrl) => {
      const result = await runTurn({
        chatId: CHAT_UUID,
        seed: 'Finish up.',
        tools: [],
        model: { providerId: 'local-fake', id: 'fake-model' },
        deps: stubDeps(baseUrl),
      });
      assert.deepEqual(result, { outcome: 'no_report' });
    });
  });

  test('malformed report tool call does not count as a report', { timeout: 20_000 }, async () => {
    await withFake(
      [
        {
          match: { nth: 0 },
          emit: functionCallChunks(DEFAULT_REPORT_TOOL_NAME, { outcome: 'pass' }),
        },
        { emit: proseSseChunks('continuing after a rejected report') },
      ],
      async (baseUrl) => {
        const result = await runTurn({
          chatId: CHAT_UUID,
          seed: 'Finish up.',
          tools: [],
          model: { providerId: 'local-fake', id: 'fake-model' },
          deps: stubDeps(baseUrl),
        });
        assert.deepEqual(result, { outcome: 'no_report' });
      },
    );
  });

  test('P8-A: failed report parse is not no_report at the tool boundary; inner prose fallback does not mint a board pass', { timeout: 20_000 }, async () => {
    // Shared runner also serves sub-agents. Dropping `toolTurns > 0` on the
    // prose fallback must not let assistant text become a board `pass`.
    // A rejected report is an Error: tool result the model can retry; only a
    // later successful report_outcome is pass/fail/blocked. No successful
    // report → no_report, even when the inner loop degrades to prose.
    await withFake(
      [
        {
          match: { nth: 0 },
          emit: functionCallChunks(DEFAULT_REPORT_TOOL_NAME, { outcome: 'pass' }),
        },
        { emit: proseSseChunks('Here is a long research answer with no JSON report.') },
      ],
      async (baseUrl) => {
        const events = [];
        const result = await runTurn({
          chatId: CHAT_UUID,
          seed: 'Finish up.',
          tools: [],
          model: { providerId: 'local-fake', id: 'fake-model' },
          onEvent: (event) => events.push(event),
          deps: stubDeps(baseUrl),
        });
        assert.deepEqual(result, { outcome: 'no_report' });
        assert.ok(
          events.some(
            (event) =>
              event.type === 'tool_result' &&
              event.name === DEFAULT_REPORT_TOOL_NAME &&
              String(event.content).startsWith('Error:'),
          ),
          'the rejected call must surface an Error: tool result, not end the turn as no_report',
        );
      },
    );
  });

  test('malformed report can be retried inside the turn', { timeout: 20_000 }, async () => {
    const valid = {
      outcome: 'pass',
      summary: 'All checks green.',
      evidence: ['tests/foo.test.js'],
    };
    await withFake(
      [
        {
          match: { nth: 0 },
          emit: functionCallChunks(DEFAULT_REPORT_TOOL_NAME, { outcome: 'pass' }),
        },
        { emit: functionCallChunks(DEFAULT_REPORT_TOOL_NAME, valid, 'call_report_retry') },
      ],
      async (baseUrl) => {
        const events = [];
        const result = await runTurn({
          chatId: CHAT_UUID,
          seed: 'Finish up.',
          tools: [],
          model: { providerId: 'local-fake', id: 'fake-model' },
          onEvent: (event) => events.push(event),
          deps: stubDeps(baseUrl),
        });
        assert.deepEqual(result, valid);
        assert.ok(
          events.some(
            (event) =>
              event.type === 'tool_result' &&
              event.name === DEFAULT_REPORT_TOOL_NAME &&
              String(event.content).startsWith('Error:'),
          ),
          'the rejected call must surface an Error: tool result',
        );
      },
    );
  });
});

// ── Timeout and crash ────────────────────────────────────────────────────────

describe('runTurn timeout and crash', () => {
  test('missing-mmproj image rejection retries the turn without pixels', async () => {
    const bodies = [];
    const rejected = [];
    const deps = stubDeps('http://127.0.0.1:1', {
      postChatCompletions: async (_provider, body) => {
        bodies.push(body);
        if (bodies.length === 1) {
          return new Response(new ReadableStream({
            start(controller) {
              controller.error(new Error('Upstream HTTP 500: image input is not supported - provide the mmproj'));
            },
          }));
        }
        return new Response(proseSseChunks('I cannot inspect the omitted image.').join(''));
      },
      recordImageRejection: (modelId) => rejected.push(modelId),
    });
    await runTurn({
      chatId: CHAT_UUID,
      seed: '',
      messages: [{ role: 'user', content: [
        { type: 'text', text: 'Describe this image' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,abc' } },
      ] }],
      tools: [],
      model: { providerId: 'local-fake', id: 'text-only' },
      limits: { maxTurns: 2 },
      deps,
    });
    assert.equal(bodies.length, 2);
    assert.deepEqual(rejected, ['text-only']);
    assert.ok(JSON.stringify(bodies[0]).includes('image_url'));
    assert.ok(!JSON.stringify(bodies[1]).includes('image_url'));
    assert.match(JSON.stringify(bodies[1]), /image omitted/);
  });
  test('maxTurns exceeded is timeout', { timeout: 20_000 }, async () => {
    await withFake([{ emit: proseSseChunks('still going') }], async (baseUrl) => {
      const result = await runTurn({
        chatId: CHAT_UUID,
        seed: 'Never report.',
        tools: [],
        model: { providerId: 'local-fake', id: 'fake-model' },
        limits: { maxTurns: 1 },
        deps: stubDeps(baseUrl),
      });
      assert.deepEqual(result, { outcome: 'timeout' });
    });
  });

  test('wallClockMs exceeded is timeout', { timeout: 20_000 }, async () => {
    const deps = stubDeps('http://127.0.0.1:1', {
      postChatCompletions: (_provider, _body, signal) =>
        new Promise((_, reject) => {
          const fail = () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          };
          if (signal?.aborted) {
            fail();
            return;
          }
          signal.addEventListener('abort', fail, { once: true });
        }),
    });
    const result = await runTurn({
      chatId: CHAT_UUID,
      seed: 'Hang.',
      tools: [],
      model: { providerId: 'local-fake', id: 'fake-model' },
      limits: { wallClockMs: 40 },
      deps,
    });
    assert.deepEqual(result, { outcome: 'timeout' });
  });

  test('thrown provider error is crashed with the message', async () => {
    const deps = stubDeps('http://127.0.0.1:1', {
      postChatCompletions: async () => {
        throw new Error('provider exploded');
      },
    });
    const result = await runTurn({
      chatId: CHAT_UUID,
      seed: 'Go.',
      tools: [],
      model: { providerId: 'local-fake', id: 'fake-model' },
      deps,
    });
    assert.equal(result.outcome, 'crashed');
    assert.equal(result.error, 'provider exploded');
  });
});

// ── Tools and chatId ─────────────────────────────────────────────────────────

describe('runTurn tools and opaque chatId', () => {
  test('works with a UUID chatId and no board in existence', { timeout: 20_000 }, async () => {
    const payload = {
      outcome: 'pass',
      summary: 'opaque id',
      evidence: [],
    };
    const transcript = createMemoryTranscriptStore();
    await withFake([{ emit: functionCallChunks(DEFAULT_REPORT_TOOL_NAME, payload) }], async (baseUrl) => {
      const result = await runTurn({
        chatId: CHAT_UUID,
        seed: 'Report when done.',
        tools: [],
        model: { providerId: 'local-fake', id: 'fake-model' },
        transcript,
        deps: stubDeps(baseUrl),
      });
      assert.deepEqual(result, payload);
      const row = transcript.load(CHAT_UUID);
      assert.ok(row, 'transcript is keyed by the opaque chatId');
      assert.equal(transcript.load('not-a-real-board'), null);
    });
  });
});

describe('P5-D the turn reports what it cost (MIN-722)', () => {
  const payload = { outcome: 'pass', summary: 'Did the work.', evidence: ['ok'] };

  for (const lastRequest of [{ prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }, null]) {
    test(`CLI aggregate usage stays in accounting while context uses ${lastRequest ? 'one request' : 'estimates when unavailable'}`, async () => {
      const usage = { prompt_tokens: 500, completion_tokens: 40, total_tokens: 540, last_request_usage: lastRequest };
      await withFake([{ emit: functionCallChunksWithUsage(DEFAULT_REPORT_TOOL_NAME, payload, usage) }], async baseUrl => {
        const events = [];
        await runTurn({ chatId: CHAT_UUID, seed: 'Report.', tools: [],
          model: { providerId: 'local-fake', id: 'fake-model' },
          limits: { modelContextLimit: 32000 }, deps: stubDeps(baseUrl), onEvent: event => events.push(event) });
        const measured = events.filter(event => event.type === 'context_usage' && !event.isEstimate);
        if (lastRequest) assert.equal(measured.at(-1).used, 120);
        else assert.equal(measured.length, 0);
        assert.equal(events.find(event => event.type === 'round_end').usage.total_tokens, 540);
      });
    });
  }

  test('context events carry a request estimate then provider occupancy', async () => {
    await withFake([{ emit: functionCallChunksWithUsage(DEFAULT_REPORT_TOOL_NAME, payload, {
      prompt_tokens: 1234, completion_tokens: 56, total_tokens: 1290,
    }) }], async (baseUrl) => {
      const events = [];
      await runTurn({
        chatId: CHAT_UUID, seed: 'Do the work, then report.', tools: [],
        model: { providerId: 'local-fake', id: 'fake-model' },
        limits: { modelContextLimit: 32000 }, deps: stubDeps(baseUrl),
        onEvent: event => events.push(event),
      });
      const context = events.filter(event => event.type === 'context_usage');
      assert.ok(context[0].used > 0);
      assert.equal(context[0].isEstimate, true);
      assert.ok(context[0].compressAtTokens > 32000 * 0.8, 'tool schemas stay outside the message watermark');
      assert.deepEqual(context.at(-1), {
        type: 'context_usage', used: 1290, limit: 32000, isEstimate: false, compressAtTokens: context[0].compressAtTokens,
      });
    });
  });

  test('usage reaches the caller on the path a successful attempt actually takes', async () => {
    await withFake(
      [
        {
          emit: functionCallChunksWithUsage(DEFAULT_REPORT_TOOL_NAME, payload, {
            prompt_tokens: 1234,
            completion_tokens: 56,
            total_tokens: 1290,
          }),
        },
      ],
      async (baseUrl) => {
        const result = await runTurn({
          chatId: CHAT_UUID,
          seed: 'Do the work, then report.',
          tools: [],
          model: { providerId: 'local-fake', id: 'fake-model' },
          deps: stubDeps(baseUrl),
        });
        assert.equal(result.outcome, 'pass');
        assert.equal(result.usage?.prompt_tokens, 1234);
        assert.equal(result.usage?.completion_tokens, 56);
        assert.equal(result.usage?.total_tokens, 1290);
      },
    );
  });

  test('a provider that reports no usage yields no usage field, not zeros', async () => {
    await withFake([{ emit: functionCallChunks(DEFAULT_REPORT_TOOL_NAME, payload) }], async (baseUrl) => {
      const result = await runTurn({
        chatId: CHAT_UUID,
        seed: 'Do the work, then report.',
        tools: [],
        model: { providerId: 'local-fake', id: 'fake-model' },
        deps: stubDeps(baseUrl),
      });
      // Zeros would be a lie that sums cleanly and reads as a free attempt.
      assert.equal('usage' in result, false);
    });
  });
});

// ── Chat-shaped turn ─────────────────────────────────────────────────────────

describe('P6-A chat-shaped turn (MIN-723)', () => {
  const DATETIME_TOOL = {
    type: 'function',
    function: {
      name: 'get_datetime',
      description: 'Get the current date and time',
      parameters: { type: 'object', properties: {} },
    },
  };

  test('prose + get_datetime without a report is no_report and emits events', { timeout: 20_000 }, async () => {
    /** @type {string[]} */
    const executed = [];
    /** @type {string[]} */
    const eventTypes = [];
    await withFake(
      [
        {
          match: { nth: 0 },
          emit: functionCallChunks('get_datetime', {}, 'call_dt'),
        },
        { emit: proseSseChunks('It is noon.') },
      ],
      async (baseUrl) => {
        const result = await runTurn({
          chatId: CHAT_UUID,
          seed: 'What time is it?',
          tools: [DATETIME_TOOL],
          model: { providerId: 'local-fake', id: 'fake-model' },
          onEvent: (event) => eventTypes.push(event.type),
          deps: stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch }),
          execute: async (name) => {
            executed.push(name);
            return { content: '2026-08-31T12:00:00.000Z' };
          },
        });
        assert.ok(executed.includes('get_datetime'));
        assert.equal(result.outcome, 'no_report');
        assert.ok(eventTypes.includes('tool_call'));
        assert.ok(eventTypes.includes('tool_result'));
        assert.ok(
          eventTypes.includes('delta') || eventTypes.includes('thinking'),
          'a chat-shaped completion must emit stream events',
        );
      },
    );
  });

  test('report_outcome stays injected even when the caller passes chat tools', { timeout: 20_000 }, async () => {
    await withFake([{ emit: proseSseChunks('Done.') }], async (baseUrl, fake) => {
      await runTurn({
        chatId: CHAT_UUID,
        seed: 'Just finish.',
        tools: [DATETIME_TOOL],
        model: { providerId: 'local-fake', id: 'fake-model' },
        limits: { maxTurns: 2 },
        deps: stubDeps(baseUrl),
      });
      const completion = fake.requests.find((row) => row.pathname === '/v1/chat/completions');
      assert.ok(completion, 'expected a completion request');
      const names = (completion.body?.tools ?? []).map((tool) => tool.function?.name);
      assert.ok(names.includes('get_datetime'));
      assert.ok(
        names.includes(DEFAULT_REPORT_TOOL_NAME),
        'P6-A did not add a way to omit the report tool — that is a gap, not a silent patch',
      );
    });
  });
});

// ── AskCapability ────────────────────────────────────────────────────────────

describe('P6-B AskCapability (MIN-724)', () => {
  const ASK_ARGS = {
    questions: [
      {
        id: 'q1',
        prompt: 'Ready?',
        options: [
          { id: 'yes', label: 'Yes' },
          { id: 'no', label: 'No' },
        ],
      },
    ],
  };

  const ANSWER_JSON =
    '{"status":"answered","answers":[{"questionId":"q1","selectedIds":["yes"],"otherText":null}]}';

  test('capability present: chat-shaped turn asks and receives an answer', { timeout: 20_000 }, async () => {
    /** @type {unknown[]} */
    const asked = [];
    /** @type {string[]} */
    const executed = [];
    await withFake(
      [
        {
          match: { nth: 0 },
          emit: functionCallChunks(ASK_QUESTION_TOOL_NAME, ASK_ARGS, 'call_ask'),
        },
        { emit: proseSseChunks('Thanks.') },
      ],
      async (baseUrl) => {
        const events = [];
        const result = await runTurn({
          chatId: CHAT_UUID,
          seed: 'Ask if needed, then finish.',
          tools: [],
          model: { providerId: 'local-fake', id: 'fake-model' },
          onEvent: (event) => events.push(event),
          deps: stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch }),
          ask: {
            ask: async (question) => {
              asked.push(question);
              return ANSWER_JSON;
            },
          },
          execute: async (name) => {
            executed.push(name);
            return { content: '' };
          },
        });
        assert.equal(asked.length, 1, 'injected ask() must run');
        assert.equal(executed.includes(ASK_QUESTION_TOOL_NAME), false, 'must not double-prompt via execute');
        assert.equal(result.outcome, 'no_report');
        assert.ok(
          events.some(
            (event) =>
              event.type === 'tool_result' &&
              event.name === ASK_QUESTION_TOOL_NAME &&
              String(event.content).includes('answered'),
          ),
        );
      },
    );
  });

  test('capability present: ask_question is on the resolved tool list', { timeout: 20_000 }, async () => {
    const resolved = resolveTurnTools([], { ask: { ask: async () => '' } });
    assert.ok(resolved.some((tool) => tool.function.name === ASK_QUESTION_TOOL_NAME));
    await withFake([{ emit: proseSseChunks('Done.') }], async (baseUrl, fake) => {
      await runTurn({
        chatId: CHAT_UUID,
        seed: 'Just finish.',
        tools: [],
        model: { providerId: 'local-fake', id: 'fake-model' },
        limits: { maxTurns: 2 },
        deps: stubDeps(baseUrl),
        ask: { ask: async () => ANSWER_JSON },
      });
      const completion = fake.requests.find((row) => row.pathname === '/v1/chat/completions');
      assert.ok(completion, 'expected a completion request');
      const names = (completion.body?.tools ?? []).map((tool) => tool.function?.name);
      assert.ok(names.includes(ASK_QUESTION_TOOL_NAME));
      assert.ok(names.includes(DEFAULT_REPORT_TOOL_NAME));
    });
  });

  test('null / omitted capability: ask_question is absent even if the caller passed it', () => {
    const withSchema = resolveTurnTools([ASK_QUESTION_TOOL], { ask: null });
    assert.equal(
      withSchema.some((tool) => tool.function.name === ASK_QUESTION_TOOL_NAME),
      false,
    );
    const omitted = resolveTurnTools([ASK_QUESTION_TOOL], {});
    assert.equal(
      omitted.some((tool) => tool.function.name === ASK_QUESTION_TOOL_NAME),
      false,
    );
    assert.ok(withSchema.some((tool) => tool.function.name === DEFAULT_REPORT_TOOL_NAME));
    assert.equal(DEFAULT_ASK_TIMEOUT_MS, 60 * 60 * 1000);
  });

  test('headless null: fabricated ask_question is an immediate error and does not hang', { timeout: 8_000 }, async () => {
    let hangingAskCalled = 0;
    /** @type {string[]} */
    const executed = [];
    const hangingAsk = {
      ask: async () => {
        hangingAskCalled += 1;
        await new Promise(() => {});
      },
    };
    void hangingAsk;
    const started = Date.now();
    await withFake(
      [
        {
          match: { nth: 0 },
          emit: functionCallChunks(ASK_QUESTION_TOOL_NAME, ASK_ARGS, 'call_ask'),
        },
        { emit: proseSseChunks('Continuing without an answer.') },
      ],
      async (baseUrl) => {
        const events = [];
        const result = await runTurn({
          chatId: CHAT_UUID,
          seed: 'Do not wait on a human.',
          tools: [ASK_QUESTION_TOOL],
          model: { providerId: 'local-fake', id: 'fake-model' },
          onEvent: (event) => events.push(event),
          deps: stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch }),
          ask: null,
          execute: async (name) => {
            executed.push(name);
            if (name === ASK_QUESTION_TOOL_NAME) {
              await new Promise(() => {});
            }
            return { content: '' };
          },
        });
        assert.ok(Date.now() - started < 5_000, 'null path must not wait on a modal');
        assert.equal(hangingAskCalled, 0, 'hanging ask() must not be called');
        assert.equal(executed.includes(ASK_QUESTION_TOOL_NAME), false);
        assert.equal(result.outcome, 'no_report');
        assert.ok(
          events.some(
            (event) =>
              event.type === 'tool_result' &&
              event.name === ASK_QUESTION_TOOL_NAME &&
              event.content === ASK_QUESTION_UNAVAILABLE_ERROR,
          ),
          'fabricated call must surface the immediate Error: tool result',
        );
      },
    );
  });

  test('unanswered interactive question times out and the turn resolves', { timeout: 8_000 }, async () => {
    const started = Date.now();
    await withFake(
      [
        {
          match: { nth: 0 },
          emit: functionCallChunks(ASK_QUESTION_TOOL_NAME, ASK_ARGS, 'call_ask'),
        },
        { emit: proseSseChunks('Moved on after timeout.') },
      ],
      async (baseUrl) => {
        const events = [];
        const result = await runTurn({
          chatId: CHAT_UUID,
          seed: 'Ask, then continue.',
          tools: [],
          model: { providerId: 'local-fake', id: 'fake-model' },
          onEvent: (event) => events.push(event),
          deps: stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch }),
          ask: {
            ask: () => new Promise(() => {}),
          },
          askTimeoutMs: 80,
        });
        assert.ok(Date.now() - started < 5_000, 'ask timeout must resolve the turn');
        assert.equal(result.outcome, 'no_report');
        assert.ok(
          events.some(
            (event) =>
              event.type === 'tool_result' &&
              event.name === ASK_QUESTION_TOOL_NAME &&
              event.content === ASK_QUESTION_TIMEOUT_ERROR,
          ),
        );
      },
    );
  });

  test('null capability: model does not see ask_question even if the caller passed it', { timeout: 20_000 }, async () => {
    await withFake([{ emit: proseSseChunks('Done.') }], async (baseUrl, fake) => {
      await runTurn({
        chatId: CHAT_UUID,
        seed: 'Just finish.',
        tools: [ASK_QUESTION_TOOL],
        model: { providerId: 'local-fake', id: 'fake-model' },
        limits: { maxTurns: 2 },
        deps: stubDeps(baseUrl),
        ask: null,
      });
      const completion = fake.requests.find((row) => row.pathname === '/v1/chat/completions');
      assert.ok(completion, 'expected a completion request');
      const names = (completion.body?.tools ?? []).map((tool) => tool.function?.name);
      assert.equal(names.includes(ASK_QUESTION_TOOL_NAME), false);
      assert.ok(names.includes(DEFAULT_REPORT_TOOL_NAME));
    });
  });

  test('composer abort during ask does not hang', { timeout: 8_000 }, async () => {
    const controller = new AbortController();
    await withFake(
      [{ emit: functionCallChunks(ASK_QUESTION_TOOL_NAME, ASK_ARGS, 'call_ask') }],
      async (baseUrl) => {
        const turn = runTurn({
          chatId: CHAT_UUID,
          seed: 'Ask.',
          tools: [],
          model: { providerId: 'local-fake', id: 'fake-model' },
          signal: controller.signal,
          deps: stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch }),
          ask: {
            ask: () => new Promise(() => {}),
          },
          askTimeoutMs: 60_000,
        });
        setTimeout(() => controller.abort(), 50);
        const result = await turn;
        assert.equal(result.outcome, 'crashed');
        assert.equal(result.error, 'aborted');
      },
    );
  });
});

// ── RunTurn interface ────────────────────────────────────────────────────────

describe('P6-C runTurn interface (MIN-725)', () => {
  const DATETIME_TOOL = {
    type: 'function',
    function: {
      name: 'get_datetime',
      description: 'Get the current date and time',
      parameters: { type: 'object', properties: {} },
    },
  };

  test('buildOpeningMessages isolated start is [system, user(seed)]', () => {
    const opened = buildOpeningMessages('sys', 'hello');
    assert.equal(opened.length, 2);
    assert.equal(opened[0].role, 'system');
    assert.equal(opened[0].content, 'sys');
    assert.equal(opened[1].role, 'user');
    assert.equal(opened[1].content, 'hello');
  });

  test('buildOpeningMessages continue appends seed and skips a leading system', () => {
    const opened = buildOpeningMessages('new-sys', 'second', [
      { role: 'system', content: 'old-sys' },
      { role: 'user', content: 'first' },
      { role: 'assistant', content: 'hi' },
    ]);
    assert.equal(opened[0].content, 'new-sys');
    assert.deepEqual(
      opened.slice(1).map((m) => m.role),
      ['user', 'assistant', 'user'],
    );
    assert.equal(opened[opened.length - 1].content, 'second');
  });

  test('buildOpeningMessages continue does not duplicate a matching last user', () => {
    const opened = buildOpeningMessages('sys', 'hello', [{ role: 'user', content: 'hello' }]);
    assert.equal(opened.length, 2);
    assert.equal(opened[1].content, 'hello');
  });

  test('history continuation: prior turns reach the model and persist suffixes', { timeout: 20_000 }, async () => {
    const store = createMemoryTranscriptStore();
    store.append(CHAT_UUID, { role: 'user', content: 'first' });
    store.append(CHAT_UUID, { role: 'assistant', content: 'hi' });
    await withFake([{ emit: proseSseChunks('second reply') }], async (baseUrl, fake) => {
      const result = await runTurn({
        chatId: CHAT_UUID,
        seed: 'second',
        seedKind: 'continue',
        tools: [],
        model: { providerId: 'local-fake', id: 'fake-model' },
        transcript: store,
        deps: stubDeps(baseUrl),
        injectReportTool: false,
        nudgeToolUse: false,
        finalizeStructuredOutcome: false,
        systemPrompt: 'chat system',
      });
      assert.equal(result.outcome, 'no_report');
      const completion = fake.requests.find((row) => row.pathname === '/v1/chat/completions');
      assert.ok(completion, 'expected a completion request');
      const roles = (completion.body?.messages ?? []).map((m) => `${m.role}:${m.content}`);
      assert.ok(roles[0].startsWith('system:'), 'continue still prepends this turn systemPrompt');
      assert.ok(roles.includes('user:first'), 'prior user must reach the model');
      assert.ok(roles.includes('assistant:hi'), 'prior assistant must reach the model');
      assert.ok(roles.includes('user:second'), 'new seed must be appended');
    });
    const persisted = store.load(CHAT_UUID)?.messages ?? [];
    const persistedRoles = persisted.map((m) => m.role);
    assert.equal(persistedRoles.includes('system'), false, 'must not splice a system row into product history');
    assert.deepEqual(
      persisted.map((m) => `${m.role}:${m.content}`).slice(0, 3),
      ['user:first', 'assistant:hi', 'user:second'],
    );
    assert.equal(persisted.filter((m) => m.role === 'user' && m.content === 'second').length, 1);
  });

  /**
   * Expert chats seed `chat.history` with an authored assistant greeting
   * (`createExpertChatFromSeed`), so a continue turn on one used to open the
   * conversation on an assistant row. `buildOpeningTranscript` folds that
   * preamble into the system message — and reports the `persistFrom` boundary,
   * because the folded row makes the opening shorter than `prior.length + 1`.
   */
  test(
    'expert chat: user-first body, and the reply is persisted exactly once',
    { timeout: 20_000 },
    async () => {
      const greeting = 'Hi — I am **Security reviewer**. What are we looking at?';
      const store = createMemoryTranscriptStore();
      // What an expert chat holds on its second send: the greeting, then the
      // user row chat pushed before calling runTurn.
      store.append(CHAT_UUID, { role: 'assistant', content: greeting });
      store.append(CHAT_UUID, { role: 'user', content: 'audit this' });

      await withFake([{ emit: proseSseChunks('reply') }], async (baseUrl, fake) => {
        const result = await runTurn({
          chatId: CHAT_UUID,
          seed: 'audit this',
          seedKind: 'continue',
          tools: [],
          model: { providerId: 'local-fake', id: 'fake-model' },
          transcript: store,
          deps: stubDeps(baseUrl),
          injectReportTool: false,
          nudgeToolUse: false,
          finalizeStructuredOutcome: false,
          systemPrompt: 'chat system',
        });
        assert.equal(result.outcome, 'no_report');

        const completion = fake.requests.find((row) => row.pathname === '/v1/chat/completions');
        const sent = completion?.body?.messages ?? [];
        assert.equal(sent[0]?.role, 'system');
        assert.match(sent[0].content, /chat system/);
        assert.match(sent[0].content, /already greeted the user in the UI/);
        assert.match(sent[0].content, /Security reviewer/, 'greeting reaches the model');
        assert.deepEqual(
          sent.slice(1).map((m) => `${m.role}:${m.content}`),
          ['user:audit this'],
          'no assistant row before the first user turn',
        );
      });

      // The fold is send-only: the greeting stays in product history, the user
      // row is not duplicated, and this turn's reply lands exactly once.
      // Anchoring persist on `have + 1` instead of `persistFrom` drops it.
      assert.deepEqual(
        (store.load(CHAT_UUID)?.messages ?? []).map((m) => `${m.role}:${m.content}`),
        [`assistant:${greeting}`, 'user:audit this', 'assistant:reply'],
      );
    },
  );

  test(
    'continue: a seed already stored is not persisted a second time',
    { timeout: 20_000 },
    async () => {
      const store = createMemoryTranscriptStore();
      store.append(CHAT_UUID, { role: 'user', content: 'first' });
      store.append(CHAT_UUID, { role: 'assistant', content: 'hi' });
      // Chat pushes the user row before the send; the opening must not re-add it.
      store.append(CHAT_UUID, { role: 'user', content: 'second' });

      await withFake([{ emit: proseSseChunks('second reply') }], async (baseUrl) => {
        await runTurn({
          chatId: CHAT_UUID,
          seed: 'second',
          seedKind: 'continue',
          tools: [],
          model: { providerId: 'local-fake', id: 'fake-model' },
          transcript: store,
          deps: stubDeps(baseUrl),
          injectReportTool: false,
          nudgeToolUse: false,
          finalizeStructuredOutcome: false,
          systemPrompt: 'chat system',
        });
      });

      assert.deepEqual(
        (store.load(CHAT_UUID)?.messages ?? []).map((m) => `${m.role}:${m.content}`),
        ['user:first', 'assistant:hi', 'user:second', 'assistant:second reply'],
      );
    },
  );

  test('isolated seed (board default) still starts [system, user] with no prior', { timeout: 20_000 }, async () => {
    const store = createMemoryTranscriptStore();
    await withFake([{ emit: proseSseChunks('Done.') }], async (baseUrl, fake) => {
      await runTurn({
        chatId: CHAT_UUID,
        seed: 'only seed',
        tools: [],
        model: { providerId: 'local-fake', id: 'fake-model' },
        transcript: store,
        deps: stubDeps(baseUrl),
        // Opening-shape only — skip sub-agent extras so the first completion is the seed.
        nudgeToolUse: false,
        finalizeStructuredOutcome: false,
      });
      const completion = fake.requests.find((row) => row.pathname === '/v1/chat/completions');
      const messages = completion.body?.messages ?? [];
      assert.equal(messages[0]?.role, 'system');
      assert.equal(messages[1]?.role, 'user');
      assert.equal(messages[1]?.content, 'only seed');
      assert.equal(messages.length, 2);
    });
    const persisted = store.load(CHAT_UUID)?.messages ?? [];
    assert.equal(persisted[0]?.role, 'system', 'isolated persist still stores the leading system');
  });

  test('injectReportTool false omits report_outcome; board default still injects', () => {
    const chatShaped = resolveTurnTools([DATETIME_TOOL], { injectReportTool: false });
    assert.ok(chatShaped.some((t) => t.function.name === 'get_datetime'));
    assert.equal(
      chatShaped.some((t) => t.function.name === DEFAULT_REPORT_TOOL_NAME),
      false,
      'chat must not see report_outcome',
    );
    const nullName = resolveTurnTools([DATETIME_TOOL], { reportToolName: null });
    assert.equal(nullName.some((t) => t.function.name === DEFAULT_REPORT_TOOL_NAME), false);
    const boardDefault = resolveTurnTools([DATETIME_TOOL], {});
    assert.ok(
      boardDefault.some((t) => t.function.name === DEFAULT_REPORT_TOOL_NAME),
      'board default remains inject-on',
    );
  });

  test('chat-shaped turn does not put report_outcome on the wire', { timeout: 20_000 }, async () => {
    await withFake([{ emit: proseSseChunks('It is noon.') }], async (baseUrl, fake) => {
      const result = await runTurn({
        chatId: CHAT_UUID,
        seed: 'What time is it?',
        tools: [DATETIME_TOOL],
        model: { providerId: 'local-fake', id: 'fake-model' },
        deps: stubDeps(baseUrl),
        injectReportTool: false,
        nudgeToolUse: false,
        finalizeStructuredOutcome: false,
        systemPrompt: 'You are a chat assistant.',
      });
      assert.equal(result.outcome, 'no_report');
      const completion = fake.requests.find((row) => row.pathname === '/v1/chat/completions');
      const names = (completion.body?.tools ?? []).map((tool) => tool.function?.name);
      assert.ok(names.includes('get_datetime'));
      assert.equal(names.includes(DEFAULT_REPORT_TOOL_NAME), false);
    });
  });

  test('nudgeToolUse false: prose with tools does not inject the sub-agent nudge', { timeout: 20_000 }, async () => {
    await withFake([{ emit: proseSseChunks('Just prose.') }], async (baseUrl, fake) => {
      const result = await runTurn({
        chatId: CHAT_UUID,
        seed: 'Hi',
        tools: [DATETIME_TOOL],
        model: { providerId: 'local-fake', id: 'fake-model' },
        deps: stubDeps(baseUrl),
        injectReportTool: false,
        nudgeToolUse: false,
        finalizeStructuredOutcome: false,
        systemPrompt: 'chat',
      });
      assert.equal(result.outcome, 'no_report');
      const completions = fake.requests.filter((row) => row.pathname === '/v1/chat/completions');
      assert.equal(completions.length, 1, 'no extra nudge completion');
      const userContents = (completions[0].body?.messages ?? [])
        .filter((m) => m.role === 'user')
        .map((m) => m.content);
      assert.equal(userContents.includes(SUB_AGENT_TOOL_USE_NUDGE_INSTRUCTION), false);
    });
  });

  test('nudgeToolUse false: announce-then-stop retries once without the sub-agent nudge', { timeout: 20_000 }, async () => {
    const announce =
      'The user wants the **status-bar Tray only**. Let me set up my task list and inspect the existing icon asset and available image tooling before building.';
    await withFake(
      [
        { emit: proseSseChunks(announce) },
        { emit: functionCallChunks('get_datetime', {}, 'call_dt') },
        { emit: proseSseChunks('It is noon.') },
      ],
      async (baseUrl, fake) => {
        const result = await runTurn({
          chatId: CHAT_UUID,
          seed: 'Use a tray-only status bar.',
          tools: [DATETIME_TOOL],
          model: { providerId: 'local-fake', id: 'fake-model' },
          deps: stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch }),
          execute: async () => ({ content: '2026-08-31T12:00:00.000Z' }),
          injectReportTool: false,
          nudgeToolUse: false,
          finalizeStructuredOutcome: false,
          systemPrompt: 'chat',
          limits: { maxTurns: 4 },
        });
        assert.equal(result.outcome, 'no_report');
        const completions = fake.requests.filter((row) => row.pathname === '/v1/chat/completions');
        assert.ok(completions.length >= 2, 'intent-to-act must spend a retry completion');
        const retryMessages = completions[1]?.body?.messages ?? [];
        const retryUser = retryMessages.filter((m) => m.role === 'user').map((m) => m.content);
        assert.ok(
          retryUser.includes(INTENT_TO_ACT_RETRY_INSTRUCTION),
          'retry completion must carry the intent-to-act control row',
        );
        // The provider sees a plain user row; the saved row is hidden from the chat.
        const wireRow = retryMessages.find((m) => m.role === 'user' && m.content === INTENT_TO_ACT_RETRY_INSTRUCTION);
        assert.equal('hiddenFromTranscript' in wireRow, false);
        const saved = (result.messages ?? []).find((m) => m.role === 'user' && m.content === INTENT_TO_ACT_RETRY_INSTRUCTION);
        if (saved) assert.equal(saved.hiddenFromTranscript, true);
        assert.ok(
          retryMessages.some((m) => m.role === 'assistant' && m.content === announce),
          'visible announce preamble must stay on the retry transcript',
        );
        const nudged = completions.some((row) =>
          (row.body?.messages ?? []).some(
            (m) => m.role === 'user' && m.content === SUB_AGENT_TOOL_USE_NUDGE_INSTRUCTION,
          ),
        );
        assert.equal(nudged, false, 'chat-shaped turns must still skip the generic tool-use nudge');
      },
    );
  });

  test('nudgeToolUse false: plain Done does not intent-retry', { timeout: 20_000 }, async () => {
    await withFake([{ emit: proseSseChunks('Done.') }], async (baseUrl, fake) => {
      const result = await runTurn({
        chatId: CHAT_UUID,
        seed: 'Hi',
        tools: [DATETIME_TOOL],
        model: { providerId: 'local-fake', id: 'fake-model' },
        deps: stubDeps(baseUrl),
        injectReportTool: false,
        nudgeToolUse: false,
        finalizeStructuredOutcome: false,
        systemPrompt: 'chat',
      });
      assert.equal(result.outcome, 'no_report');
      const completions = fake.requests.filter((row) => row.pathname === '/v1/chat/completions');
      assert.equal(completions.length, 1, 'plain Done must not spend a retry completion');
      const userContents = (completions[0].body?.messages ?? [])
        .filter((m) => m.role === 'user')
        .map((m) => m.content);
      assert.equal(userContents.includes(INTENT_TO_ACT_RETRY_INSTRUCTION), false);
      assert.equal(userContents.includes(SUB_AGENT_TOOL_USE_NUDGE_INSTRUCTION), false);
    });
  });

  test('nudgeToolUse default still nudges when tools are present (board)', { timeout: 20_000 }, async () => {
    await withFake(
      [{ emit: proseSseChunks('Prose first.') }, { emit: proseSseChunks('After nudge.') }],
      async (baseUrl, fake) => {
        await runTurn({
          chatId: CHAT_UUID,
          seed: 'Do the task.',
          tools: [DATETIME_TOOL],
          model: { providerId: 'local-fake', id: 'fake-model' },
          deps: stubDeps(baseUrl),
          limits: { maxTurns: 2 },
        });
        const completions = fake.requests.filter((row) => row.pathname === '/v1/chat/completions');
        assert.ok(completions.length >= 2, 'default still spends a nudge completion');
        const nudged = completions.some((row) =>
          (row.body?.messages ?? []).some(
            (m) => m.role === 'user' && m.content === SUB_AGENT_TOOL_USE_NUDGE_INSTRUCTION,
          ),
        );
        assert.ok(nudged, 'board default must still inject the tool-use nudge');
      },
    );
  });

  test('finalizeStructuredOutcome false nudges report_outcome instead of JSON-only finalization', { timeout: 20_000 }, async () => {
    const valid = {
      outcome: 'pass',
      summary: 'Called the tool after the nudge.',
      evidence: ['ok'],
    };
    await withFake(
      [
        {
          match: { nth: 0 },
          emit: proseSseChunks(
            JSON.stringify({
              summary: 'dumped findings instead of calling the tool',
              findings: [],
              artifacts: [],
            }),
          ),
        },
        { emit: functionCallChunks(DEFAULT_REPORT_TOOL_NAME, valid) },
      ],
      async (baseUrl, fake) => {
        const result = await runTurn({
          chatId: CHAT_UUID,
          seed: 'Finish up.',
          tools: [],
          model: { providerId: 'local-fake', id: 'fake-model' },
          deps: stubDeps(baseUrl),
          nudgeToolUse: false,
          finalizeStructuredOutcome: false,
        });
        assert.equal(result.outcome, 'pass');
        assert.equal(result.summary, valid.summary);
        const completions = fake.requests.filter((row) => row.pathname === '/v1/chat/completions');
        const dumpedJsonFinalization = completions.some((row) =>
          (row.body?.messages ?? []).some(
            (m) =>
              m.role === 'user' &&
              typeof m.content === 'string' &&
              m.content.includes('Final response (required)'),
          ),
        );
        assert.equal(dumpedJsonFinalization, false);
        const reportNudged = completions.some((row) =>
          (row.body?.messages ?? []).some(
            (m) =>
              m.role === 'user' &&
              typeof m.content === 'string' &&
              m.content.includes(DEFAULT_REPORT_TOOL_NAME) &&
              m.content.includes('must call'),
          ),
        );
        assert.ok(reportNudged, 'board-shaped turns must nudge the report tool');
      },
    );
  });

  test('a truncated reasoning round continues the work before reporting', { timeout: 20_000 }, async () => {
    const reasoning = JSON.stringify({ choices: [{ delta: { reasoning_content: 'Planning the edit.' } }] });
    const length = JSON.stringify({ choices: [{ delta: {}, finish_reason: 'length' }] });
    const edits = [];
    await withFake(
      [
        { match: { nth: 0 }, emit: [`data: ${reasoning}\n\n`, `data: ${length}\n\n`, 'event: end\ndata: {"status":"complete"}\n\n'] },
        { match: { nth: 1 }, emit: functionCallChunks('save_file', { path: 'example.ts', content: 'done' }, 'call_save') },
        { match: { nth: 2 }, emit: functionCallChunks(DEFAULT_REPORT_TOOL_NAME, { outcome: 'pass', summary: 'Implemented.', evidence: ['example.ts'] }) },
      ],
      async (baseUrl, fake) => {
        const result = await runTurn({
          chatId: CHAT_UUID,
          seed: 'Implement the file.',
          tools: [{ type: 'function', function: { name: 'save_file', parameters: { type: 'object' } } }],
          model: { providerId: 'local-fake', id: 'fake-model' },
          deps: stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch }),
          execute: async (name, args) => { edits.push({ name, args }); return { content: 'Saved.' }; },
          lazyTools: false,
          nudgeToolUse: false,
          finalizeStructuredOutcome: false,
          limits: { maxTurns: 3 },
        });
        assert.equal(result.outcome, 'pass');
        assert.deepEqual(edits, [{ name: 'save_file', args: { path: 'example.ts', content: 'done' } }]);
        const completions = fake.requests.filter(row => row.pathname === '/v1/chat/completions');
        assert.equal(completions.length, 3);
        const nextMessages = completions[1].body.messages;
        assert.ok(nextMessages.some(row => row.role === 'user' && row.content === WORK_AGENT_TRUNCATION_CONTINUE_INSTRUCTION));
        assert.equal(nextMessages.some(row => row.role === 'user' && typeof row.content === 'string' && row.content.includes('must call the report_outcome tool now')), false);
      },
    );
  });
});

// ── Incremental persist ──────────────────────────────────────────────────────

describe('P10-C settled incremental persist (MIN-768)', () => {
  const DATETIME_TOOL = {
    type: 'function',
    function: {
      name: 'get_datetime',
      description: 'Get the current date and time',
      parameters: { type: 'object', properties: {} },
    },
  };
  const CHAT_SHAPED = {
    injectReportTool: false,
    nudgeToolUse: false,
    finalizeStructuredOutcome: false,
    systemPrompt: 'chat system',
  };
  const PARTIAL = 'partial-should-not-persist';
  const EFFECTOR_JS = path.join(PROJECT_ROOT, 'server', 'sub-agents', 'effector-runner.js');

  /**
   * Stream one prose delta, then hang until `signal` aborts.
   * Delay the first chunk past LIVE_TRANSCRIPT_EMIT_MS so the throttled
   * unsettled snapshot actually fires (opening persist sets lastProgressEmit).
   */
  function hangingPartialResponse(signal, text) {
    const encoder = new TextEncoder();
    const chunk = `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`;
    const abortErr = () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      return err;
    };
    const stream = new ReadableStream({
      async start(controller) {
        try {
          await new Promise((resolve, reject) => {
            const timer = setTimeout(resolve, 120);
            if (signal?.aborted) {
              clearTimeout(timer);
              reject(abortErr());
              return;
            }
            signal?.addEventListener(
              'abort',
              () => {
                clearTimeout(timer);
                reject(abortErr());
              },
              { once: true },
            );
          });
          controller.enqueue(encoder.encode(chunk));
          await new Promise((_, reject) => {
            if (signal?.aborted) {
              reject(abortErr());
              return;
            }
            signal?.addEventListener('abort', () => reject(abortErr()), { once: true });
          });
        } catch (err) {
          try {
            controller.error(err);
          } catch {
            /* already closed */
          }
        }
      },
    });
    return new Response(stream, { headers: { 'content-type': 'text/event-stream' } });
  }

  function countingStore(inner) {
    const appends = [];
    return {
      appends,
      store: {
        load: (id) => inner.load(id),
        append(id, msg) {
          appends.push(msg);
          inner.append(id, msg);
        },
        setMeta: (id, meta) => inner.setMeta(id, meta),
      },
    };
  }

  async function waitFor(predicate, label, ms = 8_000) {
    const start = Date.now();
    while (Date.now() - start < ms) {
      if (predicate()) return;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error(`timed out waiting for ${label}`);
  }

  test('sub-agent retries still use the shared memory-backed dependencies', async () => {
    // P8-D continue retries hit isContinueTurn; persist must stay a no-op there.
    const source = fs.readFileSync(EFFECTOR_JS, 'utf8');
    assert.match(source, /createServerRunnerDeps\s*\(/);
    const { createServerRunnerDeps } = await import('../../server/runtime/server-runner-deps.js');
    const first = createServerRunnerDeps(async () => new Response());
    first.transcriptStore.append('memory-only', { role: 'user', content: 'scratch' });
    assert.equal(first.transcriptStore.load('memory-only').messages.length, 1);
    assert.equal(createServerRunnerDeps(async () => new Response()).transcriptStore.load('memory-only'), null);
    assert.match(source, /seedKind:\s*'continue'/);
  });

  test(
    'a tool round is in the store after the first settled emit, not only at turn end',
    { timeout: 20_000 },
    async () => {
      const store = createMemoryTranscriptStore();
      store.append(CHAT_UUID, { role: 'user', content: 'first' });
      store.append(CHAT_UUID, { role: 'assistant', content: 'hi' });
      store.append(CHAT_UUID, { role: 'user', content: 'what time is it' });

      /** @type {unknown[] | null} */
      let duringExecute = null;

      await withFake(
        [
          { match: { nth: 0 }, emit: functionCallChunks('get_datetime', {}, 'call_dt') },
          { emit: proseSseChunks('It is noon.') },
        ],
        async (baseUrl) => {
          const result = await runTurn({
            chatId: CHAT_UUID,
            seed: 'what time is it',
            seedKind: 'continue',
            tools: [DATETIME_TOOL],
            model: { providerId: 'local-fake', id: 'fake-model' },
            transcript: store,
            deps: stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch }),
            execute: async () => {
              // emitProgress(force) is a microtask queued before this await.
              await Promise.resolve();
              duringExecute = store.load(CHAT_UUID)?.messages ?? [];
              return { content: 'noon' };
            },
            ...CHAT_SHAPED,
          });
          assert.equal(result.outcome, 'no_report');
        },
      );

      assert.ok(duringExecute, 'execute must run');
      const toolAssistant = duringExecute.find(
        (m) => m.role === 'assistant' && Array.isArray(m.tool_calls),
      );
      assert.ok(toolAssistant, 'tool assistant row must already be persisted');
      assert.equal(toolAssistant.tool_calls[0]?.function?.name, 'get_datetime');
      assert.equal(
        duringExecute.some((m) => m.role === 'assistant' && m.content === 'It is noon.'),
        false,
        'final prose must not be persisted yet',
      );
    },
  );

  test(
    'stopping mid-stream keeps the settled prefix and one copy of the text already written',
    { timeout: 20_000 },
    async () => {
      const store = createMemoryTranscriptStore();
      store.append(CHAT_UUID, { role: 'user', content: 'first' });
      store.append(CHAT_UUID, { role: 'assistant', content: 'hi' });
      store.append(CHAT_UUID, { role: 'user', content: 'what time is it' });

      await withFake(
        [{ match: { nth: 0 }, emit: functionCallChunks('get_datetime', {}, 'call_dt') }],
        async (baseUrl) => {
          const controller = new AbortController();
          const events = [];
          let completions = 0;
          const innerPost = postChatCompletionsHttp;
          const turn = runTurn({
            chatId: CHAT_UUID,
            seed: 'what time is it',
            seedKind: 'continue',
            tools: [DATETIME_TOOL],
            model: { providerId: 'local-fake', id: 'fake-model' },
            transcript: store,
            signal: controller.signal,
            onEvent: (event) => events.push(event),
            deps: stubDeps(baseUrl, {
              runHeadlessToolBatch: passthroughBatch,
              postChatCompletions: async (provider, body, signal, opts) => {
                completions += 1;
                if (completions === 1) return innerPost(provider, body, signal, opts);
                return hangingPartialResponse(signal, PARTIAL);
              },
            }),
            execute: async () => ({ content: 'noon' }),
            ...CHAT_SHAPED,
          });
          await waitFor(
            () => events.some((e) => e.type === 'delta' && String(e.text).includes(PARTIAL)),
            'unsettled streaming delta',
          );
          controller.abort();
          const result = await turn;
          assert.equal(result.outcome, 'crashed');
        },
      );

      const persisted = store.load(CHAT_UUID)?.messages ?? [];
      assert.ok(
        persisted.some((m) => m.role === 'assistant' && Array.isArray(m.tool_calls)),
        'settled tool assistant must remain',
      );
      assert.ok(
        persisted.some((m) => m.role === 'tool'),
        'settled tool result must remain',
      );
      assert.deepEqual(
        persisted.filter((m) => String(m.content).includes(PARTIAL)).map((m) => [m.role, m.content]),
        [['assistant', PARTIAL.trim()]],
        'the reply the user saw must survive the stop, once',
      );
      assert.equal(persisted.at(-1).content, PARTIAL.trim(), 'the partial reply is the last row');
    },
  );

  test(
    'finally backstop after incremental persist appends nothing',
    { timeout: 20_000 },
    async () => {
      const inner = createMemoryTranscriptStore();
      inner.append(CHAT_UUID, { role: 'user', content: 'first' });
      inner.append(CHAT_UUID, { role: 'assistant', content: 'hi' });
      inner.append(CHAT_UUID, { role: 'user', content: 'second' });
      const { store, appends } = countingStore(inner);

      await withFake([{ emit: proseSseChunks('second reply') }], async (baseUrl) => {
        await runTurn({
          chatId: CHAT_UUID,
          seed: 'second',
          seedKind: 'continue',
          tools: [],
          model: { providerId: 'local-fake', id: 'fake-model' },
          transcript: store,
          deps: stubDeps(baseUrl),
          ...CHAT_SHAPED,
        });
      });

      // Seed was already stored. Incremental persist writes the reply once;
      // finally re-running from persistCursor must not write it again.
      assert.equal(appends.length, 1);
      assert.equal(appends[0]?.content, 'second reply');
      assert.deepEqual(
        (store.load(CHAT_UUID)?.messages ?? []).map((m) => `${m.role}:${m.content}`),
        ['user:first', 'assistant:hi', 'user:second', 'assistant:second reply'],
      );
    },
  );
});

// ── Round boundary ───────────────────────────────────────────────────────────

describe('P10-I onRoundBoundary (MIN-774)', () => {
  test('feedback arriving during final prose continues the same run with image pixels', { timeout: 20_000 }, async () => {
    await withFake([
      { match: { nth: 0 }, emit: proseSseChunks('Original answer.') },
      { emit: proseSseChunks('Updated from the screenshot.') },
    ], async (baseUrl, fake) => {
      let pending = false, consumed = false;
      const dataUrl = 'data:image/png;base64,YWJjZA==';
      const deps = stubDeps(baseUrl);
      const result = await runTurn({
        chatId: CHAT_UUID, seed: 'Inspect this.', tools: [],
        model: { providerId: 'local-fake', id: 'fake-model', vision: true },
        deps, injectReportTool: false, nudgeToolUse: false, finalizeStructuredOutcome: false,
        onEvent: event => { if (event.type === 'round_end') pending = true; },
        onRoundBoundary: () => {
          if (!pending || consumed) return null;
          consumed = true;
          return [{ role: 'user', content: 'Use this screenshot', images: [{ name: 'screen.png', dataUrl }] }];
        },
      });
      assert.equal(result.outcome, 'no_report', JSON.stringify(result));
      const requests = fake.requests.filter(row => row.pathname === '/v1/chat/completions');
      assert.equal(requests.length, 2);
      assert.equal(deps.transcriptStore.load(CHAT_UUID).messages.at(-1).content, 'Updated from the screenshot.');
      const messages = requests[1].body.messages;
      assert.equal(messages.filter(row => row.role === 'assistant' && row.content === 'Original answer.').length, 1);
      const correction = messages.find(row => Array.isArray(row.content) && row.content.some(part => part.type === 'image_url'));
      assert.ok(correction, 'the active runner must receive actual pixels');
      assert.equal(correction.content.find(part => part.type === 'image_url').image_url.url, dataUrl);
    });
  });
  test('mode handoff refreshes instructions and tools within the same turn', { timeout: 20_000 }, async () => {
    const tool = (name) => ({ type: 'function', function: {
      name, description: name, parameters: { type: 'object', properties: {} },
    } });
    await withFake([
      { match: { nth: 0 }, emit: functionCallChunks('set_chat_mode', {}, 'switch') },
      { match: { nth: 1 }, emit: functionCallChunks('save_file', {}, 'write') },
      { emit: proseSseChunks('Done.') },
    ], async (baseUrl, fake) => {
      let changed = false;
      let refreshed = false;
      const executed = [];
      await runTurn({
        chatId: CHAT_UUID, seed: 'Implement this.', systemPrompt: 'Plan instructions',
        tools: [tool('set_chat_mode')],
        model: { providerId: 'local-fake', id: 'fake-model' },
        deps: stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch }),
        injectReportTool: false, nudgeToolUse: false, finalizeStructuredOutcome: false,
        execute: async (name) => {
          executed.push(name);
          if (name === 'set_chat_mode') changed = true;
          return { content: 'ok' };
        },
        refreshRoundConfig: async () => {
          if (!changed || refreshed) return null;
          refreshed = true;
          return { systemPrompt: 'Build instructions', tools: [tool('save_file')] };
        },
      });
      const requests = fake.requests.filter((row) => row.pathname === '/v1/chat/completions');
      assert.equal(requests[0].body.messages[0].content, 'Plan instructions');
      assert.equal(requests[1].body.messages[0].content, 'Build instructions');
      assert.deepEqual(requests[1].body.tools.map((t) => t.function.name), ['save_file']);
      assert.deepEqual(executed, ['set_chat_mode', 'save_file']);
    });
  });
  const DATETIME_TOOL = {
    type: 'function',
    function: {
      name: 'get_datetime',
      description: 'Get the current date and time',
      parameters: { type: 'object', properties: {} },
    },
  };
  const STEER = 'Use pnpm not npm';
  const CHAT_SHAPED = {
    injectReportTool: false,
    nudgeToolUse: false,
    finalizeStructuredOutcome: false,
  };

  test('hook rows splice into the next round; omitted hook is unchanged', { timeout: 20_000 }, async () => {
    await withFake(
      [
        { match: { nth: 0 }, emit: functionCallChunks('get_datetime', {}, 'call_dt') },
        { emit: proseSseChunks('Switched to pnpm.') },
      ],
      async (baseUrl, fake) => {
        let boundaryCalls = 0;
        const result = await runTurn({
          chatId: CHAT_UUID,
          seed: 'What time is it?',
          tools: [DATETIME_TOOL],
          model: { providerId: 'local-fake', id: 'fake-model' },
          deps: stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch }),
          execute: async () => ({ content: 'noon' }),
          ...CHAT_SHAPED,
          onRoundBoundary: () => {
            boundaryCalls += 1;
            // First consult is the opening iteration — nothing pending yet.
            if (boundaryCalls !== 2) return null;
            return [{ role: 'user', content: STEER }];
          },
        });
        assert.equal(result.outcome, 'no_report');
        assert.ok(boundaryCalls >= 2, 'boundary must run after the tool round');
        const completions = fake.requests.filter((row) => row.pathname === '/v1/chat/completions');
        assert.ok(completions.length >= 2, 'tool round then follow-up completion');
        const first = completions[0].body?.messages ?? [];
        const second = completions[1].body?.messages ?? [];
        assert.equal(
          first.some((m) => m.role === 'user' && m.content === STEER),
          false,
          'steer must not land on the first completion',
        );
        assert.ok(
          second.some((m) => m.role === 'user' && m.content === STEER),
          'steer must splice into the next round',
        );
      },
    );
  });

  test('omitted hook does not splice a user row between rounds', { timeout: 20_000 }, async () => {
    await withFake(
      [
        { match: { nth: 0 }, emit: functionCallChunks('get_datetime', {}, 'call_dt') },
        { emit: proseSseChunks('It is noon.') },
      ],
      async (baseUrl, fake) => {
        const result = await runTurn({
          chatId: CHAT_UUID,
          seed: 'What time is it?',
          tools: [DATETIME_TOOL],
          model: { providerId: 'local-fake', id: 'fake-model' },
          deps: stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch }),
          execute: async () => ({ content: 'noon' }),
          ...CHAT_SHAPED,
        });
        assert.equal(result.outcome, 'no_report');
        const completions = fake.requests.filter((row) => row.pathname === '/v1/chat/completions');
        assert.ok(completions.length >= 2);
        const second = completions[1].body?.messages ?? [];
        assert.equal(
          second.some((m) => m.role === 'user' && m.content === STEER),
          false,
        );
      },
    );
  });

  test('throwing hook does not crash the turn', { timeout: 20_000 }, async () => {
    await withFake([{ emit: proseSseChunks('Done.') }], async (baseUrl) => {
      const result = await runTurn({
        chatId: CHAT_UUID,
        seed: 'Just finish.',
        tools: [],
        model: { providerId: 'local-fake', id: 'fake-model' },
        deps: stubDeps(baseUrl),
        ...CHAT_SHAPED,
        onRoundBoundary: () => {
          throw new Error('hook exploded');
        },
      });
      assert.equal(result.outcome, 'no_report');
    });
  });

  test('sub-agent effectors get their own browser and release it when the attempt ends', () => {
    const agents = fs.readFileSync(
      path.join(PROJECT_ROOT, 'server', 'sub-agents', 'effector-runner.js'),
      'utf8',
    );
    assert.equal(agents.includes('browserAgent: `sub:${runId}`'), true);
    assert.equal(agents.match(/releaseAgentBrowser\(/g)?.length, 2);
  });

  test('runner has no isChat / isBoard branch', () => {
    const runnerJs = fs.readFileSync(RUN_TURN_JS, 'utf8');
    const stripped = runnerJs.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:])\/\/[^\n]*/g, '$1');
    assert.equal(/\bisChat\b/.test(stripped), false);
    assert.equal(/\bisBoard\b/.test(stripped), false);
  });
});


for (const vision of [undefined, true, false]) {
  test(`screenshot pixels reach the next completion (vision=${vision})`, async () => {
    await withFake([
      { match: { nth: 0 }, emit: [
        'data: ' + JSON.stringify({ choices: [{ delta: { tool_calls: ['shot', 'shot2'].map((id, index) => ({ index, id, type: 'function', function: { name: 'browser_screenshot', arguments: '{}' } })) } }] }) + '\n\n',
        'data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }) + '\n\n',
        'event: end\ndata: {"status":"complete"}\n\n',
      ] },
      { emit: proseSseChunks('Inspected.') },
    ], async (baseUrl, fake) => {
      const dataUrl = 'data:image/png;base64,iVBORw0KGgo=';
      await runTurn({
        chatId: CHAT_UUID, seed: 'Inspect this page.',
        tools: [{ type: 'function', function: { name: 'browser_screenshot', parameters: { type: 'object', properties: {} } } }],
        model: { providerId: 'local-fake', id: 'fake-model' },
        injectReportTool: false, nudgeToolUse: false, finalizeStructuredOutcome: false,
        deps: stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch, ...(vision === undefined ? {} : { isVisionModel: () => vision }) }),
        execute: async () => ({ content: 'Screenshot saved.', attachments: [{ type: 'image', url: '/api/browser/screenshot/shot', mime: 'image/png', dataUrl }] }),
      });
      const requests = fake.requests.filter((row) => row.pathname === '/v1/chat/completions');
      assert.ok(requests.length >= 2);
      const messages = requests[1].body.messages;
      const images = messages.flatMap((row) => Array.isArray(row.content) ? row.content.filter((part) => part.type === 'image_url') : []);
      assert.equal(images.length, vision === false ? 0 : 2);
      const toolStart = messages.findIndex((row) => row.role === 'tool');
      assert.equal(messages[toolStart + 1].role, 'tool');
      assert.equal(messages.filter((row) => row.role === 'tool').length, 2);
      assert.ok(messages.filter((row) => row.role === 'tool').every((row) => row.content.startsWith('Screenshot saved.')));
      if (vision !== false) assert.equal(images[0].image_url.url, dataUrl);
      else assert.match(messages.find((row) => row.role === 'tool').content, /cannot view images/);
    });
  });
}


test('pause preserves the live conversation and excludes waiting from the attempt limit', { timeout: 10000 }, async () => {
  await withFake([
    { match: { nth: 0 }, emit: functionCallChunks('read_file', {}) },
    { match: { nth: 1 }, emit: proseSseChunks('Finished.') },
  ], async (baseUrl, fake) => {
    const gate = createPauseGate();
    const controller = new AbortController();
    let reached;
    const paused = new Promise(resolve => { reached = resolve; });
    let settled = false;
    const pending = runTurn({
      chatId: CHAT_UUID, seed: 'Read file',
      tools: [{ type: 'function', function: { name: 'read_file' } }],
      model: { providerId: 'local-fake', id: 'test-model' },
      limits: { wallClockMs: 1000 }, pauseGate: gate, signal: controller.signal,
      deps: stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch }),
      execute: async () => { gate.setPaused(true); reached(); return { content: 'preserved result' }; },
      injectReportTool: false, nudgeToolUse: false, finalizeStructuredOutcome: false,
    }).then(result => { settled = true; return result; });
    try {
      await paused;
      await new Promise(resolve => setTimeout(resolve, 1100));
      assert.equal(settled, false);
      assert.equal(fake.requests.filter(row => row.pathname === '/v1/chat/completions').length, 1);
      gate.setPaused(false);
      assert.notEqual((await pending).outcome, 'timeout');
      const requests = fake.requests.filter(row => row.pathname === '/v1/chat/completions');
      assert.equal(requests.length, 2);
      assert.ok(requests[1].body.messages.some(row => row.role === 'tool' && row.content.includes('preserved result')));
    } finally { controller.abort(); await pending; }
  });
});

test('turn context rides on the opening user message of every request and never reaches history', async () => {
  const tool = { type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } };
  await withFake([
    { match: { nth: 0 }, emit: functionCallChunks('read_file', { path: 'a.txt' }, 'read') },
    { match: { nth: 1 }, emit: proseSseChunks('Done.') },
  ], async (baseUrl, fake) => {
    const result = await runTurn({ chatId: CHAT_UUID, seed: 'Look at a.txt', tools: [tool], lazyTools: false,
      systemPrompt: 'Stable prompt', turnContext: 'Today is a test day.',
      limits: { maxTurns: 3 }, injectReportTool: false, nudgeToolUse: false, finalizeStructuredOutcome: false,
      model: { providerId: 'local-fake', id: 'fake-model' },
      deps: stubDeps(baseUrl, { runHeadlessToolBatch: passthroughBatch }),
      execute: async () => ({ content: 'contents' }),
    });
    const requests = fake.requests.filter(row => row.pathname === '/v1/chat/completions');
    assert.equal(requests.length, 2);
    for (const request of requests) {
      const users = request.body.messages.filter(row => row.role === 'user');
      assert.match(users.at(-1).content, /^<turn_context>\nToday is a test day\.\n<\/turn_context>\n\nLook at a\.txt$/);
      assert.ok(!JSON.stringify(request.body.messages.filter(row => row.role === 'system')).includes('test day'));
    }
    // The second request repeats the first one's messages byte for byte.
    assert.deepEqual(requests[1].body.messages.slice(0, requests[0].body.messages.length), requests[0].body.messages);
    assert.ok(!JSON.stringify(result.messages ?? []).includes('turn_context'));
  });
});
