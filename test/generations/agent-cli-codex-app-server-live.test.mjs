import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createFakeCodexResponses } from '../fixtures/codex-app-server-responses.mjs';
import { resolveAgentCliBin, applyAgentCliCaptureEnv } from '../../server/generations/agent-cli/resolve-bin.js';
import { __setCodexInvocationForTests, shutdownCodexSessions } from '../../server/generations/codex-app-server/manager.js';
import { pumpCodexAppServer } from '../../server/generations/codex-app-server/pump.js';
import { createGenerationState } from '../../server/generations/store.js';
import { resetMinnowHomeCache } from '../../server/config/home.js';
import { toolImageFollowUpFromAttachments } from '../../server/runner/tool-image-follow-up.js';
import { createToolExposure } from '../../server/runner/tool-exposure.js';
import { CODEX_CODE_MODE_IMAGE_OUTPUT } from '../../server/generations/codex-app-server/code-mode-images.js';

test('real installed app-server drives Minnow streams, exactly-once tool rounds and warm turns without replay', {
  skip: process.env.MINNOW_CODEX_APP_SERVER_SMOKE !== '1', timeout: 60_000,
}, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-codex-live-'));
  const endpoint = await createFakeCodexResponses();
  const oldHome = process.env.MINNOW_HOME, oldCodexHome = process.env.CODEX_HOME;
  const states = [];
  let processes = 0;
  process.env.MINNOW_HOME = root; process.env.CODEX_HOME = root; resetMinnowHomeCache();
  try {
    const bin = await resolveAgentCliBin({ kind: 'codex' });
    __setCodexInvocationForTests(async session => {
      processes++;
      const configPath = path.join(session.home, 'config.toml');
      const original = await fs.readFile(configPath, 'utf8');
      await fs.writeFile(configPath, `model_provider = "fixture"\n${original.replace('[features]', '[features]\nenable_request_compression = false')}\n[model_providers.fixture]\nname = "Fixture"\nbase_url = ${JSON.stringify(endpoint.baseUrl)}\nwire_api = "responses"\nrequires_openai_auth = false\n`);
      const env = {};
      for (const key of ['PATH', 'Path', 'SystemRoot', 'TEMP', 'TMP', 'APPDATA', 'LOCALAPPDATA']) if (process.env[key]) env[key] = process.env[key];
      Object.assign(env, { CODEX_HOME: session.home, HOME: session.home, USERPROFILE: session.home });
      return { ...bin, cwd: session.home, env: applyAgentCliCaptureEnv(env, bin.command) };
    });
    const imageUrl = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
    const imagePart = { type: 'image_url', image_url: { url: imageUrl } };
    const messages = [{ role: 'system', content: 'Minnow controls tools.' },
      { role: 'user', content: [{ type: 'text', text: 'Read files.' }, imagePart] }];
    const tools = [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: {} } } }];
    async function round(script) {
      if (script) endpoint.scripts.push(script);
      const state = createGenerationState({ providerId: 'codex-cli', chatId: 'live-app-server', fallbackRole: 'default',
        body: { model: 'fixture-model', stream: true, messages, tools,
          minnow_cli_turn_context: 'Current document: recovery-notes.md' } }); states.push(state);
      const outcome = await pumpCodexAppServer({ state, runtime: { profile: { agentCli: { kind: 'codex' } }, secrets: {} },
        candidate: { providerId: 'codex-cli', modelId: 'fixture-model' }, index: 0, idleMs: 5000, maxMs: 15_000, canFailover: false });
      assert.equal(outcome.outcome, 'complete', state.errorMessage);
      const rows = Buffer.concat(state.chunks).toString().split('\n\n').filter(row => row.startsWith('data: {')).map(row => JSON.parse(row.slice(6)));
      const content = rows.map(row => row.choices?.[0]?.delta?.content ?? '').join('');
      const calls = rows.flatMap(row => row.choices?.[0]?.delta?.tool_calls ?? []).map(({ index, ...call }) => call);
      messages.push({ role: 'assistant', content, ...(calls.length ? { tool_calls: calls } : {}) });
      for (const call of calls) messages.push({ role: 'tool', tool_call_id: call.id, content: `Recorded ${call.id}` },
        toolImageFollowUpFromAttachments([{ type: 'image', dataUrl: imageUrl }]));
      return { rows, calls, content };
    }
    endpoint.scripts.push({ reasoning: { summary: ['**Checking files**'], content: ['Read both files before comparing them.'] },
      calls: [{ id: 'first', name: 'mn_tool_0' }, { id: 'second', name: 'mn_tool_0' }] }, { text: 'Done.', deltas: ['Do', 'ne.'] });
    const first = await round();
    assert.ok(first.calls.length === 1 || first.calls.length === 2);
    assert.equal(first.rows.map(row => row.choices?.[0]?.delta?.reasoning ?? '').join(''),
      '**Checking files**\n\nRead both files before comparing them.');
    // Older installs serialize dynamic calls; 0.166.0 can deliver both together.
    // The invariant is two distinct Minnow calls with no replay, not grouping.
    const calls = [...first.calls];
    if (calls.length === 1) calls.push(...(await round()).calls);
    assert.equal(calls.length, 2);
    assert.equal(new Set(calls.map(call => call.id)).size, 2);
    assert.equal((await round()).content, 'Done.');
    const hasImage = value => JSON.stringify(value).includes('"type":"input_image"');
    assert.ok(hasImage(endpoint.requests[0].input), 'attachment reaches the installed CLI model request');
    assert.ok(endpoint.requests[1].input.some(item => item.type === 'function_call_output'
      && hasImage(item.output)), 'tool screenshot reaches the pending native result');
    const forwarding = [];
    const checkpoints = [];
    for (let i = 0; i < 10; i++) {
      messages.push({ role: 'user', content: i === 0 ? [imagePart] : `Follow-up ${i}` });
      const result = await round({ text: 'Warm.', deltas: ['Wa', 'rm.'] });
      assert.equal(result.content, 'Warm.');
      forwarding.push(result.rows.at(-1).minnow_cli.timings.forwarding_max_ms);
      const timings = result.rows.at(-1).minnow_cli.timings;
      checkpoints.push(Object.fromEntries(Object.entries(timings).filter(([key]) => key.startsWith('checkpoint_'))));
    }
    assert.equal(processes, 1);
    assert.equal(endpoint.requests.length, 12);
    assert.ok(endpoint.requests.every(row => row.tools.every(tool => ['mn_tool_0', 'mn_read_batch', 'exec', 'wait'].includes(tool.name))));
    assert.ok(Math.max(...forwarding) < 50, `Forwarding exceeded 50 ms: ${forwarding}`);
    assert.ok(checkpoints.every(row => row.checkpoint_ms >= 0 && row.checkpoint_thread_read_ms >= 0
      && row.checkpoint_history_hash_ms >= 0 && row.checkpoint_write_ms >= 0));
    const checkpointRanges = Object.fromEntries(Object.keys(checkpoints[0]).map(key => {
      const samples = checkpoints.map(row => row[key]);
      return [key, { min: Math.min(...samples), max: Math.max(...samples) }];
    }));
    t.diagnostic(JSON.stringify({ warmTurns: checkpoints.length, forwardingMaxMs: Math.max(...forwarding), checkpointRanges }));
    assert.equal(states.length, first.calls.length === 1 ? 13 : 12);
    const billed = () => states.reduce((sum, state) => sum + Buffer.concat(state.chunks).toString().split('\n\n')
      .filter(row => row.startsWith('data: {')).map(row => JSON.parse(row.slice(6)))
      .reduce((roundSum, row) => roundSum + (row.usage?.total_tokens ?? 0), 0), 0);
    assert.equal(billed(), endpoint.requests.length * 25, 'Each native request is billed exactly once across tool rounds');
    await shutdownCodexSessions();
    messages.push({ role: 'user', content: [imagePart, { type: 'text', text: 'After restart.' }] });
    const restored = await round({ text: 'Resumed.' });
    assert.equal(restored.content, 'Resumed.');
    assert.equal(restored.rows.at(-1).minnow_cli.continuation, 'resumed');
    assert.equal(restored.rows.at(-1).usage.total_tokens, 25);
    assert.equal(processes, 2);
    assert.ok(hasImage(endpoint.requests.at(-1).input.at(-1)), 'new image survives disk resume');
    // Losing a native binding after execution must seed the recorded result,
    // including when there is no new user input to submit.
    endpoint.scripts.push({ calls: [{ id: 'rebuild', name: 'mn_tool_0' }] });
    messages.push({ role: 'user', content: 'Read once more.' });
    assert.equal((await round()).calls.length, 1);
    await shutdownCodexSessions();
    assert.equal((await round({ text: 'Recovered from the recorded result.' })).content, 'Recovered from the recorded result.');
    assert.equal(processes, 3);
    const seeded = endpoint.requests.at(-1).input;
    assert.ok(seeded.some(item => item.type === 'function_call_output' && item.output.includes('Recorded')));
    assert.ok(JSON.stringify(seeded).includes('Current document: recovery-notes.md'), 'Rebuilt tool continuation retains current turn context');
    // This abandoned handoff was killed before the native CLI reported its
    // usage. The replacement must never invent that missing count.
    assert.equal(billed(), (endpoint.requests.length - 1) * 25);
    // Transport read batches fan out independently of version-specific native
    // grouping; both member results must still return exactly once.
    messages.push({ role: 'user', content: 'Read two files independently.' });
    const beforeBatch = endpoint.requests.length;
    const grouped = await round({ calls: [{ id: 'parallel-exec', name: 'exec', namespace: 'functions',
      code: 'text(await tools.mn_read_batch({calls:[{name:"read_file",arguments:{}},{name:"read_file",arguments:{}}]}));' }] });
    assert.equal(grouped.calls.length, 2, 'code-mode independent reads reach Minnow in one batch');
    assert.equal(grouped.rows.at(-1).minnow_cli.timings.tool_batch_count, 2);
    assert.equal((await round({ text: 'Both results received.' })).content, 'Both results received.');
    assert.equal(endpoint.requests.length - beforeBatch, 2, 'one inference for the batch, one for the answer');
    assert.equal(processes, 3, 'batch continuation retains the native process');
    const returned = JSON.stringify(endpoint.requests.at(-1).input);
    for (const call of grouped.calls) assert.ok(returned.includes(`Recorded ${call.id}`), 'both real results return through exec');
    await shutdownCodexSessions();
    messages.push({ role: 'user', content: 'Continue after the batch and restart.' });
    const batchResumed = await round({ text: 'Batch resumed.' });
    assert.equal(batchResumed.content, 'Batch resumed.');
    assert.equal(batchResumed.rows.at(-1).minnow_cli.continuation, 'resumed');
    assert.equal(processes, 4);

    messages.push({ role: 'user', content: 'Show the browser screenshot.' });
    const imageCall = await round({ calls: [{ id: 'screenshot-exec', name: 'exec', namespace: 'functions',
      code: 'const r = await tools.mn_tool_0({});\n' + CODEX_CODE_MODE_IMAGE_OUTPUT }] });
    assert.equal(imageCall.calls.length, 1);
    const screenshotInput = endpoint.requests.at(-1).input;
    assert.ok(screenshotInput.some(item => item.role === 'developer' &&
      item.content.some(part => part.text?.includes(CODEX_CODE_MODE_IMAGE_OUTPUT))), 'The model receives the screenshot output example');
    messages.at(-1).content.push(imagePart);
    assert.equal((await round({ text: 'Screenshot checked.' })).content, 'Screenshot checked.');
    const screenshotOutput = endpoint.requests.at(-1).input.findLast(item => item.type === 'custom_tool_call_output');
    assert.ok(Array.isArray(screenshotOutput?.output));
    assert.equal(screenshotOutput.output.filter(item => item.type === 'input_image').length, 2);
    const screenshotText = screenshotOutput.output.filter(item => item.type === 'input_text').map(item => item.text).join('\n');
    assert.match(screenshotText, /Recorded/);
    assert.doesNotMatch(screenshotText, /data:image\//);
    assert.equal(processes, 4, 'Formatting screenshot output keeps the native session');

    // Exercise both dynamic schemas through the installed CLI. A search result
    // must reach the next inference without replacing the native session.
    const issue = { type: 'function', function: { name: 'issue_list', parameters: { type: 'object', properties: {} } } };
    const exposure = createToolExposure([issue], { apiKind: 'agent-cli-v1', lazyTools: true });
    tools.splice(0, tools.length, ...exposure.tools);
    messages.splice(1, messages.length - 1, { role: 'user', content: 'Find issues.' });
    const search = await round({ calls: [{ id: 'discover', name: 'mn_tool_0', args: { query: 'select:issue_list' } }] });
    assert.equal(search.calls[0].function.name, 'search_tools');
    const afterDiscovery = processes;
    const schema = exposure.deferredTools.search(search.calls[0].function.arguments);
    messages.at(-2).content = schema;
    const args = { name: 'issue_list', arguments: {} };
    const invoke = await round({ calls: [{ id: 'invoke', name: 'mn_tool_1', args }] });
    assert.ok(JSON.stringify(endpoint.requests.at(-1).input).includes('issue_list'));
    assert.equal(invoke.calls[0].function.name, 'call_deferred_tool');
    assert.deepEqual(exposure.deferredTools.resolveCall(invoke.calls[0].function.arguments), args);
    assert.equal((await round({ text: 'Issues received.' })).content, 'Issues received.');
    assert.equal(processes, afterDiscovery);
  } finally {
    await shutdownCodexSessions(); __setCodexInvocationForTests();
    for (const state of states) clearTimeout(state.evictTimer);
    await endpoint.close();
    if (oldHome == null) delete process.env.MINNOW_HOME; else process.env.MINNOW_HOME = oldHome;
    if (oldCodexHome == null) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = oldCodexHome;
    resetMinnowHomeCache(); await fs.rm(root, { recursive: true, force: true, maxRetries: 5 });
  }
});
