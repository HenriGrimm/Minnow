import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { normalizeCodexUsage, normalizeClaudeUsage, normalizeCursorUsage } from '../../server/models/cli-usage-normalize.js';
import { CliUsageError, readClaudeUsageCredentials, readClaudeAccountUsage } from '../../server/models/claude-cli-usage.js';
import { readCodexAccountUsage } from '../../server/models/codex-cli-usage.js';
import { cursorAuthPath, readCursorUsageCredentials, readCursorAccountUsage } from '../../server/models/cursor-cli-usage.js';
import { readAntigravityAccountUsage } from '../../server/models/antigravity-cli-usage.js';
import { createAgentCliUsageService } from '../../server/models/agent-cli-usage.js';
import { admitAgentCli } from '../../server/generations/agent-cli/admission.js';

const data = { plan: 'pro', windows: [{ id: 'weekly', label: 'Weekly', usedPercent: 29,
  windowMinutes: 10080, resetsAt: '2027-01-01T00:00:00.000Z' }] };

test('Codex normalizes dynamic windows and prefers multiple buckets without duplicating the legacy bucket', () => {
  const result = normalizeCodexUsage({ rateLimits: { primary: { usedPercent: 99 }, credits: { unlimited: false, balance: '0', token: 'secret' } },
    rateLimitsByLimitId: { codex: { primary: { usedPercent: 29, windowDurationMins: 10080, resetsAt: 1791588043 }, secondary: null },
      other: { limitName: 'Other models', primary: { usedPercent: 42, windowDurationMins: 15, resetsAt: null } } } }, { planType: 'pro', email: 'private@example.com' });
  assert.equal(result.windows.length, 2);
  assert.equal(result.windows[0].label, 'Weekly');
  assert.equal(result.windows[0].usedPercent, 29);
  assert.equal(result.windows[0].resetsAt, new Date(1791588043000).toISOString());
  assert.equal(result.windows[1].label, 'Other models · 15-minute');
  assert.equal(result.windows[1].resetsAt, null);
  assert.deepEqual(result.credits, { unlimited: false, balance: '0' });
  assert.equal(JSON.stringify(result).includes('private'), false);
  assert.equal(JSON.stringify(result).includes('secret'), false);
});

test('normalizers distinguish valid zero usage from absent or malformed measurements', () => {
  assert.equal(normalizeCodexUsage({ rateLimits: { primary: { usedPercent: 0 } } }).windows[0].usedPercent, 0);
  assert.deepEqual(normalizeCodexUsage({ rateLimits: { primary: { usedPercent: '0' }, secondary: { usedPercent: -1 } } }).windows, []);
  const result = normalizeClaudeUsage({ five_hour: { utilization: 0, resets_at: null }, seven_day: { utilization: 33, resets_at: '2026-10-07T20:00:00+00:00' },
    seven_day_opus: null, extra_usage: { utilization: 50 }, private_future_field: { utilization: 80 }, seven_day_sonnet: { utilization: 105, resets_at: 'bad' } }, 'max');
  assert.deepEqual(result.windows.map(row => row.usedPercent), [0, 33, 105]);
  assert.equal(result.windows[1].resetsAt, '2026-10-07T20:00:00.000Z');
  assert.equal(result.windows[2].resetsAt, null);
});

test('cache coalesces reads, respects manual refresh cooldown and backoff, and retains labeled last-known data', async () => {
  let time = Date.parse('2026-10-03T00:00:00Z');
  let calls = 0;
  let failure = false;
  const service = createAgentCliUsageService({ now: () => time, loadCredentials: async () => ({ key: 'account-1' }),
    readUsage: async () => { calls++; if (failure) throw new CliUsageError('error', 'Temporarily limited', 180000); return data; } });
  const [a, b] = await Promise.all([service.get('codex'), service.get('codex')]);
  assert.deepEqual(a, b);
  assert.equal(calls, 1);
  await service.get('codex', { refresh: true });
  assert.equal(calls, 1);
  time += 11000;
  await service.get('codex', { refresh: true });
  assert.equal(calls, 2);
  time += 61000;
  failure = true;
  const stale = await service.get('codex');
  assert.equal(stale.status, 'stale');
  assert.equal(stale.fetchedAt, new Date(time - 61000).toISOString());
  assert.deepEqual(stale.windows, data.windows);
  assert.equal(Date.parse(stale.retryAt), time + 180000);
  time += 120000;
  await service.get('codex', { refresh: true });
  assert.equal(calls, 3, 'manual refresh cannot bypass provider backoff');
  time += 3700000;
  const expired = await service.get('codex');
  assert.equal(expired.status, 'error');
  assert.equal(expired.fetchedAt, null);
  assert.deepEqual(expired.windows, []);
});

