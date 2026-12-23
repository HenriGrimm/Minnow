import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, before, describe, test } from 'node:test';
import { handleModelsRequest } from '../../server/models/routes.js';
import { handleProviderRequest } from '../../server/providers/routes.js';
import { getProviderRuntime } from '../../server/providers/store.js';
import { resolveServerModelContextLimit } from '../../server/models/context-window.js';
import { registerCliDisposal, lockCliChat } from '../../server/generations/agent-cli/lifecycle.js';
import { allowanceContext, getAllowanceTracker } from '../../server/generations/allowance.js';
import { setTestHome, rmTestHome, httpRequest } from '../providers/test-helpers.js';
import { noteAgentCliAuthRejected, resetAgentCliDetectionCacheForTests } from '../../server/models/agent-cli-detect.js';

let homeDir;
let baseUrl;
let server;

before(async () => {
  homeDir = setTestHome(process.env, `minnow-agent-cli-api-${process.pid}`);
  server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    void handleModelsRequest(req, res, pathname).then((handled) => {
      if (handled) return;
      void handleProviderRequest(req, res, pathname).then((providerHandled) => {
        if (!providerHandled) {
          res.statusCode = 404;
          res.end('not found');
        }
      });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await rmTestHome(homeDir);
});

describe('agent CLI model routes', () => {
  test('login rejects invalid methods, actions and stale attempt ids without launching a process', async () => {
    const get = await httpRequest(baseUrl, 'GET', '/api/models/agent-clis/claude/login?id=stale');
    assert.equal(get.status, 400);
    const post = await httpRequest(baseUrl, 'POST', '/api/models/agent-clis/claude/login', { action: 'execute', command: 'whoami' });
    assert.equal(post.status, 400);
    const put = await httpRequest(baseUrl, 'PUT', '/api/models/agent-clis/claude/login');
    assert.equal(put.status, 405);
  });
  test('usage is read-only, query-compatible, and unsupported providers return no invented measurements', async () => {
    // An API-key login has no subscription meter; never reach the developer's real Cursor login.
    const previousKey = process.env.CURSOR_API_KEY;
    process.env.CURSOR_API_KEY = 'test-key';
    let response;
    try { response = await httpRequest(baseUrl, 'GET', '/api/models/agent-clis/cursor/usage?refresh=1'); }
    finally { if (previousKey === undefined) delete process.env.CURSOR_API_KEY; else process.env.CURSOR_API_KEY = previousKey; }
    assert.equal(response.status, 200);
    assert.equal(response.json.usage.status, 'unsupported');
    assert.deepEqual(response.json.usage.windows, []);
    const post = await httpRequest(baseUrl, 'POST', '/api/models/agent-clis/codex/usage');
    assert.equal(post.status, 405);
    const unknown = await httpRequest(baseUrl, 'GET', '/api/models/agent-clis/unknown/usage');
    assert.equal(unknown.status, 400);
  });
  test('lists four passive statuses without creating provider rows', async () => {
    const response = await httpRequest(baseUrl, 'GET', '/api/models/agent-clis');
    assert.equal(response.status, 200);
    assert.deepEqual(response.json.agentClis.map((row) => row.kind), ['claude', 'codex', 'cursor', 'antigravity']);
    assert.ok(response.json.agentClis.every((row) => row.enabled === false));
    const codex = response.json.agentClis.find(row => row.kind === 'codex');
    assert.equal(codex.nativeCodingTools, false);
    assert.equal(codex.nativeCodingCapability.available, process.platform === 'win32' && String(codex.version ?? '').replace('codex-cli ', '').trim() === '0.166.0');
    const providerRoot = path.join(homeDir, 'providers');
    await assert.rejects(() => fs.access(providerRoot), { code: 'ENOENT' });
  });

  test('generic CRUD cannot spoof the kind or reserved IDs', async () => {
    const byKind = await httpRequest(baseUrl, 'POST', '/api/providers', {
      id: 'custom-agent-cli',
      label: 'Spoof',
      baseUrl: 'http://127.0.0.1:1',
      apiKind: 'agent-cli-v1',
    });
    assert.equal(byKind.status, 400);
    assert.match(byKind.json.error, /agent CLI providers/i);

    const byId = await httpRequest(baseUrl, 'POST', '/api/providers', {
      id: 'claude-code-cli',
      label: 'Spoof',
      baseUrl: 'http://127.0.0.1:1',
      apiKind: 'openai-v1',
    });
    assert.equal(byId.status, 400);
    assert.match(byId.json.error, /agent CLI providers/i);
  });

  test('dedicated settings create an inert disabled provider and encrypt cliToken', async () => {
    const response = await httpRequest(baseUrl, 'PUT', '/api/models/agent-clis/claude/settings', {
      binPath: process.execPath,
      allowUtilityRoles: false,
      maxConcurrent: 1,
      maxBudgetUsd: 2.5,
      cliToken: 'encrypted-cli-token-fixed',
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.provider.apiKind, 'agent-cli-v1');
    assert.equal(response.json.provider.baseUrl, '');
    assert.equal(response.json.provider.enabled, false);
    assert.equal(response.json.provider.hasCliToken, true);
    assert.equal(JSON.stringify(response.json).includes('encrypted-cli-token-fixed'), false);

    const runtime = await getProviderRuntime('claude-code-cli');
    assert.equal(runtime.profile.agentCli.sessionMode, 'auto');
    assert.equal(runtime.profile.agentCli.maxConcurrent, 1);
    assert.equal(runtime.secrets.cliToken, 'encrypted-cli-token-fixed');
    const raw = await fs.readFile(path.join(homeDir, 'providers', 'claude-code-cli', 'secrets.json'), 'utf8');
    assert.equal(raw.includes('encrypted-cli-token-fixed'), false);
  });

  test('enable route toggles only the matching reserved provider', async () => {
    const response = await httpRequest(baseUrl, 'POST', '/api/models/agent-clis/claude/enable', {
      enabled: true,
    });
    assert.equal(response.status, 200);
    assert.equal(response.json.agentCli.enabled, true);
    assert.equal(response.json.provider.id, 'claude-code-cli');
  });

  test('prepare-update closes only idle processes of the matching CLI and reports the update command', async () => {
    const sessions = [
      { key: 'idle', providerId: 'codex-cli' },
      { key: 'running', providerId: 'codex-cli', active: true },
      { key: 'awaiting-tools', providerId: 'codex-cli', waiting: true },
      { key: 'other-cli', providerId: 'claude-code-cli' },
    ];
    const closed = [];
    registerCliDisposal('prepare-update-test', async (filter, options) => {
      assert.notEqual(options?.forget, true);
      for (const session of sessions.filter(filter)) closed.push(session.key);
    });
    try {
      const response = await httpRequest(baseUrl, 'POST', '/api/models/agent-clis/codex/prepare-update');
      assert.equal(response.status, 200);
      assert.equal(response.json.agentCli.updateCommand, 'codex update');
      assert.deepEqual(closed, ['idle']);
      const get = await httpRequest(baseUrl, 'GET', '/api/models/agent-clis/codex/prepare-update');
      assert.equal(get.status, 405);
    } finally {
      registerCliDisposal('prepare-update-test', async () => {});
    }
  });

  test('serves the static catalog and capability matrix without an HTTP upstream', async () => {
    const models = await httpRequest(
      baseUrl,
      'GET',
      '/api/providers/claude-code-cli/models',
    );
    assert.equal(models.status, 200);
    assert.deepEqual(models.json.data.map((row) => row.id), ['sonnet', 'opus', 'haiku']);
    assert.ok(models.json.data.every((row) => row.api === 'agent-cli-v1'));

    const capabilities = await httpRequest(
      baseUrl,
      'POST',
      '/api/providers/claude-code-cli/probe-capabilities',
      {},
    );
    assert.equal(capabilities.status, 200);
    assert.equal(capabilities.json.apiKind, 'agent-cli-v1');
    assert.equal(capabilities.json.models.sonnet.vision, true);
    assert.equal(capabilities.json.models.sonnet.tools, true);
    assert.equal(capabilities.json.models.haiku.reasoning, false);
  });

  test('model Refresh and CLI verification discover new account models through the provider route', async () => {
    const root = path.join(homeDir, 'catalog-fixture');
    await fs.mkdir(root, { recursive: true });
    await fs.copyFile(fileURLToPath(new URL('../fixtures/fake-claude-catalog.mjs', import.meta.url)), path.join(root, 'fixture.mjs'));
    const binPath = path.join(root, process.platform === 'win32' ? 'claude.cmd' : 'claude');
    await fs.writeFile(binPath, process.platform === 'win32' ? '@node "%~dp0\\fixture.mjs" %*\r\n'
      : `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' '${path.join(root, 'fixture.mjs').replaceAll("'", "'\\''")}' "$@"\n`);
    await fs.chmod(binPath, 0o700);
    const modelsFile = path.join(root, 'models.json');
    const trace = path.join(root, 'trace.jsonl');
    const haiku = { value: 'haiku', resolvedModel: 'claude-haiku-5-5', displayName: 'Haiku 5.5',
      supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] };
    await fs.writeFile(modelsFile, JSON.stringify([haiku]));
    const previous = { models: process.env.CLAUDE_CATALOG_MODELS, trace: process.env.CLAUDE_CATALOG_TRACE };
    process.env.CLAUDE_CATALOG_MODELS = modelsFile;
    process.env.CLAUDE_CATALOG_TRACE = trace;
    try {
      assert.equal((await httpRequest(baseUrl, 'PUT', '/api/models/agent-clis/claude/settings', { binPath })).status, 200);
      const first = await httpRequest(baseUrl, 'GET', '/api/providers/claude-code-cli/models');
      assert.equal(first.status, 200);
      assert.equal(first.json.data.find(row => row.id === 'haiku').display_name, 'Claude Haiku 5.5');
      await fs.writeFile(modelsFile, JSON.stringify([haiku, { value: 'new-release', displayName: 'New Release' }]));
      const cached = await httpRequest(baseUrl, 'GET', '/api/providers/claude-code-cli/models');
      assert.equal(cached.json.data.some(row => row.id === 'new-release'), false);
      const fresh = await httpRequest(baseUrl, 'GET', '/api/providers/claude-code-cli/models?refresh=1');
      assert.equal(fresh.json.data.some(row => row.id === 'new-release'), true);
      assert.equal((await httpRequest(baseUrl, 'POST', '/api/models/agent-clis/claude/verify')).status, 200);
      await httpRequest(baseUrl, 'GET', '/api/providers/claude-code-cli/models');
      assert.equal((await fs.readFile(trace, 'utf8')).trim().split('\n').length, 3);
    } finally {
      if (previous.models === undefined) delete process.env.CLAUDE_CATALOG_MODELS;
      else process.env.CLAUDE_CATALOG_MODELS = previous.models;
      if (previous.trace === undefined) delete process.env.CLAUDE_CATALOG_TRACE;
      else process.env.CLAUDE_CATALOG_TRACE = previous.trace;
      await httpRequest(baseUrl, 'PUT', '/api/models/agent-clis/claude/settings', { binPath: process.execPath });
    }
  });

  test('Check sign-in clears a refused login; a plain status read keeps it', async () => {
    const root = path.join(homeDir, 'recheck-fixture');
    const config = path.join(root, 'claude-config');
    await fs.mkdir(config, { recursive: true });
    await fs.writeFile(path.join(config, '.credentials.json'), '{}');
    await fs.copyFile(fileURLToPath(new URL('../fixtures/fake-claude-catalog.mjs', import.meta.url)), path.join(root, 'fixture.mjs'));
    const binPath = path.join(root, process.platform === 'win32' ? 'claude.cmd' : 'claude');
    await fs.writeFile(binPath, process.platform === 'win32' ? '@node "%~dp0\\fixture.mjs" %*\r\n'
      : `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' '${path.join(root, 'fixture.mjs').replaceAll("'", "'\\''")}' "$@"\n`);
    await fs.chmod(binPath, 0o700);
    const previous = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = config;
    resetAgentCliDetectionCacheForTests();
    try {
      // An earlier test stored a token; a token login is never recorded as refused.
      assert.equal((await httpRequest(baseUrl, 'PUT', '/api/models/agent-clis/claude/settings', { binPath, clearCliToken: true })).status, 200);
      await noteAgentCliAuthRejected('claude', { env: process.env });
      const kept = await httpRequest(baseUrl, 'POST', '/api/models/agent-clis/claude/verify');
      assert.equal(kept.json.agentCli.authStatus, 'signed-out');
      assert.equal(kept.json.agentCli.authReason, 'rejected');
      const rechecked = await httpRequest(baseUrl, 'POST', '/api/models/agent-clis/claude/verify', { recheck: true });
      assert.equal(rechecked.json.agentCli.authStatus, 'signed-in');
      assert.equal(rechecked.json.agentCli.authReason, undefined);
    } finally {
      if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous;
      resetAgentCliDetectionCacheForTests();
      await httpRequest(baseUrl, 'PUT', '/api/models/agent-clis/claude/settings', { binPath: process.execPath });
    }
  });
  test('generic updates and secret writes cannot mutate reserved providers', async () => {
    const update = await httpRequest(baseUrl, 'PUT', '/api/providers/claude-code-cli', {
      apiKind: 'openai-v1',
      baseUrl: 'http://127.0.0.1:9999',
    });
    assert.equal(update.status, 400);
    const secrets = await httpRequest(
      baseUrl,
      'PUT',
      '/api/providers/claude-code-cli/secrets',
      { apiKey: 'spoofed-key' },
    );
    assert.equal(secrets.status, 400);
    const runtime = await getProviderRuntime('claude-code-cli');
    assert.equal(runtime.profile.apiKind, 'agent-cli-v1');
    assert.equal(runtime.profile.baseUrl, '');
    assert.equal(runtime.secrets.apiKey, '');
  });

  test('settings reject permission bypasses, extra args, and concurrency above sixteen', async () => {
    for (const body of [
      { extraArgs: ['--dangerously-skip-permissions'] },
      { permissionMode: 'bypassPermissions' },
      { maxConcurrent: 17 },
    ]) {
      const response = await httpRequest(
        baseUrl,
        'PUT',
        '/api/models/agent-clis/codex/settings',
        body,
      );
      assert.equal(response.status, 400);
    }
  });

  test('Claude stream-json selection survives unrelated settings updates', async () => {
    const update = await httpRequest(baseUrl, 'PUT', '/api/models/agent-clis/claude/settings', { interactive: false });
    assert.equal(update.status, 200);
    assert.equal(update.json.agentCli.interactive, false);
    await httpRequest(baseUrl, 'PUT', '/api/models/agent-clis/claude/settings', { maxConcurrent: 1 });
    assert.equal((await getProviderRuntime('claude-code-cli')).profile.agentCli.interactive, false);
    const invalid = await httpRequest(baseUrl, 'PUT', '/api/models/agent-clis/claude/settings', { interactive: 'false' });
    assert.equal(invalid.status, 400);
    const reset = await httpRequest(baseUrl, 'PUT', '/api/models/agent-clis/claude/settings', { interactive: true });
    assert.equal(reset.status, 200);
  });

  test('settings validate and save before closing only idle sessions, without forgetting checkpoints', async () => {
    const unlock = lockCliChat('settling');
    const sessions = [
      { key: 'idle', providerId: 'claude-code-cli' },
      { key: 'settling', providerId: 'claude-code-cli' },
      { key: 'running', providerId: 'claude-code-cli', active: true },
      { key: 'awaiting-tools', providerId: 'claude-code-cli', waiting: true },
      { key: 'other-cli', providerId: 'codex-cli' },
    ];
    const closed = [];
    registerCliDisposal('settings-test', async (filter, options) => {
      assert.notEqual(options?.forget, true);
      assert.equal((await getProviderRuntime('claude-code-cli')).profile.agentCli.maxConcurrent, 2);
      for (const session of sessions.filter(filter)) closed.push(session.key);
    });
    try {
      const url = '/api/models/agent-clis/claude/settings';
      assert.equal((await httpRequest(baseUrl, 'PUT', url, { maxConcurrent: 0 })).status, 400);
      assert.deepEqual(closed, []);
      // A failed atomic profile replacement must not touch active/native state.
      const profile = path.join(homeDir, 'providers', 'claude-code-cli', 'profile.json');
      const rename = fs.rename;
      fs.rename = async (from, to) => {
        if (to === profile) throw Object.assign(new Error('Fixture profile save failure'), { code: 'EACCES' });
        return rename(from, to);
      };
      try { assert.equal((await httpRequest(baseUrl, 'PUT', url, { maxConcurrent: 2 })).status, 400); }
      finally { fs.rename = rename; }
      assert.deepEqual(closed, []);
      assert.equal((await httpRequest(baseUrl, 'PUT', url, { maxConcurrent: 2 })).status, 200);
      assert.deepEqual(closed, ['idle']);
    } finally { unlock(); registerCliDisposal('settings-test', async () => {}); }
  });

  test('native preference defaults off, validates Codex booleans and survives unrelated settings without disposing active sessions', async () => {
    let disposals = 0;
    registerCliDisposal('native-settings-test', async () => { disposals++; });
    try {
      for (const [kind, value] of [['codex', 'true'], ['claude', true], ['cursor', true]]) {
        const response = await httpRequest(baseUrl, 'PUT', `/api/models/agent-clis/${kind}/settings`, { nativeCodingTools: value });
        assert.equal(response.status, 400);
        assert.match(response.json.error, /nativeCodingTools|native coding tools/);
      }
      assert.equal(disposals, 0);
      await assert.rejects(fs.access(path.join(homeDir, 'providers', 'codex-cli')), { code: 'ENOENT' });
      const off = await httpRequest(baseUrl, 'PUT', '/api/models/agent-clis/codex/settings', { nativeCodingTools: false });
      assert.equal(off.status, 200);
      assert.equal(off.json.agentCli.nativeCodingTools, false);
      assert.equal(off.json.agentCli.nativeCodingCapability.effective, 'minnow');
      assert.match(off.json.agentCli.nativeCodingCapability.reason, /Codex|experiment/);
      const on = await httpRequest(baseUrl, 'PUT', '/api/models/agent-clis/codex/settings', { nativeCodingTools: true });
      assert.equal(on.status, 200);
      assert.equal(on.json.agentCli.nativeCodingTools, true);
      await httpRequest(baseUrl, 'PUT', '/api/models/agent-clis/codex/settings', { maxConcurrent: 2 });
      assert.equal((await getProviderRuntime('codex-cli')).profile.agentCli.nativeCodingTools, true);
      await httpRequest(baseUrl, 'PUT', '/api/models/agent-clis/codex/settings', { nativeCodingTools: false });
    } finally { registerCliDisposal('native-settings-test', async () => {}); }
  });

  test('context windows persist, propagate through catalog/probes, and reset to automatic', async () => {
    const model = { providerId: 'claude-code-cli', id: 'sonnet' };
    // Warm the real runner's minute-long cache before the settings mutation.
    assert.equal(await resolveServerModelContextLimit(model), 200_000);
    const update = await httpRequest(baseUrl, 'PUT', '/api/models/agent-clis/claude/settings', { contextWindowTokens: 1_000_000 });
    assert.equal(update.status, 200);
    assert.equal(update.json.agentCli.contextWindowTokens, 1_000_000);
    assert.equal((await getProviderRuntime('claude-code-cli')).profile.agentCli.contextWindowTokens, 1_000_000);
    assert.equal(await resolveServerModelContextLimit(model), 1_000_000);
    const catalog = await httpRequest(baseUrl, 'GET', '/api/providers/claude-code-cli/models');
    assert.equal(catalog.json.data.find(row => row.id === 'sonnet').loaded_context_length, 1_000_000);
    assert.equal(catalog.json.data.find(row => row.id === 'haiku').max_context_length, 200_000);
    const caps = await httpRequest(baseUrl, 'POST', '/api/providers/claude-code-cli/probe-capabilities', {});
    assert.equal(caps.json.models.sonnet.contextLength, 1_000_000);
    const invalid = await httpRequest(baseUrl, 'PUT', '/api/models/agent-clis/claude/settings', { contextWindowTokens: '1000000' });
    assert.equal(invalid.status, 400);
    const reset = await httpRequest(baseUrl, 'PUT', '/api/models/agent-clis/claude/settings', { contextWindowTokens: null });
    assert.equal(reset.status, 200);
    assert.equal(reset.json.agentCli.contextWindowTokens, undefined);
    assert.equal((await getProviderRuntime('claude-code-cli')).profile.agentCli.contextWindowTokens, undefined);
    assert.equal(await resolveServerModelContextLimit(model), 200_000);
  });

  test('Claude usage overlays newer live windows on a ready cache without another provider request', async t => {
    const keys = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
      'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'];
    for (const key of keys) {
      const previous = process.env[key];
      t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
      delete process.env[key];
    }
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fixture-live-account';
    await httpRequest(baseUrl, 'PUT', '/api/models/agent-clis/claude/settings', { clearCliToken: true });
    const reset = new Date(Date.now() + 3600_000).toISOString();
    const probe = t.mock.method(globalThis, 'fetch', async () => Response.json({
      five_hour: { utilization: 20, resets_at: reset }, seven_day: { utilization: 10 },
    }));
    const url = '/api/models/agent-clis/claude/usage';
    const first = (await httpRequest(baseUrl, 'GET', url)).json.usage;
    assert.equal(first.status, 'ready');
    const context = await allowanceContext('claude-code-cli', 'sonnet');
    const tracker = await getAllowanceTracker();
    const at = Date.parse(first.fetchedAt) + 100;
    t.mock.method(tracker, 'now', () => at);
    tracker.observeCliUsage(context, { windows: [{ ...first.windows[0], usedPercent: 42, resetsAt: null }] });
    const live = (await httpRequest(baseUrl, 'GET', url)).json.usage;
    assert.equal(live.status, 'ready');
    assert.deepEqual(live.windows, [{ ...first.windows[0], usedPercent: 42 }, first.windows[1]]);
    assert.equal(Date.parse(live.fetchedAt), at);
    assert.equal(probe.mock.callCount(), 1);
  });

  test('Claude usage 429 exposes native measurements and a confirmed reset only for the current login', async t => {
    const keyNames = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
      'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'];
    const original = keyNames.map(key => [key, process.env[key]]);
    t.after(() => {
      for (const [key, value] of original) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    });
    keyNames.forEach(key => delete process.env[key]);
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fixture-first-account';
    assert.equal((await httpRequest(baseUrl, 'PUT', '/api/models/agent-clis/claude/settings', { clearCliToken: true })).status, 200);
    const resetAt = Date.now() + 3600_000;
    const windows = [{ id: 'five_hour', label: '5-hour', usedPercent: 100, windowMinutes: 300, resetsAt: new Date(resetAt).toISOString() }];
    const context = await allowanceContext('claude-code-cli', 'sonnet');
    const tracker = await getAllowanceTracker();
    tracker.observeCliUsage(context, { windows });
    tracker.record(context, { kind: 'quota', scope: 'provider', resetAt });
    await tracker.flush();
    t.mock.method(globalThis, 'fetch', async () => new Response('private vendor body', { status: 429, headers: { 'Retry-After': '180' } }));
    const url = '/api/models/agent-clis/claude/usage';
    const first = (await httpRequest(baseUrl, 'GET', url)).json.usage;
    assert.equal(first.status, 'stale');
    assert.deepEqual(first.windows, windows);
    assert.deepEqual(first.quotaLimits, [{ label: null, resetsAt: windows[0].resetsAt }]);
    assert.notEqual(first.retryAt, first.quotaLimits[0].resetsAt);
    assert.doesNotMatch(JSON.stringify(first), /private vendor body|fixture-first-account/);
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fixture-other-account';
    const second = (await httpRequest(baseUrl, 'GET', url)).json.usage;
    assert.deepEqual(second.windows, []);
    assert.equal(second.quotaLimits, undefined);
  });

  test('background auth checks verify enabled subscriptions only and return no account details', async t => {
    const keys = ['CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN'];
    const original = keys.map(key => [key, process.env[key]]);
    t.after(() => {
      for (const [key, value] of original) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    });
    keys.forEach(key => delete process.env[key]);
    const script = path.join(homeDir, 'auth-fixture.mjs');
    const binPath = path.join(homeDir, process.platform === 'win32' ? 'auth-probe.cmd' : 'auth-probe');
    const statusFile = path.join(homeDir, 'auth-status');
    const traceFile = path.join(homeDir, 'auth-trace');
    await fs.writeFile(script, `import fs from 'node:fs';
if (process.argv.slice(2).join(' ') === 'auth status') {
  fs.appendFileSync(${JSON.stringify(traceFile)}, 'checked\\n');
  console.log(fs.readFileSync(${JSON.stringify(statusFile)}, 'utf8'));
} else console.log('fixture 1.0');
`);
    await fs.writeFile(binPath, process.platform === 'win32'
      ? '@node "%~dp0\\auth-fixture.mjs" %*\r\n'
      : `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' '${script.replaceAll("'", "'\\''")}' "$@"\n`);
    await fs.chmod(binPath, 0o700);
    assert.equal((await httpRequest(baseUrl, 'PUT', '/api/models/agent-clis/claude/settings', { binPath, clearCliToken: true })).status, 200);
    const url = '/api/models/agent-clis/auth-status';
    const enable = (enabled) => httpRequest(baseUrl, 'POST', '/api/models/agent-clis/claude/enable', { enabled });
    const check = async () => {
      const response = await httpRequest(baseUrl, 'GET', url);
      assert.equal(response.status, 200);
      return response.json.subscriptions.find(row => row.kind === 'claude');
    };

    assert.equal((await enable(true)).status, 200);
    await fs.writeFile(statusFile, '{"loggedIn":true,"authMethod":"claude.ai","email":"fixture@example.com"}');
    assert.deepEqual(await check(), { kind: 'claude', label: 'Claude Code', authStatus: 'signed-in' });
    await fs.writeFile(statusFile, '{"loggedIn":false}');
    assert.deepEqual(await check(), { kind: 'claude', label: 'Claude Code', authStatus: 'signed-out' });
    assert.equal((await enable(false)).status, 200);
    assert.equal(await check(), undefined);
    assert.equal(await fs.readFile(traceFile, 'utf8'), 'checked\nchecked\n');
  });
});
