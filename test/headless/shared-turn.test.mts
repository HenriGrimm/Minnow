import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMemoryTranscriptStore } from '../../server/runner/transcript-store.js';
import type { TranscriptMessage } from '../../server/runner/transcript-store';
import type { RunnerDeps } from '../../server/runner/adapters';
import { runHeadlessSharedTurn } from '../../src/headless/shared-turn.ts';
import { estimateApiMessagesTokens, applyServerContextPolicy } from '../../server/runner/context-budget.js';
import { recordContextEstimateBias } from '../../server/runner/estimate-calibration.js';
import type { ApiMessage } from '../../src/types';

const tool = { type: 'function' as const, function: { name: 'read_file', description: 'Read a file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } };
const call = { index: 0, id: 'read-1', type: 'function', function: { name: 'read_file', arguments: '{"path":"README.md"}' } };
function response(delta: unknown, finish_reason = 'stop', metadata = {}) {
  return new Response(`data: ${JSON.stringify({ choices: [{ delta, finish_reason }], ...metadata })}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
}
function deps(post: RunnerDeps['postChatCompletions']): RunnerDeps {
  return {
    transcriptStore: createMemoryTranscriptStore(),
    postChatCompletions: post,
    runHeadlessToolBatch: async options => {
      const results = [];
      for (const raw of options.toolCalls) {
        const tc = raw as typeof call;
        const result = await options.execute(tc.function.name, JSON.parse(tc.function.arguments), { toolCallId: tc.id });
        const outcome = { toolCall: tc, result };
        options.onToolDone?.(outcome);
        results.push(outcome);
      }
      return results;
    },
    resolveProvider: async () => ({ id: 'test', baseUrl: 'http://localhost:1', apiKind: 'openai-v1' }),
    getSubAgentTypeConfig: async () => ({}),
    resolveSamplerPreset: () => ({ preset: {}, maxTokens: 256 }),
    resolveThinkingMode: () => ({ mode: 'off' }),
    resolveThinkingBudgetTokens: () => ({ budgetTokens: null }),
    loadToolCallsMeta: async () => {},
    getToolCallsMetaSync: () => ({}),
    isConstrainedDecodingEnabledForProvider: () => false,
    readProviderCapabilities: async () => null,
    isStructuredOutcomeResponseFormatAvailable: () => false,
    resolveSendCapabilities: () => ({}),
    resolveModelContextLimit: () => null,
    applyContextPolicy: async input => applyServerContextPolicy(input as Parameters<typeof applyServerContextPolicy>[0]),
  };
}
function options(adapters: RunnerDeps) {
  return {
    chatId: 'headless-test',
    messages: [{ role: 'system', content: 'System prompt' }, { role: 'user', content: 'Read the README' }],
    systemPrompt: 'System prompt',
    tools: [tool],
    model: { providerId: 'test', id: 'model', sampler: { preset: { temperature: 0.1 }, maxTokens: 128 } },
    signal: new AbortController().signal,
    deps: adapters,
    execute: async () => ({ content: 'README content' }),
  };
}

test('headless turns honor both tool loading settings on the wire', async () => {
  for (const lazyTools of [true, false]) {
    let names: string[] = [];
    const adapters = deps(async (_provider, body) => {
      names = (body.tools as typeof tool[]).map(t => t.function.name);
      return response({ content: 'Done.' });
    });
    await runHeadlessSharedTurn({ ...options(adapters), lazyTools,
      tools: [tool, { ...tool, function: { ...tool.function, name: 'issue_list' } }] });
    assert.deepEqual(names, lazyTools ? ['read_file', 'search_tools', 'call_deferred_tool'] : ['read_file', 'issue_list']);
  }
});

test('shared headless core completes a tool round and retains persistence and JSON output records', async () => {
  let requests = 0;
  const bodies: Record<string, unknown>[] = [];
  const adapters = deps(async (provider, body, _signal, postOptions) => {
    assert.equal(provider.id, 'test');
    bodies.push(body);
    postOptions?.onGenerationId?.(`gen-${++requests}`);
    return requests === 1 ? response({ content: '', tool_calls: [call] }, 'tool_calls') : response({ content: 'Read successfully.' });
  });
  const result = await runHeadlessSharedTurn(options(adapters));
  assert.equal(result.result.outcome, 'no_report');
  assert.equal(result.assistantFinal, 'Read successfully.');
  assert.equal(requests, 2);
  assert.deepEqual(result.history.map(row => row.role), ['user', 'assistant', 'tool', 'assistant']);
  assert.equal(result.history[2].tool_call_id, 'read-1');
  assert.equal(result.turns[0].generationId, 'gen-1');
  assert.equal(result.turns[1].generationId, 'gen-2');
  assert.deepEqual(result.turns[0].toolCalls, [{ name: 'read_file', args: { path: 'README.md' }, resultPreview: 'README content' }]);
  assert.equal(bodies[0].model, 'model');
  assert.equal(bodies[0].temperature, 0.1);
  assert.equal(bodies[0].max_tokens, 128);
  assert.ok((bodies[1].messages as { role: string }[]).some(row => row.role === 'tool'));
});

test('ordinary prose completes without report tools or an extra forced tool round', async () => {
  let count = 0;
  const result = await runHeadlessSharedTurn(options(deps(async () => {
    count++;
    return response({ content: 'Ready.' });
  })));
  assert.equal(count, 1);
  assert.equal(result.assistantFinal, 'Ready.');
  assert.equal(result.result.outcome, 'no_report');
});

test('tool errors return to the model so it can correct the call and finish', async () => {
  let requests = 0;
  const recovered = await runHeadlessSharedTurn({
    ...options(deps(async (_provider, body) => {
      requests++;
      const messages = body.messages as { role: string; content: string }[];
      if (requests === 1) return response({ tool_calls: [call] }, 'tool_calls');
      if (requests === 2) {
        assert.match(messages.at(-1)!.content, /Error: file not found/);
        return response({ tool_calls: [{ ...call, id: 'read-2', function: { name: 'read_file', arguments: '{"path":"src/main.ts"}' } }] }, 'tool_calls');
      }
      assert.equal(messages.at(-1)!.content, 'Source read successfully');
      return response({ content: 'Recovered and finished.' });
    })),
    execute: async (_name, args) => ({ content: (args as { path: string }).path === 'README.md' ? 'Error: file not found' : 'Source read successfully' }),
  });
  assert.equal(requests, 3);
  assert.equal(recovered.result.outcome, 'no_report');
  assert.equal(recovered.assistantFinal, 'Recovered and finished.');
  assert.deepEqual(recovered.history.filter(row => row.role === 'tool').map(row => row.content), ['Error: file not found', 'Source read successfully']);
});

test('explicit turn limits can override the default headless ceilings', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  let count = 0;
  const result = await runHeadlessSharedTurn({
    ...options(deps(async (_provider, _body, signal) => {
      t.mock.timers.tick(6000);
      assert.equal(signal.aborted, false);
      count++;
      return count <= 101
        ? response({ tool_calls: [{ ...call, id: `read-${count}`, function: { name: 'read_file', arguments: JSON.stringify({ path: `file-${count}.ts` }) } }] }, 'tool_calls')
        : response({ content: 'Long build finished.' });
    })),
    limits: { maxTurns: 110, wallClockMs: 0 },
  });
  assert.equal(count, 102);
  assert.equal(result.result.outcome, 'no_report');
  assert.equal(result.assistantFinal, 'Long build finished.');
});

test('the caller can abort the active headless transport', async () => {
  const controller = new AbortController();
  let aborted = false;
  const result = await runHeadlessSharedTurn({
    ...options(deps(async (_provider, _body, signal) => {
      signal.addEventListener('abort', () => { aborted = true; }, { once: true });
      controller.abort(new Error('Build deadline exceeded'));
      signal.throwIfAborted();
      throw new Error('unreachable');
    })),
    signal: controller.signal,
  });
  assert.equal(aborted, true);
  assert.equal(result.result.outcome, 'crashed');
  assert.equal(result.assistantFinal, '');
});

test('unavailable tools never reach the headless executor', async () => {
  let count = 0;
  let executed = false;
  const result = await runHeadlessSharedTurn({
    ...options(deps(async () => {
      count++;
      return count === 1
        ? response({ tool_calls: [{ ...call, function: { name: 'save_file', arguments: '{"path":"README.md","content":"changed"}' } }] }, 'tool_calls')
        : response({ content: 'The write tool was unavailable.' });
    })),
    execute: async () => { executed = true; return { content: 'should not run' }; },
  });
  assert.equal(executed, false);
  assert.equal(result.result.outcome, 'no_report');
  assert.match(String(result.history.find(row => row.role === 'tool')?.content), /not available|not enabled|disabled|not allowed/i);
});

test('repeated tool rounds stop at the deterministic max-turn bound', async () => {
  let count = 0;
  const result = await runHeadlessSharedTurn({ ...options(deps(async () => {
    count++;
    return response({ tool_calls: [{ ...call, id: `call-${count}` }] }, 'tool_calls');
  })), limits: { maxTurns: 2 } });
  assert.equal(count, 2);
  assert.equal(result.result.outcome, 'timeout');
  assert.equal(result.history.filter(row => row.role === 'tool').length, 2);
});

test('provider failure returns an error without an invented successful final reply', async () => {
  const result = await runHeadlessSharedTurn(options(deps(async () => { throw new Error('provider unavailable'); })));
  assert.equal(result.result.outcome, 'crashed');
  if (result.result.outcome === 'crashed') assert.match(result.result.error, /provider unavailable/);
  assert.equal(result.assistantFinal, '');
});

test('identical tool and result pairs stop at the unattended repeat limit', async () => {
  let count = 0;
  const result = await runHeadlessSharedTurn({ ...options(deps(async () => {
    count++;
    return response({ tool_calls: [{ ...call, id: `repeat-${count}` }] }, 'tool_calls');
  })), limits: { maxRepeatedToolCalls: 5 } });
  assert.equal(count, 5);
  assert.equal(result.result.outcome, 'crashed');
  if (result.result.outcome === 'crashed') assert.match(result.result.error, /repeat|same result/i);
});

test('large tool output is compacted or rejected before any over-budget request', async () => {
  let count = 0;
  const result = await runHeadlessSharedTurn({
    ...options(deps(async (_provider, body) => {
      assert.ok(estimateApiMessagesTokens(body.messages as ApiMessage[]) <= 4096);
      count++;
      return count === 1 ? response({ tool_calls: [call] }, 'tool_calls') : response({ content: 'Done.' });
    })),
    execute: async () => ({ content: 'Large file line with structured source data 123456789.\n'.repeat(5000) }),
    limits: { contextBudget: { workingContextTokens: 4096, enforcementPolicy: 'compact', minRecentTurns: 1 } },
  });
  assert.ok(count >= 1 && count <= 2);
  assert.ok(result.result.outcome === 'no_report' || result.result.outcome === 'crashed');
  if (result.result.outcome === 'crashed') assert.match(result.result.error, /context|budget/i);
});

test('supervised builds retain context above 32K when the model window allows it or is unknown', async () => {
  const systemPrompt = 'Build instructions with source context.\n'.repeat(5000);
  assert.ok(estimateApiMessagesTokens([{ role: 'system', content: systemPrompt }]) > 32768);
  for (const modelWindow of [131072, null]) {
    let requests = 0;
    const adapters = deps(async (_provider, body) => {
      requests++;
      assert.equal((body.messages as ApiMessage[])[0].content, systemPrompt);
      return response({ content: 'Full context retained.' });
    });
    adapters.resolveModelContextLimit = () => modelWindow;
    const result = await runHeadlessSharedTurn({
      ...options(adapters),
      systemPrompt,
      messages: [{ role: 'system', content: systemPrompt }, { role: 'user', content: 'Build the app.' }],
    });
    assert.equal(requests, 1);
    assert.equal(result.result.outcome, 'no_report');
    assert.equal(result.assistantFinal, 'Full context retained.');
  }
});

test('supervised builds compact against chat watermarks and recall original tool results', async () => {
  const messages: ApiMessage[] = [{ role: 'system', content: 'Build the app.' }, { role: 'user', content: 'Implement the plan.' }];
  for (let i = 0; i < 12; i++) {
    messages.push(
      { role: 'assistant', content: '', tool_calls: [{ ...call, id: `context-${i}` }] },
      { role: 'tool', tool_call_id: `context-${i}`, content: `Source file ${i}\n${'export const value = 123456789;\n'.repeat(200)}` },
    );
  }
  const modelWindow = 8192;
  assert.ok(estimateApiMessagesTokens(messages) > modelWindow);
  const compacted: number[] = [];
  let requests = 0;
  const adapters = deps(async (_provider, body) => {
    requests++;
    const tokens = estimateApiMessagesTokens(body.messages as ApiMessage[]);
    assert.ok(tokens < modelWindow, `Compacted prompt used ${tokens} tokens`);
    if (requests === 1) {
      assert.ok(tokens < modelWindow * 0.4);
      assert.ok((body.tools as typeof tool[]).some(row => row.function.name === 'recall_history'));
      return response({ tool_calls: [{ ...call, id: 'recall-original', function: { name: 'recall_history', arguments: '{"rows":"2"}' } }] }, 'tool_calls');
    }
    const recalled = (body.messages as ApiMessage[]).find(row => row.role === 'tool' && row.tool_call_id === 'recall-original');
    assert.match(String(recalled?.content), /Source file 0/);
    assert.match(String(recalled?.content), /export const value = 123456789;/);
    return response({ content: 'Build completed after compaction.' });
  });
  adapters.resolveModelContextLimit = () => modelWindow;
  const result = await runHeadlessSharedTurn({
    ...options(adapters),
    messages: messages as TranscriptMessage[],
    systemPrompt: 'Build the app.',
    limits: { contextBudget: { enforcementPolicy: 'compact', highWater: 0.6, lowWater: 0.4, minRecentTurns: 3 } },
    onEvent: event => { if (event.type === 'context_compaction') compacted.push(event.tokensAfter); },
  });
  assert.equal(result.result.outcome, 'no_report', JSON.stringify({ result: result.result, compacted }));
  assert.equal(result.assistantFinal, 'Build completed after compaction.');
  assert.equal(requests, 2);
  assert.ok(compacted.length >= 1);
  assert.ok(compacted[0] < modelWindow * 0.4);
});

test('Codex compacts on measured occupancy plus pending tool results, despite a misleading transcript estimate', async () => {
  const messages: TranscriptMessage[] = [{ role: 'user', content: 'Review the source files.' }];
  for (let i = 0; i < 12; i++) {
    messages.push(
      { role: 'assistant', content: '', tool_calls: [{ ...call, id: `prior-${i}` }] },
      { role: 'tool', tool_call_id: `prior-${i}`, content: 'export const value = 123456789;\n'.repeat(2100) },
    );
  }
  const window = 828_400;
  const reply = 'source line\n'.repeat(1000);
  const replyTokens = estimateApiMessagesTokens([{ role: 'tool', tool_call_id: 'read', content: reply }]);
  const checkpoints: number[] = [];
  let requests = 0;
  const adapters = deps(async () => {
    requests++;
    if (requests === 4) return response({ content: 'Finished.' });
    if (requests === 1) {
      // A concurrent chat on this model underestimated its native prompt.
      recordContextEstimateBias('codex-compaction-regression', 400_000, 100_000);
    }
    // One native reading spans two handoffs. Only their combined replies cross 80%.
    const used = requests === 1 ? 151_252 : window * 0.8 - 1.5 * replyTokens;
    return response({ tool_calls: [{ ...call, id: `read-${requests}` }] }, 'tool_calls', {
      minnow_cli: { transport: 'app-server', context: { used, input: used - 100, limit: window } },
    });
  });
  adapters.resolveModelContextLimit = () => 1_000_000;
  const result = await runHeadlessSharedTurn({
    ...options(adapters),
    model: { providerId: 'codex-cli', id: 'codex-compaction-regression' },
    messages,
    execute: async () => ({ content: `File ${requests}\n${reply}` }),
    onEvent: event => { if (event.type === 'context_compaction') checkpoints.push(requests); },
  });
  assert.equal(result.assistantFinal, 'Finished.');
  assert.deepEqual(checkpoints, [3]);
});

test('API providers compact on measured prompt usage when the local estimate runs low', async () => {
  // Agent CLIs (Claude Code) and dense tokenizers report far more prompt
  // tokens than the local estimate; the measured size must trigger compaction.
  const messages: TranscriptMessage[] = [{ role: 'user', content: 'Review the source files.' }];
  for (let i = 0; i < 12; i++) {
    messages.push(
      { role: 'assistant', content: '', tool_calls: [{ ...call, id: `prior-${i}` }] },
      { role: 'tool', tool_call_id: `prior-${i}`, content: 'export const value = 123456789;\n'.repeat(200) },
    );
  }
  const window = 100_000;
  assert.ok(estimateApiMessagesTokens(messages as ApiMessage[]) < window * 0.5);
  const checkpoints: number[] = [];
  let requests = 0;
  const adapters = deps(async (_provider, body) => {
    requests++;
    if (requests === 3) return response({ content: 'Finished.' });
    const prompt = requests === 1 ? window * 0.5 : window * 0.95;
    void body;
    return response({ tool_calls: [{ ...call, id: `read-${requests}` }] }, 'tool_calls', {
      usage: { prompt_tokens: prompt, completion_tokens: 50 },
    });
  });
  adapters.resolveModelContextLimit = () => window;
  const result = await runHeadlessSharedTurn({
    ...options(adapters),
    model: { providerId: 'claude-code-cli', id: 'measured-compaction-regression' },
    messages,
    onEvent: event => { if (event.type === 'context_compaction') checkpoints.push(requests); },
  });
  assert.equal(result.assistantFinal, 'Finished.');
  assert.deepEqual(checkpoints, [2]);
});

test('wall clock timeout aborts the active generation transport', async () => {
  let aborted = false;
  const result = await runHeadlessSharedTurn({ ...options(deps(async (_provider, _body, signal) => {
    await new Promise((_, reject) => signal.addEventListener('abort', () => {
      aborted = true;
      reject(new DOMException('Aborted', 'AbortError'));
    }, { once: true }));
    throw new Error('unreachable');
  })), limits: { wallClockMs: 20 } });
  assert.equal(aborted, true);
  assert.equal(result.result.outcome, 'timeout');
});
