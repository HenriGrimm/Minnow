/**
 * Malformed or truncated tool-call arguments never run the tool with `{}`;
 * the model gets a tool error that says why.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import {
  createMemoryTranscriptStore,
  createTurnRunner,
  executeToolCallBatch,
} from '../../server/runner/index.js';
import * as toolBatch from '../../server/runner/tool-batch.js';

const { parseToolArguments } = toolBatch;

const previousHome = process.env.MINNOW_HOME;
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'minnow-tool-arguments-'));
process.env.MINNOW_HOME = home;
after(() => {
  // Restore, never unset: a late write must not fall through to the real home.
  if (previousHome !== undefined) process.env.MINNOW_HOME = previousHome;
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const call = (args, id = 'call_1', name = 'read_file') => ({ id, type: 'function', function: { name, arguments: args } });

describe('parseToolArguments', () => {
  test('truncated JSON is an error that says the call looks cut off', () => {
    const { args, parseError } = parseToolArguments('{"path": "src/ma');
    assert.deepEqual(args, {});
    assert.match(parseError, /^Tool arguments were not valid JSON\. The call looks cut off after 16 characters\. The tool did not run/);
    assert.match(parseToolArguments('{"a":1} trailing').parseError, /^Tool arguments were not valid JSON\. The tool did not run/);
  });

  test('blank and null still mean no arguments; other non-objects are errors', () => {
    assert.deepEqual(parseToolArguments('  '), { args: {} });
    assert.deepEqual(parseToolArguments('null'), { args: {} });
    assert.match(parseToolArguments('[1,2]').parseError, /must be one JSON object/);
    assert.match(parseToolArguments('42').parseError, /must be one JSON object/);
  });

  test('double-encoded arguments are unwrapped once', () => {
    assert.deepEqual(parseToolArguments(JSON.stringify('{"path":"a.md"}')), { args: { path: 'a.md' } });
    assert.match(parseToolArguments(JSON.stringify(JSON.stringify('{"path":"a.md"}'))).parseError, /must be one JSON object/);
  });
});

describe('tool batch with malformed arguments', () => {
  test('the tool never runs and the outcome carries the error', async () => {
    const executed = [];
    const outcomes = await executeToolCallBatch({
      toolCalls: [call('{"path": "src/ma'), call('{"path":"b.md"}', 'call_2')],
      execute: async (name, args) => { executed.push(args); return { content: 'ok' }; },
    });
    assert.match(outcomes[0].parseError, /looks cut off/);
    assert.equal(outcomes[1].result.content, 'ok');
    assert.deepEqual(executed, [{ path: 'b.md' }]);
  });
});

function runner(rounds, executed) {
  let round = 0;
  const runHeadlessToolBatch = (options) => executeToolCallBatch(options);
  return createTurnRunner({
    transcriptStore: createMemoryTranscriptStore(),
    postChatCompletions: async () => {
      const body = rounds[Math.min(round, rounds.length - 1)];
      round += 1;
      return new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
    },
    runHeadlessToolBatch,
    resolveProvider: async () => ({ id: 'p', label: 'p', baseUrl: 'http://127.0.0.1:9', apiKind: 'openai-v1' }),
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
    applyContextPolicy: async (input) => ({ applied: false, messages: input.messages }),
  });
}

const toolRound = (args, finishReason) => `data: ${JSON.stringify({ choices: [{ index: 0,
  delta: { tool_calls: [{ index: 0, id: 'call_cut', type: 'function', function: { name: 'read_file', arguments: args } }] },
  finish_reason: finishReason }] })}\n\ndata: [DONE]\n\n`;
const proseRound = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'Done.' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`;

function runTurn(r, executed, extra = {}) {
  return r.run({
    runId: 'run-args', type: 'explore', task: 'Read a file.', systemPrompt: 'Test.',
    tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }],
    providerId: 'p', modelId: 'm', signal: new AbortController().signal,
    executeTool: async (name, args) => { executed.push({ name, args }); return { content: 'file body' }; },
    ...extra,
  });
}

describe('runner with malformed tool arguments', () => {
  test('a call cut off at the token limit becomes a tool error with a hint, never a run with {}', async () => {
    const executed = [];
    const out = await runTurn(runner([toolRound('{"path": "src/ma', 'length'), proseRound]), executed);
    assert.deepEqual(executed, []);
    const toolRow = out.messages.find((row) => row.role === 'tool');
    assert.match(toolRow.content, /looks cut off/);
    assert.equal(typeof toolBatch.TOOL_ARGUMENTS_LENGTH_HINT, 'string');
    assert.ok(toolRow.content.endsWith(toolBatch.TOOL_ARGUMENTS_LENGTH_HINT));
    assert.equal(out.summary, 'Done.');
  });

  test('the same broken call repeated is stopped by the repeat guard', async () => {
    const executed = [];
    await assert.rejects(
      runTurn(runner([toolRound('{"path": "src/ma', 'tool_calls')]), executed, { maxRepeatedToolCalls: 5 }),
      (err) => err?.name === 'RepeatedToolCallError',
    );
    assert.deepEqual(executed, []);
  });
});
