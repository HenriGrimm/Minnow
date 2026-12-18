/**
 * A stream that ends with text but no finish_reason: complete when [DONE]
 * arrived (some providers never send finish_reason), cut off when it did not.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import {
  createMemoryTranscriptStore,
  createTurnRunner,
  runHeadlessToolBatchStub,
} from '../../server/runner/index.js';
import { classifyStreamEnd } from '../../server/runner/stream-end.js';
import { createSseEventBuffer, feedSseEventBuffer, flushSseEventBuffer } from '../../server/runner/sse-parse.js';

const previousHome = process.env.MINNOW_HOME;
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'minnow-stream-cut-off-'));
process.env.MINNOW_HOME = home;
after(() => {
  // Restore, never unset: a late write must not fall through to the real home.
  if (previousHome !== undefined) process.env.MINNOW_HOME = previousHome;
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const sse = (...events) => events.map((event) => `data: ${typeof event === 'string' ? event : JSON.stringify(event)}\n\n`).join('');
const prose = (content) => ({ choices: [{ index: 0, delta: { content } }] });

function runner(body, reports = []) {
  return createTurnRunner({
    transcriptStore: createMemoryTranscriptStore(),
    postChatCompletions: async () => new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }),
    runHeadlessToolBatch: runHeadlessToolBatchStub,
    resolveProvider: async () => ({ id: 'sloppy-proxy', label: 'Sloppy', baseUrl: 'http://127.0.0.1:9', apiKind: 'openai-v1' }),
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
    reportBackgroundError: (kind, detail) => reports.push({ kind, detail }),
  });
}

function run(r, modelId, onMessagesChange) {
  return r.run({
    runId: 'run-cut-off', type: 'explore', task: 'Answer.', systemPrompt: 'Test.', tools: [],
    providerId: 'sloppy-proxy', modelId, signal: new AbortController().signal,
    executeTool: async () => ({ content: '' }), onMessagesChange,
  });
}

describe('stream end without finish_reason', () => {
  test('the parser reports [DONE], and text plus [DONE] classifies as complete', () => {
    let done = 0;
    const chunks = [];
    const buffer = createSseEventBuffer();
    feedSseEventBuffer(buffer, sse(prose('Hi'), '[DONE]').slice(0, -2), (chunk) => chunks.push(chunk), () => { done += 1; });
    assert.equal(done, 0, 'an unterminated event is not parsed early');
    flushSseEventBuffer(buffer, (chunk) => chunks.push(chunk), () => { done += 1; });
    assert.equal(chunks.length, 1);
    assert.equal(done, 1);

    assert.deepEqual(
      classifyStreamEnd({ finishReason: undefined, toolCallsCount: 0, textLength: 2, streamDone: true }),
      { kind: 'complete', finishReasonMissing: true },
    );
    assert.equal(classifyStreamEnd({ finishReason: undefined, toolCallsCount: 0, textLength: 2 }).kind, 'incomplete');
    assert.equal(classifyStreamEnd({ finishReason: undefined, toolCallsCount: 0, textLength: 0, streamDone: true }).kind, 'incomplete');
  });

  test('a reply that ends with [DONE] but no finish_reason completes, reported once per model', async () => {
    const reports = [];
    const body = sse(prose('The answer'), prose(' is 42.'), '[DONE]');
    const first = await run(runner(body, reports), 'model-a');
    assert.equal(first.summary, 'The answer is 42.');
    await run(runner(body, reports), 'model-a');
    await run(runner(body, reports), 'model-b');
    const missing = reports.filter((row) => row.kind === 'stream-end-no-finish-reason');
    assert.deepEqual(missing.map((row) => row.detail.modelId), ['model-a', 'model-b']);
    assert.equal(missing[0].detail.providerId, 'sloppy-proxy');
  });

  test('a reply cut off without [DONE] keeps its partial prose and says so', async () => {
    let settled = null;
    await assert.rejects(
      run(runner(sse(prose('Half of an ans'))), 'model-c', (messages, meta) => { if (meta?.settled) settled = messages; }),
      { message: "The model's reply was cut off before it finished. The partial reply was kept." },
    );
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(settled?.at(-1), { role: 'assistant', content: 'Half of an ans' });
  });
});