test('busy Codex probes defer without accumulating provider failures during a long chat', async () => {
  let time = Date.now();
  let busy = false;
  const service = createAgentCliUsageService({ now: () => time, loadCredentials: async () => ({ key: 'account-1' }),
    readUsage: () => busy ? readCodexAccountUsage() : data });
  await service.get('codex');
  time += 61_000;
  const release = await admitAgentCli('codex-cli');
  try {
    busy = true;
    for (let i = 0; i < 3; i++) {
      const result = await service.get('codex');
      assert.equal(result.status, 'stale');
      assert.deepEqual(result.windows, data.windows);
      assert.equal(Date.parse(result.retryAt), time + 10_000);
      time += 10_000;
    }
  } finally { release(); }
  busy = false;
  assert.equal((await service.get('codex')).status, 'ready');
});

test('native credential fingerprints invalidate snapshots while guarded Codex token refresh preserves the same account', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-usage-identity-test-'));
  try {
    const file = path.join(root, 'auth.json');
    await fs.writeFile(file, '{"tokens":{"account_id":"account-a","access_token":"first"}}');
    let calls = 0;
    const service = createAgentCliUsageService({ readUsage: async () => {
      calls++;
      if (calls === 1) await fs.writeFile(file, '{"tokens":{"account_id":"account-a","access_token":"refreshed"}}');
      return data;
    } });
    const options = { env: { CODEX_HOME: root } };
    assert.equal((await service.get('codex', options)).status, 'ready');
    await service.get('codex', options);
    assert.equal(calls, 1, 'same account token refresh is cached under the refreshed credentials');
    await fs.writeFile(file, '{"tokens":{"account_id":"account-b","access_token":"other"}}');
    await service.get('codex', options);
    assert.equal(calls, 2, 'a different account never receives the previous snapshot');
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('account changes cannot reuse or paint another login snapshot, and sign-out clears old measurements', async () => {
  let time = 1000000;
  let key = 'first';
  let mode = 'ready';
  const service = createAgentCliUsageService({ now: () => time, loadCredentials: async () => ({ key }),
    readUsage: async () => {
      if (mode === 'switch') { key = 'second'; return data; }
      if (mode === 'failed-switch') { key = 'third'; throw new Error('request failed'); }
      if (mode === 'signed-out') throw new CliUsageError('signed-out', 'Sign in again');
      if (mode === 'secret-error') throw new Error('token-secret-must-not-leak');
      return data;
    } });
  await service.get('claude');
  time += 61000;
  mode = 'switch';
  assert.equal((await service.get('claude')).status, 'unavailable');
  mode = 'secret-error';
  const failed = await service.get('claude');
  assert.deepEqual(failed.windows, []);
  assert.equal(JSON.stringify(failed).includes('token-secret'), false);
  time += 61000;
  mode = 'ready';
  await service.get('claude');
  time += 61000;
  mode = 'signed-out';
  const signedOut = await service.get('claude');
  assert.equal(signedOut.status, 'signed-out');
  assert.deepEqual(signedOut.windows, []);
  time += 61000;
  mode = 'ready';
  await service.get('claude');
  time += 61000;
  mode = 'failed-switch';
  const changed = await service.get('claude');
  assert.equal(changed.status, 'unavailable');
  assert.deepEqual(changed.windows, []);
  assert.equal((await service.get('gemini')).status, 'unsupported');
});

test('Claude credentials follow inference auth configuration and expired logins never trigger refresh', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-claude-usage-test-'));
  try {
    await fs.mkdir(path.join(root, '.claude'));
    const file = path.join(root, '.claude', '.credentials.json');
    await fs.writeFile(file, JSON.stringify({ claudeAiOauth: { accessToken: 'private-token', expiresAt: Date.now() + 3600000, subscriptionType: 'max' } }));
    const options = { env: {}, homeDir: root, platform: 'win32' };
    assert.deepEqual(await readClaudeUsageCredentials(options), { token: 'private-token', plan: 'max' });
    assert.equal((await readClaudeUsageCredentials({ ...options, env: { CLAUDE_CODE_OAUTH_TOKEN: 'env-token' } })).token, 'env-token');
    for (const override of [{ cliToken: 'api-key' }, { env: { ANTHROPIC_API_KEY: 'api-key' } }, { env: { ANTHROPIC_BASE_URL: 'http://localhost' } }]) {
      await assert.rejects(readClaudeUsageCredentials({ ...options, ...override }), error => error.status === 'unsupported');
    }
    await fs.writeFile(file, JSON.stringify({ claudeAiOauth: { accessToken: 'expired-token', expiresAt: 1 } }));
    await assert.rejects(readClaudeUsageCredentials(options), error => error.status === 'signed-out' && !error.message.includes('expired-token'));
    await fs.writeFile(file, JSON.stringify({ claudeAiOauth: { accessToken: 'expired-token', refreshToken: 'native-refresh-token', expiresAt: 1 } }));
    const renewable = await readClaudeUsageCredentials(options);
    assert.equal(renewable.needsRenewal, true);
    await assert.rejects(readClaudeAccountUsage(renewable, { fetch: () => assert.fail('renewable login must not call usage') }), error => error.status === 'unavailable'
      && !/sign in|expired-token|native-refresh-token/i.test(error.message));
    const keychain = await readClaudeUsageCredentials({ env: {}, homeDir: path.join(root, 'missing'), platform: 'darwin', runProcess: async (command, args) => {
      assert.equal(command, '/usr/bin/security');
      assert.deepEqual(args, ['find-generic-password', '-s', 'Claude Code-credentials', '-w']);
      return { code: 0, stdout: '{"claudeAiOauth":{"accessToken":"keychain-token"}}' };
    } });
    assert.equal(keychain.token, 'keychain-token');
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('Claude endpoint uses bounded authenticated GET, never follows redirects, and redacts provider errors', async () => {
  const login = { token: 'secret-token', plan: 'max' };
  const result = await readClaudeAccountUsage(login, { fetch: async (url, init) => {
    assert.equal(url, 'https://api.anthropic.com/api/oauth/usage');
    assert.equal(init.headers.Authorization, 'Bearer secret-token');
    assert.equal(init.redirect, 'error');
    assert.ok(init.signal);
    return new Response('{"seven_day":{"utilization":33,"resets_at":null}}');
  } });
  assert.equal(result.windows[0].usedPercent, 33);
  for (const [status, expected] of [[401, 'unavailable'], [403, 'unavailable'], [429, 'error'], [500, 'error']]) {
    await assert.rejects(readClaudeAccountUsage(login, { fetch: async () => new Response('secret-token', { status, headers: { 'Retry-After': '120' } }) }),
      error => error.status === expected && !error.message.includes('secret-token'));
  }
  await assert.rejects(readClaudeAccountUsage(login, { fetch: async () => new Response('{}') }), error => error.status === 'unavailable');
  await assert.rejects(readClaudeAccountUsage(login, { fetch: async () => new Response('x'.repeat(256 * 1024 + 1)) }), /size limit/);
});

test('Codex usage only initializes and reads account RPCs in a private home, syncs refreshed login and cleans up on failure', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-codex-usage-test-'));
  try {
    const authPath = path.join(root, 'auth.json');
    await fs.writeFile(authPath, '{"tokens":"original"}');
    let privateHome;
    let closed = false;
    const calls = [];
    const options = { env: { CODEX_HOME: root }, resolveBin: async () => ({ command: 'fake-codex', argsPrefix: [] }),
      createRpc: invocation => {
        privateHome = invocation.cwd;
        assert.notEqual(privateHome, root);
        assert.equal(invocation.env.CODEX_HOME, privateHome);
        return { initialize: async () => calls.push('initialize'), request: async method => {
          calls.push(method);
          assert.equal(await fs.readFile(path.join(privateHome, 'auth.json'), 'utf8'), '{"tokens":"original"}');
          if (method === 'account/read') return { account: { type: 'chatgpt', planType: 'pro' } };
          await fs.writeFile(path.join(privateHome, 'auth.json'), '{"tokens":"refreshed"}');
          return { rateLimits: { primary: { usedPercent: 29, windowDurationMins: 10080 } } };
        }, close: async () => { closed = true; } };
      } };
    const result = await readCodexAccountUsage(options);
    assert.equal(result.windows[0].usedPercent, 29);
    assert.deepEqual(calls, ['initialize', 'account/read', 'account/rateLimits/read']);
    assert.equal(closed, true);
    assert.equal(await fs.readFile(authPath, 'utf8'), '{"tokens":"refreshed"}');
    await assert.rejects(fs.access(privateHome), { code: 'ENOENT' });
    closed = false;
    await assert.rejects(readCodexAccountUsage({ ...options, createRpc: invocation => {
      privateHome = invocation.cwd;
      return { initialize: async () => {}, request: async () => ({ account: { type: 'apiKey' } }), close: async () => { closed = true; } };
    } }), error => error.status === 'unsupported');
    assert.equal(closed, true);
    await assert.rejects(fs.access(privateHome), { code: 'ENOENT' });
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

const jwt = claims => `h.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.sig`;

test('Cursor normalizes billing-cycle meters and keeps valid zero usage', () => {
  const result = normalizeCursorUsage({ billingCycleStart: '1790384019000', billingCycleEnd: '1792976019000',
    planUsage: { totalSpend: 26628, totalPercentUsed: 56.3, autoPercentUsed: 58.8, apiPercentUsed: 0, privateField: 'secret' } },
  { planName: 'Pro', price: '$20/mo' });
  assert.deepEqual(result.windows.map(row => [row.id, row.label, row.usedPercent]), [['total', 'Total', 56.3], ['auto', 'Auto', 58.8], ['api', 'API', 0]]);
  assert.equal(result.windows[0].windowMinutes, 43200);
  assert.equal(result.windows[0].resetsAt, new Date(1792976019000).toISOString());
  assert.equal(result.plan, 'Pro');
  assert.equal(JSON.stringify(result).includes('secret'), false);
  assert.deepEqual(normalizeCursorUsage({ planUsage: { totalPercentUsed: '5' } }).windows, []);
  assert.equal(normalizeCursorUsage({ planUsage: { totalPercentUsed: 5 } }).windows[0].resetsAt, null);
});

test('Cursor credentials mirror the CLI store per platform and never refresh an expired login', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-cursor-usage-test-'));
  try {
    assert.equal(cursorAuthPath({ platform: 'win32', env: { APPDATA: root }, homeDir: 'x' }), path.join(root, 'Cursor', 'auth.json'));
    assert.equal(cursorAuthPath({ platform: 'darwin', env: {}, homeDir: root }), path.join(root, '.cursor', 'auth.json'));
    assert.equal(cursorAuthPath({ platform: 'linux', env: { XDG_CONFIG_HOME: root }, homeDir: 'x' }), path.join(root, 'cursor', 'auth.json'));
    const options = { platform: 'win32', env: { APPDATA: root }, homeDir: root };
    await assert.rejects(readCursorUsageCredentials(options), error => error.status === 'signed-out');
    await fs.mkdir(path.join(root, 'Cursor'));
    const file = path.join(root, 'Cursor', 'auth.json');
    const token = jwt({ sub: 'auth0|user_1', exp: Math.floor(Date.now() / 1000) + 3600 });
    await fs.writeFile(file, JSON.stringify({ accessToken: token, refreshToken: 'refresh-secret' }));
    assert.deepEqual(await readCursorUsageCredentials(options), { token, accountKey: 'auth0|user_1' });
    for (const override of [{ cliToken: 'key' }, { env: { ...options.env, CURSOR_API_KEY: 'key' } }, { env: { ...options.env, CURSOR_API_ENDPOINT: 'http://localhost' } }]) {
      await assert.rejects(readCursorUsageCredentials({ ...options, ...override }), error => error.status === 'unsupported');
    }
    const expired = jwt({ sub: 'auth0|user_1', exp: 1 });
    await fs.writeFile(file, JSON.stringify({ accessToken: expired, refreshToken: 'refresh-secret' }));
    const renewable = await readCursorUsageCredentials(options);
    assert.equal(renewable.needsRenewal, true);
    await assert.rejects(readCursorAccountUsage(renewable, { fetch: () => assert.fail('renewable login must not call usage') }),
      error => error.status === 'unavailable' && !error.message.includes(expired));
    await fs.writeFile(file, 'not json');
    await assert.rejects(readCursorUsageCredentials(options), error => error.status === 'error');
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('Cursor endpoint posts the dashboard RPCs, tolerates a missing plan and redacts provider errors', async () => {
  const login = { token: 'secret-token' };
  const calls = [];
  const usage = '{"billingCycleEnd":"1792976019000","planUsage":{"totalPercentUsed":40}}';
  const result = await readCursorAccountUsage(login, { fetch: async (url, init) => {
    calls.push(url);
    assert.equal(init.method, 'POST');
    assert.equal(init.body, '{}');
    assert.equal(init.headers.Authorization, 'Bearer secret-token');
    assert.equal(init.headers['Connect-Protocol-Version'], '1');
    assert.equal(init.redirect, 'error');
    return url.endsWith('/GetPlanInfo') ? new Response('{"planInfo":{"planName":"Pro"}}') : new Response(usage);
  } });
  assert.deepEqual(calls.sort(), ['https://api2.cursor.sh/aiserver.v1.DashboardService/GetCurrentPeriodUsage',
    'https://api2.cursor.sh/aiserver.v1.DashboardService/GetPlanInfo']);
  assert.equal(result.plan, 'Pro');
  assert.equal(result.windows[0].usedPercent, 40);
  const noPlan = await readCursorAccountUsage(login, { fetch: async url => url.endsWith('/GetPlanInfo') ? new Response('', { status: 500 }) : new Response(usage) });
  assert.equal(noPlan.plan, null);
  assert.equal(noPlan.windows.length, 1);
  for (const [status, expected] of [[401, 'unavailable'], [403, 'unavailable'], [429, 'error'], [500, 'error']]) {
    await assert.rejects(readCursorAccountUsage(login, { fetch: async () => new Response('secret-token', { status, headers: { 'Retry-After': '120' } }) }),
      error => error.status === expected && !error.message.includes('secret-token'));
  }
  await assert.rejects(readCursorAccountUsage(login, { fetch: async () => new Response('{}') }), error => error.status === 'unavailable');
});

test('Cursor token refresh by the CLI keeps the same-subject snapshot while another account is rejected', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-cursor-identity-test-'));
  try {
    await fs.mkdir(path.join(root, 'Cursor'));
    const file = path.join(root, 'Cursor', 'auth.json');
    const write = (sub, n) => fs.writeFile(file, JSON.stringify({ accessToken: jwt({ sub, n, exp: 4102444800 }) }));
    await write('user-a', 1);
    let calls = 0;
    let time = Date.now();
    let next = () => write('user-a', 2);
    const service = createAgentCliUsageService({ now: () => time, readUsage: async () => { calls++; await next(); return data; } });
    const options = { platform: 'win32', env: { APPDATA: root }, homeDir: root };
    assert.equal((await service.get('cursor', options)).status, 'ready');
    await service.get('cursor', options);
    assert.equal(calls, 1, 'same subject token refresh is cached under the refreshed credentials');
    next = () => write('user-b', 3);
    await write('user-a', 4);
    time += 61_000;
    assert.equal((await service.get('cursor', options)).status, 'unavailable');
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});

test('Antigravity reads its quota from agy usage --json and reports a missing login', async () => {
  // Recorded from agy 1.6.1.
  const bucket = { id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: 0.755, reset_time: '2026-12-26T15:45:03Z' };
  const reply = groups => JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups } } });
  let calls = [];
  const read = stdout => readAntigravityAccountUsage({ binPath: process.execPath,
    run: async (_command, args) => { calls = args; return { code: 0, stdout, stderr: '' }; } });
  assert.deepEqual(await read(reply([{ name: 'Gemini Models', buckets: [bucket] }])), { plan: null, windows: [
    { id: 'gemini-weekly', label: 'Weekly', usedPercent: 24.5, windowMinutes: 10_080, resetsAt: '2026-12-26T15:45:03.000Z' }] });
  assert.deepEqual(calls.slice(-2), ['usage', '--json']);
  const two = await read(reply([{ name: 'Gemini Models', buckets: [bucket] }, { name: 'Claude', buckets: [{ ...bucket, id: 'c', window: '5h' }, { id: 'bad' }] }]));
  assert.deepEqual(two.windows.map(row => row.label), ['Gemini Models · Weekly', 'Claude · 5-hour']);
  await assert.rejects(read('Error: Please sign in to view account usage.'), error => error.status === 'signed-out');
  await assert.rejects(read('oops'), error => error.status === 'error');
  await assert.rejects(read(reply([])), error => error.status === 'unavailable');
});
