/**
 * A proxy that ignores `stream: true` and answers with one plain JSON body must
 * still deliver its reply (or its error) to SSE consumers.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { resetMinnowHomeCache } from '../../server/config/home.js';
import { ensureMinnowLayout } from '../../server/config/home.js';
import { writeConfigJson } from '../../server/config/store.js';
import { createProvider } from '../../server/providers/store.js';
import { createGenerationState, deleteGenerationsForProviderShutdown } from '../../server/generations/store.js';
import { pumpUpstreamAsync } from '../../server/generations/upstream.js';
import { resetHostCooldownForTests } from '../../server/generations/host-cooldown.js';
import { parseSsePayloads } from '../../server/runner/sse-parse.js';

const previousHome = process.env.MINNOW_HOME;
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'minnow-json-reply-'));

before(async () => {
  process.env.MINNOW_HOME = home;
  resetMinnowHomeCache();
  await ensureMinnowLayout();
  await createProvider({ id: 'json-proxy', label: 'JSON proxy', baseUrl: 'http://127.0.0.1:9', apiKind: 'openai-v1' });
  await writeConfigJson('config.json', { fallbackChains: { enabled: false } });
});

after(() => {
  deleteGenerationsForProviderShutdown();
  // Restore, never unset: a late write must not fall through to the real home.
  if (previousHome !== undefined) process.env.MINNOW_HOME = previousHome;
  resetMinnowHomeCache();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

/** @param {string | string[]} body @param {string} [contentType] */
function mockReply(t, body, contentType = 'application/json', status = 200) {
  t.mock.method(globalThis, 'fetch', async () => {
    const parts = Array.isArray(body) ? body : [body];
    const stream = new ReadableStream({
      start(controller) {
        for (const part of parts) controller.enqueue(new TextEncoder().encode(part));
        controller.close();
      },
    });
    return new Response(stream, { status, headers: { 'Content-Type': contentType } });
  });
}

/** @param {object} body */
async function generate(body) {
  resetHostCooldownForTests();
  const state = createGenerationState({
    providerId: 'json-proxy',
    body: { model: 'proxy-model', messages: [{ role: 'user', content: 'hi' }], ...body },
    candidates: [{ providerId: 'json-proxy', modelId: 'proxy-model' }],
  });
  await pumpUpstreamAsync({ state });
  if (state.evictTimer) clearTimeout(state.evictTimer);
  const text = Buffer.concat(state.chunks).toString('utf8');
  const events = [];
  parseSsePayloads(text, (chunk) => events.push(chunk));
  return { state, text, events };
}

describe('JSON reply to a streaming request', () => {
  test('a completion is relayed as one SSE chunk and [DONE]; a non-streaming request stays raw', async (t) => {
    const completion = {
      id: 'chatcmpl-1', object: 'chat.completion', model: 'proxy-model',
      choices: [{ index: 0, message: { role: 'assistant', content: 'Hello from JSON' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
    };
    // Leading whitespace in its own read must not decide the body's kind.
    mockReply(t, ['\n  ', JSON.stringify(completion)], 'text/event-stream');
    const streamed = await generate({ stream: true });
    assert.equal(streamed.state.status, 'complete', streamed.state.errorMessage);
    assert.equal(streamed.events.length, 1);
    assert.equal(streamed.events[0].choices[0].delta.content, 'Hello from JSON');
    assert.equal(streamed.events[0].choices[0].finish_reason, 'stop');
    assert.deepEqual(streamed.events[0].usage, completion.usage);
    assert.match(streamed.text, /data: \[DONE\]\n\n$/);

    mockReply(t, JSON.stringify(completion));
    const plain = await generate({ stream: false });
    assert.equal(plain.state.status, 'complete');
    assert.deepEqual(JSON.parse(plain.text), completion);
  });

  test('tool calls keep their order, ids and text arguments', async (t) => {
    mockReply(t, JSON.stringify({
      choices: [{
        message: {
          role: 'assistant', content: null, reasoning_content: 'Look first.',
          tool_calls: [
            { id: 'call_a', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.md"}' } },
            { id: 'call_b', type: 'function', function: { name: 'list_dir', arguments: { path: '.' } } },
          ],
        },
        finish_reason: 'tool_calls',
      }],
    }));
    const { state, events } = await generate({ stream: true });
    assert.equal(state.status, 'complete', state.errorMessage);
    const delta = events[0].choices[0].delta;
    assert.equal(delta.reasoning_content, 'Look first.');
    assert.equal(delta.content, undefined);
    assert.deepEqual(delta.tool_calls.map((call) => [call.index, call.id, call.function.name, call.function.arguments]), [
      [0, 'call_a', 'read_file', '{"path":"a.md"}'],
      [1, 'call_b', 'list_dir', '{"path":"."}'],
    ]);
    assert.equal(events[0].choices[0].finish_reason, 'tool_calls');
  });

  test('an error body with a status code is classified like that HTTP status', async (t) => {
    mockReply(t, JSON.stringify({ error: { message: 'Invalid API key provided', type: 'invalid_request_error', code: '401' } }));
    const { state } = await generate({ stream: true });
    assert.equal(state.status, 'error');
    assert.equal(state.totalBytes, 0);
    assert.equal(state.errorMessage, 'Upstream HTTP 401: Invalid API key provided');
    assert.ok(fs.existsSync(path.join(home, 'debug', 'openai-upstream-last-error.json')),
      'failure dumps go to MINNOW_HOME, not the real home');
  });

  test('an error body without a status keeps the provider\'s words', async (t) => {
    mockReply(t, JSON.stringify({ error: 'Upstream model crashed' }), 'text/plain');
    const { state } = await generate({ stream: true });
    assert.equal(state.status, 'error');
    assert.equal(state.totalBytes, 0);
    assert.equal(state.errorMessage, 'Provider returned an error: Upstream model crashed');
  });

  test('real SSE mislabelled as JSON still streams, and an unparseable JSON body fails clearly', async (t) => {
    mockReply(t, ['data: {"choices":[{"delta":{"content":"o"}}]}\n\n', 'data: {"choices":[{"delta":{"content":"k"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n']);
    const sse = await generate({ stream: true });
    assert.equal(sse.state.status, 'complete');
    assert.equal(sse.events.map((event) => event.choices[0].delta.content).join(''), 'ok');

    mockReply(t, '{"choices": [');
    const broken = await generate({ stream: true });
    assert.equal(broken.state.status, 'error');
    assert.match(broken.state.errorMessage ?? '', /Could not parse completion response/);
  });
});
