import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { prepareClaudeReasoningMod } from '../../server/generations/agent-cli/claude-reasoning-mod.js';

async function observer(t) {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-thinking-mod-'));
  t.after(() => fs.rm(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const dir = await prepareClaudeReasoningMod(cwd, { url: 'http://127.0.0.1:1234/thinking', token: 'test-token', sessionId: 'session' });
  const { register } = await import(pathToFileURL(path.join(dir, 'hooks', 'register.js')));
  let handler;
  register((name, fn) => { assert.equal(name, 'turn.step'); handler = fn; });
  return { cwd, handler };
}

test('native observer forwards thinking immediately and leaves all model chunks and the result intact', async t => {
  const { cwd, handler } = await observer(t);
  const chunks = [{ kind: 'engine', ref: 1 }, { kind: 'thinking', index: 0, text: 'First', ref: 2 },
    { kind: 'thinking', index: 0, text: ' thought.', ref: 3 }, { kind: 'text', index: 1, text: 'Reply', ref: 4 }];
  const result = { answer: 'Reply', usage: { output_tokens: 4 } }, posts = [];
  const stream = handler({ http: { fetch: async (url, options) => { posts.push({ url, ...options }); } } },
    { turnId: 'turn', index: 2 }, async function* () { yield* chunks; return result; });
  for (const chunk of chunks) {
    assert.equal((await stream.next()).value, chunk);
    if (chunk.kind === 'thinking') assert.equal(JSON.parse(posts.at(-1).body).delta, chunk.text);
  }
  assert.equal((await stream.next()).value, result);
  const bodies = posts.map(p => JSON.parse(p.body));
  assert.deepEqual(bodies.filter(b => b.delta !== undefined), ['First', ' thought.'].map((delta, index) => ({
    session_id: 'session', cwd, turn_id: 'turn', step_index: 2, block_index: 0, index, delta,
  })));
  assert.deepEqual(bodies.filter(b => b.text !== undefined).map(({ step_call, ...b }) => b), [{
    session_id: 'session', cwd, turn_id: 'turn', step_index: 2, block_index: 1, index: 0, text: 'Reply',
  }]);
  assert.ok(posts.every(p => p.headers.Authorization === 'Bearer test-token'));
});

test('native observer forwards reply text in order, per block, before Claude handles each chunk', async t => {
  const { cwd, handler } = await observer(t);
  const chunks = [{ kind: 'text', index: 0, text: 'Hello ' }, { kind: 'text', index: 0, text: '' },
    { kind: 'tool', index: 1, id: 'call', name: 'mcp__minnow__ping' }, { kind: 'text', index: 2, text: 'After' },
    { kind: 'text', index: 0, text: 'world.' }, { kind: 'text', index: 2, text: ' the tool.' }];
  const posts = [];
  const http = { fetch: async (url, options) => { posts.push(JSON.parse(options.body)); } };
  const run = async (step, items) => {
    const stream = handler({ http }, { turnId: 'turn', index: step }, async function* () { yield* items; return {}; });
    for (const chunk of items) {
      const before = posts.length;
      assert.equal((await stream.next()).value, chunk);
      if (chunk.kind === 'text' && chunk.text) assert.equal(posts.at(-1).text, chunk.text, 'posted before the chunk is yielded');
      else if (chunk.kind === 'text') assert.equal(posts.length, before, 'empty text is not posted');
    }
    await stream.next();
  };
  await run(0, chunks);
  await run(0, [{ kind: 'text', index: 0, text: 'Again.' }]);
  const texts = posts.filter(p => p.text !== undefined);
  assert.deepEqual(texts.map(({ step_call, ...p }) => p), [
    { block_index: 0, index: 0, text: 'Hello ' }, { block_index: 2, index: 0, text: 'After' },
    { block_index: 0, index: 1, text: 'world.' }, { block_index: 2, index: 1, text: ' the tool.' },
    { block_index: 0, index: 0, text: 'Again.' },
  ].map(p => ({ session_id: 'session', cwd, turn_id: 'turn', step_index: 0, ...p })));
  const [first, second] = [texts[0].step_call, texts[4].step_call];
  assert.ok(Number.isSafeInteger(first) && first >= 1 && texts.slice(0, 4).every(p => p.step_call === first));
  assert.ok(second > first, 'a repeated step starts its own sequence');
});

test('observer delivery failure leaves native output available and cancellation closes the upstream iterator', async t => {
  const { handler } = await observer(t);
  let closed = false;
  const chunk = { kind: 'thinking', index: 0, text: 'Visible in native Claude.' };
  const stream = handler({ http: { fetch: async () => { throw new Error('listener closed'); } } },
    { turnId: 'turn', index: 0 }, async function* () {
      try { yield chunk; yield { kind: 'text', text: 'Reply' }; }
      finally { closed = true; }
    });
  assert.equal((await stream.next()).value, chunk);
  await stream.return();
  assert.equal(closed, true);
});

test('observer leaves native subagents outside the parent reasoning and reply stream', async t => {
  const { handler } = await observer(t);
  const chunks = [{ kind: 'thinking', index: 0, text: 'Other agent.' }, { kind: 'text', index: 1, text: 'Subagent reply.' }];
  const stream = handler({ http: { fetch: async () => assert.fail('must not publish subagent output') } },
    { agentId: 'child', turnId: 'turn', index: 0 }, async function* () { yield* chunks; });
  for (const chunk of chunks) assert.equal((await stream.next()).value, chunk);
  assert.equal((await stream.next()).done, true);
});

test('native observer reports a streaming tool input by size and opening, throttled, never the body', async t => {
  const { handler } = await observer(t);
  const body = 'x'.repeat(5000);
  const chunks = [{ kind: 'tool', index: 1, id: 'call', name: 'mcp__minnow__save_file' },
    { kind: 'input', index: 1, json: '{"path":"index.html","content":"' },
    ...Array.from({ length: 10 }, (_, i) => ({ kind: 'input', index: 1, json: body.slice(i * 500, i * 500 + 500) })),
    { kind: 'input', index: 9, json: 'untracked block' }];
  const posts = [];
  const stream = handler({ http: { fetch: async (url, options) => { posts.push(JSON.parse(options.body)); } } },
    { turnId: 'turn', index: 0 }, async function* () { yield* chunks; return {}; });
  for (const chunk of chunks) assert.equal((await stream.next()).value, chunk);
  assert.deepEqual(posts[0], { session_id: 'session', cwd: posts[0].cwd, turn_id: 'turn', step_index: 0, block_index: 1, tool: 'mcp__minnow__save_file' });
  const progress = posts.slice(1);
  assert.ok(progress.length >= 2 && progress.length <= 4, `throttled: ${progress.length}`);
  assert.equal(progress[0].tool_chars, 32);
  assert.ok(progress.every(p => p.tool === 'mcp__minnow__save_file' && p.tool_head.length <= 512 && p.tool_head.startsWith('{"path":"index.html"')));
  assert.ok(!JSON.stringify(posts).includes('x'.repeat(600)), 'the body is never forwarded');
  assert.ok(progress.at(-1).tool_chars > 4000);
});
