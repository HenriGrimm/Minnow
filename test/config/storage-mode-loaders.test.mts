/**
 * Settings loaders follow the detected storage mode. `detectConfigServer`
 * returns nothing (both modes are truthy strings, so `if (await detect())`
 * sent localStorage-mode reads to a server that was not there); callers read
 * `isServerStorageMode()`. A value read from localStorage before the server
 * answered is reloaded from ~/.minnow when it does.
 */
import assert from 'node:assert/strict';
import { after, afterEach, before, describe, test } from 'node:test';
import { useScratchHome } from '../helpers/scratch-home.mjs';

let home: { restore(): void };
const store = new Map<string, string>();
const savedLocalStorage = (globalThis as { localStorage?: unknown }).localStorage;
before(() => {
  home = useScratchHome('storage-mode-loaders');
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (key: string) => store.get(key) ?? null,
    setItem: (key: string, value: string) => { store.set(key, String(value)); },
    removeItem: (key: string) => { store.delete(key); },
    clear: () => store.clear(),
    key: (index: number) => [...store.keys()][index] ?? null,
    get length() { return store.size; },
  };
});
after(() => {
  (globalThis as { localStorage?: unknown }).localStorage = savedLocalStorage;
  home.restore();
});

const storageMode = await import('../../src/config/storage-mode.ts');
afterEach(() => storageMode.setStorageModeForTests(null));

const LOADERS = [
  ['chat-meta', 'loadChatMeta', 'resetChatMetaCache'],
  ['autopilot-meta', 'loadAutopilotMeta', 'resetAutopilotMetaCache'],
  ['titles-meta', 'loadTitlesConfig', 'resetTitlesConfigCache'],
  ['sampler-meta', 'loadSamplerMeta', 'resetSamplerMetaCache'],
  ['thinking-meta', 'loadThinkingMeta', 'resetThinkingMetaCache'],
  ['tool-calls-meta', 'loadToolCallsMeta', 'resetToolCallsMetaCache'],
  ['prompt-meta', 'loadPromptMetaSettings', 'resetPromptMetaCache'],
  ['prompt-expander-meta', 'loadPromptExpanderConfig', 'resetPromptExpanderConfigCache'],
  ['goal-eval-meta', 'loadGoalEvalConfig', 'resetGoalEvalConfigCache'],
  ['git-commit-message-meta', 'loadGitCommitMessageConfig', 'resetGitCommitMessageConfigCache'],
  ['editor-settings', 'loadEditorSettings', 'resetEditorSettingsCache'],
  ['editor-ai-completion', 'loadEditorAiCompletionConfig', 'resetEditorAiCompletionConfigCache'],
  ['editor-intent-mode', 'loadEditorIntentModeConfig', 'resetEditorIntentModeConfigCache'],
  ['library-inference-meta', 'loadLibraryInferencePrefs', 'resetLibraryInferencePrefsCache'],
  ['library-launch-meta', 'loadLibraryLaunchPrefs', 'resetLibraryLaunchPrefsCache'],
  ['voice-meta', 'loadVoiceMeta', 'resetVoiceMetaCache'],
  ['experts-config', 'loadExpertsConfig', 'resetExpertsConfigCache'],
] as const;

describe('settings loaders in localStorage mode', () => {
  test('read localStorage and never call the config API', async (t) => {
    storageMode.setStorageModeForTests('localStorage');
    const calls: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: unknown) => {
      calls.push(String(url));
      throw new TypeError('fetch failed');
    });
    const failures: string[] = [];
    for (const [file, load, reset] of LOADERS) {
      const mod = await import(`../../src/config/${file}.ts`) as Record<string, () => unknown>;
      mod[reset]!();
      try { await mod[load]!(); } catch (error) { failures.push(`${file}: ${(error as Error).message}`); }
    }
    assert.deepEqual(calls, [], 'no request may leave a localStorage-mode loader');
    assert.deepEqual(failures, []);
  });
});

describe('detectConfigServer', () => {
  test('returns nothing, shares one probe, and never downgrades a detected server', async (t) => {
    let pings = 0;
    t.mock.method(globalThis, 'fetch', async (url: unknown) => {
      if (String(url) === '/api/config/ping') { pings++; return Response.json({ ok: true }); }
      return Response.json({});
    });
    const results = await Promise.all([storageMode.detectConfigServer(), storageMode.detectConfigServer()]);
    assert.deepEqual(results, [undefined, undefined]);
    assert.equal(pings, 1);
    assert.equal(storageMode.isServerStorageMode(), true);
  });

  test('a value read from localStorage is reloaded from ~/.minnow once the server answers', async (t) => {
    const chat = await import('../../src/config/chat-meta.ts');
    chat.resetChatMetaCache();
    store.set('minnow.chatMeta', JSON.stringify({ generationIdleTimeoutMs: 5 * 60_000, generationMaxDurationMs: 30 * 60_000 }));
    let serverUp = false;
    t.mock.method(globalThis, 'fetch', async (url: unknown) => {
      const href = String(url);
      if (href === '/api/config/ping') {
        if (!serverUp) throw new TypeError('fetch failed');
        return Response.json({ ok: true });
      }
      if (href === '/api/config/meta') {
        if (!serverUp) throw new TypeError('fetch failed');
        return Response.json({ chat: { generationIdleTimeoutMs: 7 * 60_000, generationMaxDurationMs: 90 * 60_000 } });
      }
      throw new TypeError('fetch failed');
    });
    await storageMode.detectConfigServer();
    assert.equal(storageMode.isServerStorageMode(), false);
    assert.equal((await chat.loadChatMeta()).generationIdleTimeoutMs, 5 * 60_000);

    serverUp = true;
    await storageMode.detectConfigServer();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(chat.getChatMetaSync().generationIdleTimeoutMs, 7 * 60_000);
  });
});
