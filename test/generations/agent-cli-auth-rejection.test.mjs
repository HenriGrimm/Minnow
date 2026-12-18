import assert from 'node:assert/strict';
import { after, afterEach, before, test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createGenerationState } from '../../server/generations/store.js';
import { resetMinnowHomeCache } from '../../server/config/home.js';
import { classifyAgentCliFailure, isAgentCliSignedOutMessage } from '../../server/generations/agent-cli/errors.js';
import { pumpAgentCliUpstream, __setAgentCliPumpMocksForTests, __resetAgentCliPumpMocksForTests } from '../../server/generations/agent-cli/pump.js';
import { pumpAgentCliSession, __setAgentCliSessionMocksForTests, __resetAgentCliSessionMocksForTests } from '../../server/generations/agent-cli/session.js';
import { openClaudeInteractive } from '../../server/generations/agent-cli/claude-interactive.js';

const fakeCli = fileURLToPath(new URL('../fixtures/fake-agent-cli.mjs', import.meta.url));
const fakeAcp = fileURLToPath(new URL('../fixtures/fake-cursor-acp.mjs', import.meta.url));
// A token user is never recorded as signed out, so a developer's own key must not leak in.
const TOKEN_KEYS = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CODEX_API_KEY', 'OPENAI_API_KEY', 'CURSOR_API_KEY'];
const saved = Object.fromEntries([...TOKEN_KEYS, 'MINNOW_HOME', 'CLAUDE_CONFIG_DIR'].map(key => [key, process.env[key]]));
const states = [];
let home;

