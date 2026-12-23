/**
 * Composer reasoning effort dropdown and thinking toggle visibility.
 */

import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Window } from 'happy-dom';

const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const indexHtml = readFileSync(join(root, 'index.html'), 'utf8');

const { setSessionStateForTests, createEmptyChatObject, flushScheduledSessionSaveForTests } =
  await import('../../src/state/sessions.ts');
const { modelCache } = await import('../../src/app-state.ts');
const { encodeModelSelectKey } = await import('../../src/lib/model-select-key.ts');
const { enrichModelsFromModelsDev, resetModelsDevContextCacheForTests } =
  await import('../../server/providers/models-dev-context.js');
const { reasoningEffortToCompletionBody } = await import('../../src/agents/thinking-to-body.ts');
const { resolveSendCapabilities } = await import('../../src/providers/model-capabilities.ts');
const { catalogCapabilitiesFromRow } = await import('../../src/providers/model-capabilities.ts');
const { cursorReasoningForModels, resolveCursorVariantId } =
  await import('../../src/models/cursor-variants.mjs');
const { codexCatalogRows, claudeCatalogRows } = await import('../../server/models/agent-cli-catalog.js');
const { initThinkingControl } = await import('../../src/ui/composer-thinking.ts');
const { initComposerModelTriggers, teardownComposerModelTriggers } = await import('../../src/ui/composer-model-trigger.ts');
const {
  initComposerReasoningEffort,
  syncComposerReasoningEffortFromActiveChat,
  getComposerReasoningState,
  setComposerReasoningChoice,
} = await import('../../src/ui/composer-reasoning-effort.ts');

function setupDom(): Window {
  const win = new Window();
  // Electron supports the Popover API; happy-dom currently omits these methods.
  win.HTMLElement.prototype.showPopover = function () { this.dataset.popoverOpen = 'true'; };
  win.HTMLElement.prototype.hidePopover = function () { delete this.dataset.popoverOpen; };
  globalThis.document = win.document as unknown as Document;
  globalThis.window = win as unknown as Window & typeof globalThis.window;
  globalThis.HTMLElement = win.HTMLElement;
  globalThis.HTMLButtonElement = win.HTMLButtonElement;
  globalThis.HTMLInputElement = win.HTMLInputElement;
  globalThis.HTMLSelectElement = win.HTMLSelectElement;
  globalThis.MouseEvent = win.MouseEvent as typeof MouseEvent;
  globalThis.CustomEvent = win.CustomEvent as typeof CustomEvent;
  globalThis.Node = win.Node;
  globalThis.Event = win.Event as typeof Event;

  document.body.innerHTML = `
    <div id="composerThinkingWrap" class="composer-control thinking-control-wrap hidden">
      <div id="composerThinkingControl" class="thinking-toggle-host"></div>
      <div id="composerReasoningEffortWrap" class="composer-reasoning-effort-wrap hidden">
        <select id="composerReasoningEffortSelect" class="composer-reasoning-effort-select" disabled></select>
        <div id="composerReasoningEffortSegments" class="composer-reasoning-effort-segments" role="radiogroup" aria-label="Reasoning effort"></div>
      </div>
    </div>
  `;
  return win;
}

async function teardownDom(): Promise<void> {
  teardownComposerModelTriggers();
  // Picker updates import the model actions asynchronously; drain them before
  // removing the session they read.
  await import('../../src/api/models.ts');
  await new Promise(resolve => setImmediate(resolve));
  flushScheduledSessionSaveForTests();
  modelCache.clear();
  setSessionStateForTests(null);
}

function seedChat(overrides: Record<string, unknown> = {}) {
  const chat = createEmptyChatObject('gpt-5-preview');
  chat.id = 'chat-reasoning-1';
  chat.providerId = 'openai';
  chat.modelId = 'gpt-5-preview';
  Object.assign(chat, overrides);
  setSessionStateForTests({
    version: 2,
    activeId: chat.id,
    sidebarCollapsed: false,
    chats: [chat],
  });
  return chat;
}

