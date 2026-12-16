/**
 * Settings pages save only what changed. Skills and tools take JSON merge
 * patches, meta blocks send the changed fields and undo a failed save, rules
 * saves are conditional on the copy they were built from, and nothing is
 * saved from defaults that stood in for a failed load.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, afterEach, before, describe, test } from 'node:test';
import type { Server } from 'node:http';
import { useScratchHome } from '../helpers/scratch-home.mjs';
import { createConfigTestServer, httpRequest } from './test-helpers.js';

let home: { dir: string; restore(): void };
let server: Server;
let baseUrl = '';
const store = new Map<string, string>();
const savedLocalStorage = (globalThis as { localStorage?: unknown }).localStorage;
before(async () => {
  home = useScratchHome('partial-settings-saves');
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, String(value)); },
    removeItem: (key: string) => { store.delete(key); },
  };
  server = createConfigTestServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(async () => {
  await new Promise((resolve) => server.close(resolve));
  (globalThis as { localStorage?: unknown }).localStorage = savedLocalStorage;
  home.restore();
});

const storageMode = await import('../../src/config/storage-mode.ts');
afterEach(() => storageMode.setStorageModeForTests(null));

type Call = { url: string; method: string; body: unknown; headers: Record<string, string> };
function routeFetch(t: { mock: { method: (...args: never[]) => unknown } }, handler: (call: Call) => Response): Call[] {
  const calls: Call[] = [];
  (t.mock.method as (o: object, k: string, f: unknown) => void)(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    const call: Call = {
      url: String(url),
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      headers: Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>)),
    };
    calls.push(call);
    return handler(call);
  });
  return calls;
}

describe('server', () => {
  test('skills and tools take merge patches that keep every other field', async () => {
    fs.writeFileSync(path.join(home.dir, 'skills.json'), JSON.stringify({ enabled: { keep: false, other: true }, caveman: { pinByDefault: true, defaultIntensity: 'full' } }));
    const skills = await httpRequest(baseUrl, 'PATCH', '/api/config/skills', { enabled: { changed: false } });
    assert.equal(skills.status, 200);
    const savedSkills = JSON.parse(fs.readFileSync(path.join(home.dir, 'skills.json'), 'utf8'));
    assert.deepEqual(savedSkills.enabled, { keep: false, other: true, changed: false });
    assert.equal(savedSkills.caveman.pinByDefault, true);

    assert.equal((await httpRequest(baseUrl, 'PUT', '/api/config/tools', { toolCache: { enabled: false }, lazyTools: true })).status, 200, 'whole-file PUT still accepted');
    assert.equal((await httpRequest(baseUrl, 'PATCH', '/api/config/tools', { lazyTools: false })).status, 200);
    const tools = (await httpRequest(baseUrl, 'GET', '/api/config/tools')).json;
    assert.equal(tools.lazyTools, false);
    assert.deepEqual(tools.toolCache, { enabled: false });
  });

  test('rules saves carrying a stale version are refused with 409', async () => {
    const first = await fetch(`${baseUrl}/api/config/rules`);
    const etag = first.headers.get('ETag');
    assert.ok(etag, 'GET /api/config/rules returns an ETag');
    const rules = await first.json();
    const put = (body: unknown, ifMatch?: string) => fetch(`${baseUrl}/api/config/rules`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json', ...(ifMatch ? { 'If-Match': ifMatch } : {}) }, body: JSON.stringify(body),
    });
    const saved = await put({ ...rules, rules: [{ id: 'r1', text: 'Be brief', enabled: true }] }, etag!);
    assert.equal(saved.status, 200);
    const stale = await put({ ...rules, rules: [] }, etag!);
    assert.equal(stale.status, 409);
    const onDisk = JSON.parse(fs.readFileSync(path.join(home.dir, 'rules.json'), 'utf8'));
    assert.equal(onDisk.rules.length, 1, 'the stale save changed nothing');
    assert.equal((await put({ ...rules, rules: [] })).status, 200, 'a PUT without If-Match is still accepted');
  });
});

describe('client', () => {
  test('rules are never saved from a copy that failed to load', async (t) => {
    storageMode.setStorageModeForTests('server');
    const rulesModule = await import('../../src/config/user-rules.ts');
    rulesModule.resetUserRulesCache();
    const calls = routeFetch(t, (call) => (call.method === 'GET'
      ? new Response('boom', { status: 500 })
      : Response.json({ ok: true, data: call.body })));
    const shown = await rulesModule.loadUserRules();
    await assert.rejects(rulesModule.saveUserRules(shown), /not saved/);
    assert.deepEqual(calls.filter((call) => call.method === 'PUT'), []);
  });

  test('skills and tools send only the changed field, even after a failed load', async (t) => {
    storageMode.setStorageModeForTests('server');
    const calls = routeFetch(t, (call) => {
      if (call.method === 'GET') return new Response('boom', { status: 500 });
      return Response.json({ ok: true, data: call.url.includes('skills') ? { enabled: { x: false } } : { lazyTools: false } });
    });
    const skills = await import('../../src/skills/config.ts');
    await skills.loadSkillConfigFromStorage();
    await skills.patchSkillConfig({ enabled: { x: false } });
    const tools = await import('../../src/tools/config.ts');
    tools.invalidateToolConfigCache();
    await tools.loadToolConfigFromStorage();
    await tools.patchToolConfig({ lazyTools: false });
    const writes = calls.filter((call) => call.method !== 'GET');
    assert.deepEqual(writes.map(({ url, method, body }) => ({ url, method, body })), [
      { url: '/api/config/skills', method: 'PATCH', body: { enabled: { x: false } } },
      { url: '/api/config/tools', method: 'PATCH', body: { lazyTools: false } },
    ]);
  });

  test('a meta block sends only the changed fields and undoes a failed save', async (t) => {
    storageMode.setStorageModeForTests('server');
    const titles = await import('../../src/config/titles-meta.ts');
    titles.resetTitlesConfigCache();
    const calls = routeFetch(t, (call) => {
      if (call.url === '/api/config/meta' && call.method === 'GET') return Response.json({ titles: { enabled: true, modelId: 'kept', providerId: 'p', maxTokens: 64, temperature: 0.2 } });
      return new Response('{"error":"disk full"}', { status: 500 });
    });
    await titles.loadTitlesConfig();
    await titles.saveTitlesConfig({ enabled: false });
    const put = calls.find((call) => call.method === 'PUT');
    assert.deepEqual(put?.body, { titles: { enabled: false } });
    assert.equal(titles.getTitlesConfigSync().enabled, true, 'the failed save was undone');
    assert.equal(titles.getTitlesConfigSync().modelId, 'kept');
  });

  test('a meta block that failed to load is not cached, and its next save sends one field', async (t) => {
    storageMode.setStorageModeForTests('server');
    const chat = await import('../../src/config/chat-meta.ts');
    chat.resetChatMetaCache();
    const calls = routeFetch(t, (call) => (call.method === 'GET'
      ? new Response('boom', { status: 500 })
      : Response.json({ ok: true })));
    await chat.loadChatMeta();
    await chat.loadChatMeta();
    assert.equal(calls.filter((call) => call.method === 'GET').length, 2, 'the failed read was retried, not cached');
    await chat.saveChatMeta({ generationIdleTimeoutMs: 600_000 });
    const put = calls.find((call) => call.method === 'PUT');
    assert.deepEqual(Object.keys((put?.body as { chat: object }).chat), ['generationIdleTimeoutMs']);
  });
});

describe('client: prompts, voice, terminal and file panel', () => {
  test('prompt settings send only the changed field and undo a failed save', async (t) => {
    storageMode.setStorageModeForTests('server');
    const prompt = await import('../../src/config/prompt-meta.ts');
    prompt.resetPromptMetaCache();
    let failPut = false;
    const calls = routeFetch(t, (call) => {
      if (call.method === 'GET') {
        return Response.json({ activeInfoPresetId: 'kept', localModelGuidance: 'off', planning: { granularity: 'small' } });
      }
      return failPut ? new Response('{"error":"disk full"}', { status: 500 }) : Response.json({ ok: true });
    });
    await prompt.savePromptMetaSettings({ planGranularity: 'large' });
    failPut = true;
    await assert.rejects(prompt.savePromptMetaSettings({ localModelGuidance: 'on' }), /disk full/);
    assert.deepEqual(calls.filter((call) => call.method === 'PUT').map((call) => call.body), [
      { planning: { granularity: 'large' } },
      { localModelGuidance: 'on' },
    ]);
    const shown = prompt.getPromptMetaSettingsSync();
    assert.equal(shown.localModelGuidance, 'off', 'the failed save was undone');
    assert.equal(shown.planGranularity, 'large');
    assert.equal(shown.activeInfoPresetId, 'kept');
  });

  test('voice settings send only the changed fields and report a failed save', async (t) => {
    storageMode.setStorageModeForTests('server');
    const voice = await import('../../src/voice/config.ts');
    voice.resetVoiceSettingsCache();
    let failPut = false;
    const calls = routeFetch(t, (call) => {
      if (call.method === 'GET') return Response.json({ voice: { version: 2, readAloud: { speed: 1.2 } } });
      return failPut ? new Response('{"error":"disk full"}', { status: 500 }) : Response.json({ ok: true });
    });
    const saved = await voice.saveVoiceSettings({ readAloud: { speed: 1.2 } });
    assert.equal(saved?.readAloud.speed, 1.2);
    assert.equal(saved?.dictation.enabled, true, 'fields the server did not send keep their defaults');
    failPut = true;
    assert.equal(await voice.saveVoiceSettings({ dictation: { enabled: false } }), null);
    assert.deepEqual(calls.filter((call) => call.method === 'PUT').map((call) => call.body), [
      { voice: { version: 2, readAloud: { speed: 1.2 } } },
      { voice: { version: 2, dictation: { enabled: false } } },
    ]);
    assert.equal(voice.getVoiceSettingsSync().dictation.enabled, true, 'a failed save changes nothing on the page');
  });

  test('terminal saves send only changed settings and never write back a failed read', async (t) => {
    storageMode.setStorageModeForTests('server');
    const terminal = await import('../../src/config/terminal-meta.ts');
    terminal.resetTerminalMetaCache();
    const folder = path.join(home.dir, 'terminal-project');
    let readable = false;
    const calls = routeFetch(t, (call) => {
      if (call.method !== 'GET') return Response.json({ ok: true });
      if (!readable) return new Response('boom', { status: 500 });
      return Response.json({
        terminal: { autoOpenOnAgentRun: true, workspaceShellProfiles: { [path.join(home.dir, 'other')]: 'bash' } },
        workspace: { terminalByPath: { [folder]: { open: true, heightPx: 300, tabs: [{ id: 't1', shellProfileId: 'pwsh', order: 0 }], activeTabId: 't1' } } },
      });
    });
    const puts = () => calls.filter((call) => call.method === 'PUT').map((call) => call.body as Record<string, any>);

    await terminal.reloadTerminalForWorkspace(folder);
    terminal.saveTerminalMetaKeepalive({ tabs: [] });
    await terminal.persistTerminalForWorkspace(folder);
    assert.deepEqual(puts(), [], 'the defaults shown after a failed read are not saved');
    await terminal.saveTerminalMeta({ autoFollowAgentTab: true });
    assert.deepEqual(puts(), [{ terminal: { autoFollowAgentTab: true } }]);

    readable = true;
    await terminal.reloadTerminalForWorkspace(folder);
    await terminal.saveTerminalMeta({ heightPx: 320 });
    const resize = puts()[1];
    assert.equal(resize.terminal, undefined, 'a resize sends no global settings, so no stale shell map');
    const row = Object.values(resize.workspace.terminalByPath as Record<string, any>)[0];
    assert.equal(row.heightPx, 320);
    assert.deepEqual(row.tabs.map((tab: { id: string }) => tab.id), ['t1']);
  });

  test('the file panel never saves the defaults shown after a failed read', async (t) => {
    storageMode.setStorageModeForTests('server');
    const panel = await import('../../src/state/file-panel.ts');
    panel.resetFilePanelStateForTests();
    const folder = path.join(home.dir, 'panel-project');
    let readable = false;
    const calls = routeFetch(t, (call) => {
      if (call.method !== 'GET') return Response.json({ ok: true });
      return readable ? Response.json({ workspace: { filePanelByPath: {} } }) : new Response('boom', { status: 500 });
    });
    await panel.reloadFilePanelForWorkspace(folder);
    await panel.persistFilePanelForWorkspace(folder);
    await panel.saveFilePanelPrefs();
    assert.equal(calls.filter((call) => call.method === 'PUT').length, 0);
    readable = true;
    await panel.reloadFilePanelForWorkspace(folder);
    await panel.persistFilePanelForWorkspace(folder);
    assert.equal(calls.filter((call) => call.method === 'PUT').length, 1);
  });
});