before(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-cli-auth-'));
  for (const key of TOKEN_KEYS) delete process.env[key];
  process.env.MINNOW_HOME = home;
  // Credential stamps for Claude come from this scratch folder, never the real login.
  process.env.CLAUDE_CONFIG_DIR = path.join(home, 'claude-config');
  resetMinnowHomeCache();
});
afterEach(async () => {
  for (const state of states) clearTimeout(state.evictTimer);
  states.length = 0;
  __resetAgentCliPumpMocksForTests();
  await __resetAgentCliSessionMocksForTests();
});
after(async () => {
  for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  resetMinnowHomeCache();
  await fs.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function oneShot(scenario, kind = 'claude') {
  const providerId = `fixture-${kind}`;
  const state = createGenerationState({ providerId, body: { model: 'fixture', stream: true, messages: [{ role: 'user', content: 'Hi' }] }, fallbackRole: 'default' });
  states.push(state);
  const seen = [];
  __setAgentCliPumpMocksForTests({ prepareInvocation: async input => {
    seen.push(input);
    return { command: process.execPath, args: [fakeCli], cwd: input.tempDir, stdin: input.prompt, signal: input.signal,
      env: { ...process.env, ...input.bridgeConfig.env, FAKE_AGENT_CLI_SCENARIO: scenario } };
  } });
  const runtime = { profile: { apiKind: 'agent-cli-v1', agentCli: { kind, maxConcurrent: 1 } }, secrets: {} };
  const run = () => pumpAgentCliUpstream({ state, runtime, candidate: { providerId, modelId: 'fixture' }, index: 0, idleMs: 2000, maxMs: 8000, canFailover: false });
  return { state, run, seen };
}

test('only explicit sign-in phrases count as signed out', () => {
  assert.equal(isAgentCliSignedOutMessage("Authentication required. Please run 'agent login' first."), true);
  assert.equal(isAgentCliSignedOutMessage('Not logged in. Authentication required.'), true);
  assert.equal(isAgentCliSignedOutMessage('Claude authentication_failed: '), true);
  assert.equal(isAgentCliSignedOutMessage('Your refresh token was already used. Please log out and sign in again.'), true);
  assert.equal(isAgentCliSignedOutMessage('HTTP 403: model not allowed for this organization'), false);
  assert.equal(isAgentCliSignedOutMessage('Failed to refresh token: connect ETIMEDOUT'), false);
  const refused = classifyAgentCliFailure({ error: new Error('Not logged in. Authentication required.') });
  assert.equal(refused.signedOut, true);
  assert.deepEqual(refused.failure, { status: 401, code: 'cli_signed_out' });
  const policy = classifyAgentCliFailure({ error: new Error('HTTP 403: model not allowed') });
  assert.equal(policy.auth, true);
  assert.equal(policy.signedOut, undefined);
  assert.equal(policy.failure, undefined);
});

test('a refused login fails the next send before any CLI starts, until a new login or a successful turn', async () => {
  const refused = oneShot('auth');
  const first = await refused.run();
  assert.equal(first.outcome, 'fatal');
  assert.deepEqual(first.failure, { status: 401, code: 'cli_signed_out' });
  assert.equal(refused.seen.length, 1);

  const blocked = oneShot('claude');
  const started = Date.now();
  const second = await blocked.run();
  assert.equal(second.outcome, 'fatal');
  assert.match(blocked.state.errorMessage, /Not signed in to Claude Code/);
  assert.equal(blocked.state.failure.status, 401);
  assert.equal(blocked.seen.length, 0, 'no CLI was prepared for a send that cannot succeed');
  assert.ok(Date.now() - started < 1000, 'the refusal is reported at once');

  // A new login rewrites the credential file, which lifts the record.
  await fs.mkdir(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
  await fs.writeFile(path.join(process.env.CLAUDE_CONFIG_DIR, '.credentials.json'), '{"renewed":true}');
  const renewed = oneShot('claude');
  assert.equal((await renewed.run()).outcome, 'complete');
  assert.equal(renewed.seen.length, 1);
});

test('a refusal from a token user is not recorded', async () => {
  const refused = oneShot('auth');
  process.env.ANTHROPIC_API_KEY = 'test-key-not-real';
  try {
    assert.equal((await refused.run()).outcome, 'fatal');
    const next = oneShot('claude');
    assert.equal((await next.run()).outcome, 'complete');
  } finally { delete process.env.ANTHROPIC_API_KEY; }
});

async function cursorTurn(chatId, env) {
  const invocations = [];
  __setAgentCliSessionMocksForTests({ prepareInvocation: async input => {
    invocations.push(input);
    const acp = Boolean(input.acp);
    return { command: process.execPath, args: [acp ? fakeAcp : fakeCli], cwd: input.tempDir, keepStdinOpen: acp,
      transport: acp ? 'acp' : 'stream-json', stdin: input.prompt, selectedModel: 'fixture',
      env: { ...process.env, ...env, CURSOR_DATA_DIR: path.join(home, 'cursor-data'), FAKE_AGENT_CLI_SCENARIO: 'cursor', ...input.bridgeConfig.env } };
  } });
  const providerId = 'fixture-cursor-auth';
  const state = createGenerationState({ providerId, chatId, fallbackRole: 'default', body: { model: 'fixture', stream: true, messages: [{ role: 'user', content: 'Hi' }], tools: [] } });
  states.push(state);
  const outcome = await pumpAgentCliSession({ state, runtime: { profile: { agentCli: { kind: 'cursor', maxConcurrent: 1 } }, secrets: {} },
    candidate: { providerId, modelId: 'fixture' }, index: 0, idleMs: 2000, maxMs: 5000, canFailover: false });
  return { state, outcome, invocations };
}

test('Cursor reports a refused ACP sign-in at once, without a replay run, and keeps ACP for the next turn', async () => {
  const refused = await cursorTurn('cursor-signed-out', { ACP_AUTH_REQUIRED: '1' });
  assert.equal(refused.outcome.outcome, 'fatal');
  assert.equal(refused.invocations.length, 1, 'no second (replay) process');
  assert.match(refused.state.errorMessage, /not signed in/i);
  assert.equal(refused.state.failure?.status, 401);
  const next = await cursorTurn('cursor-signed-out', {});
  assert.equal(next.state.status, 'complete', next.state.errorMessage);
  assert.equal(next.invocations[0].acp, true, 'ACP was not marked unavailable');
});

function interactiveSession(send) {
  const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.exitCode = null;
  let finish;
  const done = new Promise(resolve => { finish = resolve; });
  __setAgentCliSessionMocksForTests({
    prepareInvocation: async input => ({ transport: 'claude-interactive', stdin: JSON.stringify({ message: { content: input.prompt } }), env: {} }),
    openInteractive: async () => ({ child, done, send, stop: async () => { child.exitCode = 0; finish({ code: 0, stderr: '' }); } }),
  });
}

for (const [label, error] of [
  ['startup login screen', Object.assign(new Error('Claude Code is not signed in. Sign in from Models → Subscriptions, then retry.'), { failure: { status: 401, code: 'cli_signed_out' } })],
  ['StopFailure authentication_failed', new Error('Claude authentication_failed: ')],
]) test(`interactive Claude ${label} ends with signed-out failure facts`, async () => {
  interactiveSession(async () => { throw error; });
  const providerId = 'fixture-claude-interactive';
  const state = createGenerationState({ providerId, chatId: `interactive-${randomUUID()}`, fallbackRole: 'default',
    body: { model: 'fixture', stream: true, messages: [{ role: 'user', content: 'Hello.' }], tools: [] } });
  states.push(state);
  const outcome = await pumpAgentCliSession({ state, runtime: { profile: { agentCli: { kind: 'claude', maxConcurrent: 1, interactive: true } }, secrets: {} },
    candidate: { providerId, modelId: 'fixture' }, index: 0, idleMs: 2000, maxMs: 5000, canFailover: false });
  assert.equal(outcome.outcome, 'fatal');
  assert.deepEqual(state.failure, { status: 401, code: 'cli_signed_out' });
});

test('a signed-out interactive Claude fails within a second instead of waiting for the startup timeout', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-interactive-signed-out-'));
  const cwd = path.join(root, 'work');
  await fs.mkdir(cwd);
  let data, exit, killed = false;
  const writes = [];
  const run = await openClaudeInteractive({ command: 'fake-claude', args: [], cwd, env: {}, transport: 'claude-interactive' }, {
    bridge: { ready: new Promise(() => {}), queuePrompt: () => '/mcp__minnow__message x' },
    nativeId: randomUUID(), configRoot: path.join(root, 'config'),
    // A pid makes stop take the graceful path; the fake exits on Ctrl+C, so nothing is ever killed.
    spawnPty: () => ({ pid: 2147483644, onData: fn => { data = fn; }, onExit: fn => { exit = fn; },
      write(value) {
        writes.push(value);
        // The TUI's own exit on Ctrl+C: Minnow stops it gracefully, never by force.
        if (value === '\x03' && !killed) { killed = true; setImmediate(() => exit({ exitCode: 0 })); }
      },
      kill() { if (!killed) { killed = true; exit({ exitCode: 1 }); } },
    }),
  });
  t.after(async () => { await run.stop(); await fs.rm(root, { recursive: true, force: true, maxRetries: 5 }); });
  data('Select login method:\r\n 1. Claude account with subscription\r\n 2. Anthropic Console account');
  const started = Date.now();
  const error = await run.send('Hi').then(() => null, rejection => rejection);
  assert.ok(error, 'send must reject');
  assert.match(error.message, /not signed in/);
  assert.deepEqual(error.failure, { status: 401, code: 'cli_signed_out' });
  assert.ok(Date.now() - started < 1500, `rejected after ${Date.now() - started} ms`);
  assert.ok(writes.includes('\x03'), 'stopped with the TUI exit key');
  assert.ok(!writes.some(value => value === '\r' || value === '\r\n'), 'never answers the login screen');
});