test('OpenCode catalog efforts reach the composer and request without losing Muse or DeepSeek levels', async () => {
  const originalFetch = globalThis.fetch;
  const entries = [
    { id: 'deepseek-v4.1-flash', values: ['low', 'high', 'max'] },
    { id: 'muse-spark-1.3-contributor', values: ['minimal', 'low', 'medium', 'high', 'xhigh'] },
  ];
  globalThis.fetch = async () => ({ ok: true, async json() { return {
    'opencode-go': { api: 'https://opencode.ai/zen/go/v1', models: Object.fromEntries(
      entries.map(({ id, values }) => [id, { reasoning: true, reasoning_options: [{ type: 'effort', values }] }]),
    ) },
  }; } }) as Response;
  resetModelsDevContextCacheForTests();
  try {
    const catalog = await enrichModelsFromModelsDev('https://opencode.ai/zen/go', {
      data: entries.map(({ id }) => ({ id, max_context_length: 262144 })),
    });
    for (const [index, { id, values }] of entries.entries()) {
      setupDom();
      const chat = seedChat({ providerId: 'opencode-go', modelId: id, reasoningEffort: 'off' });
      modelCache.set(encodeModelSelectKey('opencode-go', id), catalog.data[index]);
      initThinkingControl();
      initComposerReasoningEffort();
      syncComposerReasoningEffortFromActiveChat();
      const select = document.getElementById('composerReasoningEffortSelect') as HTMLSelectElement;
      assert.deepEqual([...select.options].map((option) => option.value), values);
      assert.ok(!document.getElementById('composerReasoningEffortWrap')?.classList.contains('hidden'));
      for (const value of values) {
        select.value = value;
        select.dispatchEvent(new Event('change'));
        assert.equal(chat.reasoningEffort, value);
        const patch = reasoningEffortToCompletionBody(chat.reasoningEffort!, 'openai-v1',
          resolveSendCapabilities('opencode-go', id, 'openai-v1'), undefined, id);
        assert.equal(patch.body.reasoning_effort, value);
      }
      await teardownDom();
    }
  } finally {
    globalThis.fetch = originalFetch;
    resetModelsDevContextCacheForTests();
    await teardownDom();
  }
});

test('CLI catalogs show native reasoning labels and submit extra high separately from max', async () => {
  const levels = ['low', 'medium', 'high', 'xhigh', 'max'];
  const catalogs = [
    { providerId: 'codex-cli', row: codexCatalogRows([{ slug: 'cli-efforts', visibility: 'list',
      supported_reasoning_levels: levels, default_reasoning_level: 'xhigh' }])[0] },
    { providerId: 'claude-code-cli', row: claudeCatalogRows([{ value: 'cli-efforts', supportsEffort: true,
      supportedEffortLevels: levels, defaultEffort: 'xhigh' }])[0] },
  ];
  try {
    for (const { providerId, row } of catalogs) {
      setupDom();
      const chat = seedChat({ providerId, modelId: row.id });
      modelCache.set(encodeModelSelectKey(providerId, row.id), row);
      initThinkingControl();
      initComposerReasoningEffort();
      const state = getComposerReasoningState();
      assert.deepEqual(state.choices.map(({ value, label }) => [value, label]), [
        ['inherit', 'Default'], ['low', 'Low'], ['medium', 'Medium'], ['high', 'High'], ['xhigh', 'Extra high'], ['max', 'Max'],
      ]);
      assert.equal(state.label, 'Extra high');
      for (const level of levels) {
        setComposerReasoningChoice(level);
        assert.equal(chat.reasoningEffort, level);
        const patch = reasoningEffortToCompletionBody(chat.reasoningEffort!, 'agent-cli-v1',
          resolveSendCapabilities(providerId, row.id, 'agent-cli-v1'), undefined, row.id);
        assert.equal(patch.body.reasoning_effort, level);
      }
      await teardownDom();
    }
  } finally { await teardownDom(); }
});

test('Lead has no effort picker and image links resolve only to its watched checkout', async () => {
  setupDom();
  try {
    const lead = seedChat({ lead: { version: 1, projectId: 'project' } });
    assert.deepEqual(getComposerReasoningState().choices, []);
    const child = createEmptyChatObject('model');
    Object.assign(child, { id: 'child', startedByLead: lead.id, worktreeRoot: '/isolated' });
    setSessionStateForTests({ version: 2, activeId: lead.id, sidebarCollapsed: false, chats: [lead, child] });
    const { leadImageTarget } = await import('../../src/markdown/lead-images.ts');
    const prefix = 'lead-images/' + lead.id + '/child/';
    assert.deepEqual(leadImageTarget(prefix + 'a%20b.png'), { path: 'a b.png', workspaceRoot: '/isolated' });
    assert.equal(leadImageTarget(prefix + '%2e%2e/file.png'), undefined);
    assert.equal(leadImageTarget(prefix + 'file.html'), undefined);
    child.startedByLead = 'other';
    assert.equal(leadImageTarget(prefix + 'a.png'), undefined);
  } finally { await teardownDom(); }
});

describe('composer reasoning effort HTML', () => {
  test('index.html defines composer reasoning effort wrap and select', () => {
    assert.match(indexHtml, /id="composerReasoningEffortWrap"/);
    assert.match(indexHtml, /id="composerReasoningEffortSelect"/);
    assert.match(indexHtml, /id="composerReasoningEffortSegments"/);
    assert.match(indexHtml, /composer-reasoning-effort-wrap/);
  });
});

describe('syncComposerReasoningEffortFromActiveChat', () => {
  afterEach(async () => {
    await teardownDom();
  });

  test('Cursor uses the composer reasoning control and a per-chat Fast toggle', () => {
    setupDom();
    const ids = ['claude-opus-5-5-low', 'claude-opus-5-5-medium',
      'claude-opus-5-5-medium-fast', 'claude-opus-5-5-high', 'claude-opus-5-5-high-fast'];
    const rows = cursorReasoningForModels(ids.map(id => ({ id, api: 'agent-cli-v1' as const, state: 'loaded' })));
    for (const row of rows) {
      modelCache.set(encodeModelSelectKey('cursor-agent-cli', row.id), {
        ...row, capabilities: catalogCapabilitiesFromRow(row, 'agent-cli-v1'),
      });
    }
    const chat = seedChat({ providerId: 'cursor-agent-cli', modelId: 'claude-opus-5-5-medium' });
    const models = document.createElement('select');
    models.id = 'modelSelect';
    for (const id of ids) {
      const option = document.createElement('option');
      option.value = encodeModelSelectKey('cursor-agent-cli', id);
      option.textContent = `${id} — Cursor Agent`;
      models.append(option);
    }
    const anchor = document.createElement('div');
    anchor.id = 'desktopComposerModelAnchor';
    document.body.append(models, anchor);
    initComposerModelTriggers();
    initThinkingControl();
    initComposerReasoningEffort();
    const select = document.getElementById('composerReasoningEffortSelect') as HTMLSelectElement;
    assert.deepEqual([...select.options].map(option => option.value), ['low', 'medium', 'high']);
    const fast = document.querySelector<HTMLButtonElement>('.composer-cursor-fast-btn')!;
    assert.equal(fast.classList.contains('hidden'), false);
    fast.click();
    assert.equal(chat.cursorFast, true);
    assert.equal(chat.modelId, 'claude-opus-5-5-medium-fast');
    assert.equal(fast.getAttribute('role'), 'switch');
    assert.equal(fast.getAttribute('aria-checked'), 'true');
    select.value = 'high';
    select.dispatchEvent(new Event('change'));
    assert.equal(chat.reasoningEffort, 'high');
    assert.equal(chat.modelId, 'claude-opus-5-5-high-fast');
    assert.equal(anchor.querySelector('.composer-model-trigger__label')?.textContent,
      'claude-opus-5-5-high-fast — Cursor Agent · High');
    assert.equal(resolveCursorVariantId(chat.modelId, ids, {
      effort: chat.reasoningEffort, fast: chat.cursorFast,
    }), 'claude-opus-5-5-high-fast');
    fast.click();
    assert.equal(chat.modelId, 'claude-opus-5-5-high');
    assert.equal(fast.getAttribute('aria-checked'), 'false');
    fast.click();
    select.value = 'low';
    select.dispatchEvent(new Event('change'));
    assert.equal(chat.modelId, 'claude-opus-5-5-low');
    assert.equal(fast.disabled, true);
    assert.equal(fast.classList.contains('hidden'), false);
    assert.equal(fast.getAttribute('aria-checked'), 'false');
    select.value = 'high';
    select.dispatchEvent(new Event('change'));
    assert.equal(chat.modelId, 'claude-opus-5-5-high-fast');
    assert.equal(fast.disabled, false);

    // A saved chat from before the fix can have a stale Medium binding.
    chat.modelId = 'claude-opus-5-5-medium';
    syncComposerReasoningEffortFromActiveChat();
    assert.equal(chat.modelId, 'claude-opus-5-5-high-fast');
  });

  test('Cursor Fast remains available when a family has no reasoning levels', () => {
    setupDom();
    const ids = ['composer-2.5', 'composer-2.5-fast'];
    for (const id of ids) {
      modelCache.set(encodeModelSelectKey('cursor-agent-cli', id), {
        id, api: 'agent-cli-v1', state: 'loaded', reasoning: { allowed_options: [], default: 'off' },
      });
    }
    const chat = seedChat({ providerId: 'cursor-agent-cli', modelId: ids[0] });
    initThinkingControl();
    initComposerReasoningEffort();
    assert.equal(document.getElementById('composerThinkingWrap')?.classList.contains('hidden'), true);
    const fast = document.querySelector<HTMLButtonElement>('.composer-cursor-fast-btn')!;
    assert.equal(fast.classList.contains('hidden'), false);
    fast.click();
    assert.equal(chat.cursorFast, true);
    assert.equal(chat.modelId, ids[1]);
    assert.equal(resolveCursorVariantId(chat.modelId, ids, { fast: chat.cursorFast }), ids[1]);
  });

  test('shows brain only for off/on models (no Off/On select)', () => {
    setupDom();
    seedChat({ providerId: 'openai', modelId: 'kimi-k2' });

    modelCache.set(encodeModelSelectKey('openai', 'kimi-k2'), {
      id: 'kimi-k2',
      capabilities: {
        vision: false,
        tools: null,
        streaming: null,
        grammar: null,
        reasoning: true,
        reasoningAllowedOptions: ['off', 'on'],
        contextLength: null,
        loadState: null,
      },
    });

    initThinkingControl();
    initComposerReasoningEffort();
    syncComposerReasoningEffortFromActiveChat();

    const thinkingWrap = document.getElementById('composerThinkingWrap');
    const dropdownWrap = document.getElementById('composerReasoningEffortWrap');
    const thinkingControl = document.getElementById('composerThinkingControl');
    const select = document.getElementById('composerReasoningEffortSelect') as HTMLSelectElement;

    assert.ok(!thinkingWrap?.classList.contains('hidden'));
    assert.ok(dropdownWrap?.classList.contains('hidden'));
    assert.equal(select.options.length, 0);
    assert.ok(!thinkingControl?.classList.contains('hidden'));
    assert.deepEqual(getComposerReasoningState().choices.map(choice => choice.value), ['inherit', 'off', 'on']);
    setComposerReasoningChoice('off');
    assert.equal(getComposerReasoningState().label, 'Reasoning off');
    setComposerReasoningChoice('on');
    assert.equal(getComposerReasoningState().label, 'Reasoning on');
  });

  test('shows brain and level dropdown when low/medium/high exist and reasoning is on', () => {
    const win = setupDom();
    const chat = seedChat();

    modelCache.set(encodeModelSelectKey('openai', 'gpt-5-preview'), {
      id: 'gpt-5-preview',
      reasoning: { allowed_options: ['off', 'low', 'medium', 'high'], default: 'medium' },
      capabilities: {
        vision: false,
        tools: null,
        streaming: null,
        grammar: null,
        reasoning: true,
        reasoningAllowedOptions: ['off', 'low', 'medium', 'high'],
        reasoningDefault: 'medium',
        contextLength: null,
        loadState: null,
      },
    });

    initThinkingControl();
    initComposerReasoningEffort();
    syncComposerReasoningEffortFromActiveChat();

    const dropdownWrap = document.getElementById('composerReasoningEffortWrap');
    const select = document.getElementById('composerReasoningEffortSelect') as HTMLSelectElement;
    const thinkingControl = document.getElementById('composerThinkingControl');
    const brainBtn = thinkingControl?.querySelector('.thinking-toggle-btn') as HTMLButtonElement;

    assert.ok(!dropdownWrap?.classList.contains('hidden'));
    assert.equal(select.options.length, 3);
    assert.equal(select.value, 'medium');
    const segments = document.querySelectorAll('.composer-reasoning-effort-segment');
    assert.equal(segments.length, 3);
    assert.equal(segments[1]?.getAttribute('aria-checked'), 'true');
    assert.ok(!thinkingControl?.classList.contains('hidden'));
    assert.equal(brainBtn?.getAttribute('aria-pressed'), 'true');

    select.value = 'high';
    select.dispatchEvent(new win.Event('change', { bubbles: true }));

    assert.equal(chat.reasoningEffort, 'high');
  });

  test('model menu changes chat reasoning and keeps its label synchronized', () => {
    setupDom();
    const chat = seedChat();
    modelCache.set(encodeModelSelectKey('openai', 'gpt-5-preview'), {
      id: 'gpt-5-preview',
      reasoning: { allowed_options: ['off', 'low', 'medium', 'high'], default: 'medium' },
      capabilities: {
        vision: false,
        tools: null,
        streaming: null,
        grammar: null,
        reasoning: true,
        reasoningAllowedOptions: ['off', 'low', 'medium', 'high'],
        reasoningDefault: 'medium',
        contextLength: null,
        loadState: null,
      },
    });
    initThinkingControl();
    initComposerReasoningEffort();
    syncComposerReasoningEffortFromActiveChat();

    document.body.insertAdjacentHTML('beforeend', `<select id="modelSelect"><option value="${encodeModelSelectKey('openai', 'gpt-5-preview')}">GPT 5 preview — OpenAI</option></select><div id="codeComposerModelAnchor"></div>`);
    initComposerModelTriggers();
    const trigger = document.querySelector<HTMLButtonElement>('#codeComposerModelAnchor .composer-model-trigger')!;
    assert.equal(trigger.textContent, 'GPT 5 preview · Medium');
    assert.equal(document.getElementById('composerReasoningEffortBtn'), null);
    trigger.click();
    const menu = document.querySelector<HTMLElement>('.composer-model-menu:not(.hidden)')!;
    assert.ok(menu);
    assert.equal(menu.querySelector<HTMLElement>('.composer-model-speed')?.hidden, true);
    const choices = [...menu.querySelectorAll<HTMLButtonElement>('[data-composer-reasoning]')];
    assert.deepEqual(choices.map(item => item.textContent), ['Default', 'Off', 'Low', 'Medium', 'High']);
    choices.find(item => item.dataset.composerReasoning === 'low')!.click();
    assert.equal(chat.reasoningEffort, 'low');
    assert.equal(trigger.textContent, 'GPT 5 preview · Low');
    assert.equal(menu.querySelector('[data-composer-reasoning="low"]')?.getAttribute('aria-pressed'), 'true');
    menu.querySelector<HTMLButtonElement>('[data-composer-reasoning="off"]')!.click();
    assert.equal(chat.reasoningEffort, 'off');
    assert.equal(trigger.textContent, 'GPT 5 preview · Reasoning off');
    menu.querySelector<HTMLButtonElement>('[data-composer-reasoning="high"]')!.click();
    assert.equal(chat.reasoningEffort, 'high');
    assert.equal(trigger.textContent, 'GPT 5 preview · High');
    assert.equal(chat.modelId, 'gpt-5-preview');
    assert.equal(chat.providerId, 'openai');
  });

  test('model menu stars a favorite level that Default and new selections use (MIN-1047)', async () => {
    const { resetModelReasoningDefaultsForTests } = await import('../../src/config/model-reasoning-defaults.ts');
    const { favoriteReasoningLevel } = await import('../../src/models/reasoning-favorite.ts');
    const { applyModelReasoningDefaultToChat } = await import('../../src/ui/default-model.ts');
    resetModelReasoningDefaultsForTests();
    try {
      setupDom();
      const chat = seedChat();
      const key = encodeModelSelectKey('openai', 'gpt-5-preview');
      modelCache.set(key, {
        id: 'gpt-5-preview',
        reasoning: { allowed_options: ['off', 'low', 'medium', 'high'], default: 'medium' },
        capabilities: {
          vision: false, tools: null, streaming: null, grammar: null, reasoning: true,
          reasoningAllowedOptions: ['off', 'low', 'medium', 'high'], reasoningDefault: 'medium',
          contextLength: null, loadState: null,
        },
      });
      initThinkingControl();
      initComposerReasoningEffort();
      document.body.insertAdjacentHTML('beforeend', `<select id="modelSelect"><option value="${key}">GPT 5 preview — OpenAI</option></select><div id="codeComposerModelAnchor"></div>`);
      initComposerModelTriggers();
      const trigger = document.querySelector<HTMLButtonElement>('#codeComposerModelAnchor .composer-model-trigger')!;
      trigger.click();
      const menu = document.querySelector<HTMLElement>('.composer-model-menu:not(.hidden)')!;
      const stars = () => [...menu.querySelectorAll<HTMLButtonElement>('[data-reasoning-favorite]')];
      // Only effort levels can be starred; Default and Off cannot.
      assert.deepEqual(stars().map(star => star.dataset.reasoningFavorite), ['low', 'medium', 'high']);
      assert.ok(stars().every(star => star.getAttribute('aria-pressed') === 'false'));
      assert.equal(menu.querySelector('[data-composer-reasoning] [data-reasoning-favorite]'), null);
      assert.equal(trigger.textContent, 'GPT 5 preview · Medium');

      // Starring while the chat follows Default adopts the favorite.
      stars().find(star => star.dataset.reasoningFavorite === 'high')!.click();
      assert.equal(favoriteReasoningLevel('openai', 'gpt-5-preview'), 'high');
      assert.equal(chat.reasoningEffort, 'high');
      assert.equal(trigger.textContent, 'GPT 5 preview · High');
      assert.equal(menu.querySelector('[data-reasoning-favorite="high"]')?.getAttribute('aria-pressed'), 'true');
      assert.equal(menu.querySelector('[data-reasoning-favorite="high"]')?.getAttribute('aria-label'), 'Unfavorite High for this model');
      assert.equal(menu.querySelector<HTMLElement>('[data-composer-reasoning="inherit"]')?.title, 'Use your favorite: High');

      // An explicit chat choice is kept; Default returns to the favorite.
      menu.querySelector<HTMLButtonElement>('[data-composer-reasoning="low"]')!.click();
      assert.equal(chat.reasoningEffort, 'low');
      menu.querySelector<HTMLButtonElement>('[data-composer-reasoning="inherit"]')!.click();
      assert.equal(chat.reasoningEffort, 'high');

      // Selecting the model elsewhere (new chat / model switch) seeds the favorite.
      const fresh: { modelId: string; providerId?: string; reasoningEffort?: 'low' | 'medium' | 'high' } = { modelId: 'gpt-5-preview', providerId: 'openai' };
      applyModelReasoningDefaultToChat(fresh, key);
      assert.equal(fresh.reasoningEffort, 'high');

      // Starring a different level while on an explicit level leaves the chat alone.
      menu.querySelector<HTMLButtonElement>('[data-composer-reasoning="low"]')!.click();
      stars().find(star => star.dataset.reasoningFavorite === 'medium')!.click();
      assert.equal(favoriteReasoningLevel('openai', 'gpt-5-preview'), 'medium');
      assert.equal(chat.reasoningEffort, 'low');

      // Unstarring falls back to the model default without touching the chat.
      stars().find(star => star.dataset.reasoningFavorite === 'medium')!.click();
      assert.equal(favoriteReasoningLevel('openai', 'gpt-5-preview'), undefined);
      assert.ok(stars().every(star => star.getAttribute('aria-pressed') === 'false'));
      assert.equal(chat.reasoningEffort, 'low');
    } finally {
      resetModelReasoningDefaultsForTests();
    }
  });

  test('a new API-model chat on Default shows its favorite, not the provider default', async () => {
    const { resetModelReasoningDefaultsForTests, saveModelReasoningDefault } = await import('../../src/config/model-reasoning-defaults.ts');
    resetModelReasoningDefaultsForTests();
    try {
      setupDom();
      // DeepSeek on opencode-go advertises low as its default; the user starred High.
      seedChat({ providerId: 'opencode-go', modelId: 'deepseek-v4.1-flash', chatCommandVersion: undefined });
      const key = encodeModelSelectKey('opencode-go', 'deepseek-v4.1-flash');
      modelCache.set(key, {
        id: 'deepseek-v4.1-flash',
        reasoning: { allowed_options: ['low', 'high', 'max'], default: 'low' },
        capabilities: {
          vision: false, tools: null, streaming: null, grammar: null, reasoning: true,
          reasoningAllowedOptions: ['low', 'high', 'max'], reasoningDefault: 'low',
          contextLength: null, loadState: null,
        },
      });
      initThinkingControl();
      initComposerReasoningEffort();
      assert.equal(getComposerReasoningState().label, 'Low');
      await saveModelReasoningDefault(key, 'high');
      assert.equal(getComposerReasoningState().selected, 'inherit');
      assert.equal(getComposerReasoningState().label, 'High');
    } finally {
      resetModelReasoningDefaultsForTests();
    }
  });

  test('a favorite the model no longer advertises is ignored (MIN-1047)', async () => {
    const { resetModelReasoningDefaultsForTests, saveModelReasoningDefault } = await import('../../src/config/model-reasoning-defaults.ts');
    const { favoriteReasoningLevel, savedReasoningFavorite } = await import('../../src/models/reasoning-favorite.ts');
    resetModelReasoningDefaultsForTests();
    try {
      setupDom();
      const key = encodeModelSelectKey('openai', 'gpt-5-preview');
      modelCache.set(key, {
        id: 'gpt-5-preview',
        reasoning: { allowed_options: ['low', 'medium'], default: 'medium' },
        capabilities: {
          vision: false, tools: null, streaming: null, grammar: null, reasoning: true,
          reasoningAllowedOptions: ['low', 'medium'], contextLength: null, loadState: null,
        },
      });
      await saveModelReasoningDefault(key, 'xhigh');
      assert.equal(savedReasoningFavorite('openai', 'gpt-5-preview'), 'xhigh');
      assert.equal(favoriteReasoningLevel('openai', 'gpt-5-preview'), undefined);
      await saveModelReasoningDefault(key, 'low');
      assert.equal(favoriteReasoningLevel('openai', 'gpt-5-preview'), 'low');
      assert.equal(favoriteReasoningLevel(undefined, 'gpt-5-preview'), undefined);
    } finally {
      resetModelReasoningDefaultsForTests();
    }
  });

  test('the CLI picker changes speed without changing the selected model or reasoning', () => {
    setupDom();
    const chat = seedChat({ providerId: 'codex-cli', modelId: 'gpt-6.1-sol', reasoningEffort: 'high' });
    const key = encodeModelSelectKey('codex-cli', chat.modelId);
    const row = { id: chat.modelId, api: 'agent-cli-v1' as const, supportsFastMode: true,
      reasoning: { allowed_options: ['medium', 'high'], default: 'medium' } };
    modelCache.set(key, { ...row, capabilities: catalogCapabilitiesFromRow(row, row.api) });
    document.body.insertAdjacentHTML('beforeend', `<select id="modelSelect"><option value="${key}">GPT 6.1 Sol — Codex</option></select><div id="codeComposerModelAnchor"></div>`);
    initComposerModelTriggers();
    const trigger = document.querySelector<HTMLButtonElement>('#codeComposerModelAnchor .composer-model-trigger')!;
    trigger.click();
    const speed = document.querySelector<HTMLButtonElement>('.composer-model-menu:not(.hidden) [role="switch"]')!;
    assert.equal(speed.hidden, false);
    assert.equal(speed.getAttribute('aria-checked'), 'false');
    speed.focus();
    speed.click();
    assert.equal(chat.cliFastMode, true);
    assert.equal(speed.getAttribute('aria-checked'), 'true');
    assert.equal(document.activeElement, speed);
    assert.match(trigger.textContent!, /High · Fast/);
    assert.equal(chat.modelId, row.id);
    assert.equal(chat.reasoningEffort, 'high');

    speed.click();
    assert.equal(chat.cliFastMode, false);
    assert.equal(speed.getAttribute('aria-checked'), 'false');
    assert.equal(trigger.textContent, 'GPT 6.1 Sol · High');
    speed.click();

    modelCache.get(key)!.supportsFastMode = false;
    syncComposerReasoningEffortFromActiveChat();
    assert.equal(speed.hidden, false, 'a saved Fast preference can still be cleared');
    speed.click();
    assert.equal(chat.cliFastMode, false);
    assert.equal(speed.hidden, true);
  });

  test('the managed Fast switch keeps focus while saving standard speed', async t => {
    setupDom();
    const selection = { providerId: 'codex-cli', modelId: 'gpt-6.1-sol', options: { reasoningEffort: 'high', fastMode: true } };
    const chat = seedChat({
      providerId: selection.providerId, modelId: selection.modelId,
      chatCommandVersion: 1, agentModelSelection: selection, reasoningEffort: 'high',
    });
    const key = encodeModelSelectKey(selection.providerId, selection.modelId);
    modelCache.set(key, { id: selection.modelId, supportsFastMode: true });
    document.body.insertAdjacentHTML('beforeend', `<select id="modelSelect"><option value="${key}">GPT 6.1 Sol — Codex</option></select><div id="codeComposerModelAnchor"></div>`);
    const writes: Array<{ method: string; url: string; body: Record<string, unknown> }> = [];
    t.mock.method(globalThis, 'fetch', async (url, options) => {
      const method = options?.method ?? 'GET';
      if (method === 'GET') {
        // Opening the picker discovers pools and providers alongside the cached CLI model.
        if (url === '/api/generations/routers') return Response.json({ routers: [] });
        return Response.json({ data: [] });
      }
      const body = JSON.parse(String(options?.body));
      writes.push({ method, url: String(url), body });
      chat.agentModelSelection = body.selection;
      return Response.json({});
    });
    initComposerModelTriggers();
    document.querySelector<HTMLButtonElement>('#codeComposerModelAnchor .composer-model-trigger')!.click();
    const speed = document.querySelector<HTMLButtonElement>('.composer-model-menu:not(.hidden) [role="switch"]')!;
    const saved = Promise.withResolvers<void>();
    window.addEventListener('minnow:managed-model-state', () => {
      if (speed.getAttribute('aria-disabled') === 'false') saved.resolve();
    });

    assert.equal(speed.getAttribute('aria-checked'), 'true');
    speed.focus();
    speed.click();
    assert.equal(speed.getAttribute('aria-disabled'), 'true');
    assert.ok(document.activeElement === speed);
    speed.click();
    await saved.promise;

    const expected = { ...selection, options: { reasoningEffort: 'high', fastMode: false } };
    assert.equal(writes.length, 1);
    assert.equal(writes[0].method, 'PATCH');
    assert.equal(writes[0].url, `/api/chats/${chat.id}/configuration`);
    const { clientRequestId, ...payload } = writes[0].body;
    assert.ok(typeof clientRequestId === 'string' && clientRequestId.length > 0);
    assert.deepEqual(payload, {
      action: 'configure', selection: expected, expectedProfileVersion: 0,
    });
    assert.deepEqual(chat.agentModelSelection, expected);
    assert.equal(speed.getAttribute('aria-checked'), 'false');
    assert.ok(document.activeElement === speed);
  });

  test('brain off hides dropdown and sets reasoningEffort to off', () => {
    setupDom();
    const chat = seedChat({ reasoningEffort: 'medium' });

    modelCache.set(encodeModelSelectKey('openai', 'gpt-5-preview'), {
      id: 'gpt-5-preview',
      reasoning: { allowed_options: ['off', 'low', 'medium', 'high'], default: 'medium' },
      capabilities: {
        vision: false,
        tools: null,
        streaming: null,
        grammar: null,
        reasoning: true,
        reasoningAllowedOptions: ['off', 'low', 'medium', 'high'],
        reasoningDefault: 'medium',
        contextLength: null,
        loadState: null,
      },
    });

    initThinkingControl();
    initComposerReasoningEffort();
    syncComposerReasoningEffortFromActiveChat();

    const brainBtn = document.querySelector('.thinking-toggle-btn') as HTMLButtonElement;
    brainBtn.click();

    const dropdownWrap = document.getElementById('composerReasoningEffortWrap');
    assert.equal(chat.reasoningEffort, 'off');
    assert.ok(dropdownWrap?.classList.contains('hidden'));
    assert.equal(brainBtn.getAttribute('aria-pressed'), 'false');
  });

  test('brain on restores default level and shows dropdown again', () => {
    setupDom();
    const chat = seedChat({ reasoningEffort: 'off' });

    modelCache.set(encodeModelSelectKey('openai', 'gpt-5-preview'), {
      id: 'gpt-5-preview',
      reasoning: { allowed_options: ['off', 'low', 'medium', 'high'], default: 'medium' },
      capabilities: {
        vision: false,
        tools: null,
        streaming: null,
        grammar: null,
        reasoning: true,
        reasoningAllowedOptions: ['off', 'low', 'medium', 'high'],
        reasoningDefault: 'medium',
        contextLength: null,
        loadState: null,
      },
    });

    initThinkingControl();
    initComposerReasoningEffort();
    syncComposerReasoningEffortFromActiveChat();

    const brainBtn = document.querySelector('.thinking-toggle-btn') as HTMLButtonElement;
    brainBtn.click();

    const dropdownWrap = document.getElementById('composerReasoningEffortWrap');
    const select = document.getElementById('composerReasoningEffortSelect') as HTMLSelectElement;

    assert.equal(chat.reasoningEffort, 'medium');
    assert.ok(!dropdownWrap?.classList.contains('hidden'));
    assert.equal(select.value, 'medium');
    assert.equal(brainBtn.getAttribute('aria-pressed'), 'true');
  });

  test('shows brain and level dropdown for Qwen3.8 My Models rows without catalog caps', () => {
    setupDom();
    seedChat({
      providerId: 'minnow-library',
      modelId: 'gguf:unsloth/Qwen3.8-27B-GGUF:Qwen3.8-27B-Q4_K_M.gguf',
    });

    modelCache.set(
      encodeModelSelectKey(
        'minnow-library',
        'gguf:unsloth/Qwen3.8-27B-GGUF:Qwen3.8-27B-Q4_K_M.gguf',
      ),
      {
        id: 'gguf:unsloth/Qwen3.8-27B-GGUF:Qwen3.8-27B-Q4_K_M.gguf',
        type: 'llm',
      },
    );

    initThinkingControl();
    initComposerReasoningEffort();
    syncComposerReasoningEffortFromActiveChat();

    const dropdownWrap = document.getElementById('composerReasoningEffortWrap');
    const select = document.getElementById('composerReasoningEffortSelect') as HTMLSelectElement;
    const thinkingControl = document.getElementById('composerThinkingControl');

    assert.ok(!dropdownWrap?.classList.contains('hidden'));
    assert.equal(select.options.length, 3);
    assert.equal(select.value, 'high');
    assert.ok(!thinkingControl?.classList.contains('hidden'));
  });

  test('Muse Glimmer uses four always-on efforts even with an old binary catalog', async () => {
    setupDom();
    const modelId = 'mlx:lmstudio-community/Muse-Glimmer-1.5-30B-MLX-4bit';
    const providerId = 'minnow-library';
    const chat = seedChat({ providerId, modelId, reasoningEffort: 'off' });
    modelCache.set(encodeModelSelectKey(providerId, modelId), {
      id: modelId, type: 'llm', reasoning: { allowed_options: ['off', 'on'], default: 'on' },
    });
    initThinkingControl();
    initComposerReasoningEffort();
    syncComposerReasoningEffortFromActiveChat();
    const levels = ['low', 'medium', 'high', 'xhigh'] as const;
    assert.deepEqual(getComposerReasoningState().choices.map(choice => choice.value), ['inherit', ...levels]);
    assert.equal(getComposerReasoningState().label, 'Extra high');
    const { modelOptionSupport } = await import('../../server/chats/model-selection.js');
    const caps = modelOptionSupport({ id: modelId }).sendCapabilities;
    assert.deepEqual(caps.reasoningAllowedOptions, levels);
    assert.equal(caps.reasoningDefault, 'xhigh');
    for (const level of levels) {
      setComposerReasoningChoice(level);
      assert.equal(chat.reasoningEffort, level);
      const patch = reasoningEffortToCompletionBody(level, 'openai-v1', caps, undefined, modelId);
      assert.deepEqual(patch.body.chat_template_kwargs, { reasoning_effort: level });
    }
  });

  test('GLM-5.3 shows Low/High/Max only, hides the brain Off toggle, defaults to Max', () => {
    setupDom();
    const chat = seedChat({
      providerId: 'zai',
      modelId: 'glm-5.3-flash',
      reasoningEffort: 'off',
    });

    modelCache.set(encodeModelSelectKey('zai', 'glm-5.3-flash'), {
      id: 'glm-5.3-flash',
      type: 'llm',
    });

    initThinkingControl();
    initComposerReasoningEffort();
    syncComposerReasoningEffortFromActiveChat();

    const dropdownWrap = document.getElementById('composerReasoningEffortWrap');
    const select = document.getElementById('composerReasoningEffortSelect') as HTMLSelectElement;
    const thinkingControl = document.getElementById('composerThinkingControl');
    const thinkingWrap = document.getElementById('composerThinkingWrap');

    assert.ok(!thinkingWrap?.classList.contains('hidden'));
    assert.ok(!dropdownWrap?.classList.contains('hidden'));
    assert.equal(select.options.length, 3);
    assert.deepEqual(
      [...select.options].map((o) => o.value),
      ['low', 'high', 'max'],
    );
    assert.equal(select.value, 'max');
    assert.ok(thinkingControl?.classList.contains('hidden'));
    assert.equal(chat.reasoningEffort, undefined);
    assert.deepEqual(getComposerReasoningState().choices.map(choice => choice.value), ['inherit', 'low', 'high', 'max']);
    setComposerReasoningChoice('off');
    assert.equal(chat.reasoningEffort, undefined, 'always-on models reject Off');
  });

  test('GLM-5.3 clears stored medium and shows Max', () => {
    setupDom();
    const chat = seedChat({
      providerId: 'zai',
      modelId: 'z-ai/glm-5.3-flash',
      reasoningEffort: 'medium',
    });

    modelCache.set(encodeModelSelectKey('zai', 'z-ai/glm-5.3-flash'), {
      id: 'z-ai/glm-5.3-flash',
      type: 'llm',
    });

    initThinkingControl();
    initComposerReasoningEffort();
    syncComposerReasoningEffortFromActiveChat();

    const select = document.getElementById('composerReasoningEffortSelect') as HTMLSelectElement;
    assert.equal(chat.reasoningEffort, undefined);
    assert.equal(select.value, 'max');
  });
});
