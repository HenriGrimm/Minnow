import '../tools/install-dom-before-imports.mts';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { fetchModels } from '../../src/api/models.ts';
import { setStorageModeForTests } from '../../src/config/storage-mode.ts';
import { encodeModelSelectKey } from '../../src/lib/model-select-key.ts';
import { invalidateProviderCache } from '../../src/providers/store.ts';
import { renderModelSelectMenuRows, setModelHostFilter, setModelLibraryFilter, setModelSearchQuery } from '../../src/ui/model-select-picker.ts';
import { applyModelLogo } from '../../src/ui/provider-logo.ts';
import { seedMinimalSession } from '../os/dom-helpers.mts';

Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: window.localStorage });
const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
  setStorageModeForTests(null);
  setModelSearchQuery('');
  localStorage.clear();
  document.body.replaceChildren();
});

async function loadCatalog(defaultValue: string | null) {
  invalidateProviderCache();
  setStorageModeForTests('server');
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    switch (String(input)) {
      case '/api/config/default-model': return init?.method === 'PUT' ? Response.json({ revision: 1 }) : Response.json({ value: defaultValue, revision: 0 });
      case '/api/providers': return Response.json({ providers: [
        { id: 'codex-cli', label: 'Codex CLI', baseUrl: '', apiKind: 'agent-cli-v1', enabled: true },
        { id: 'claude-code-cli', label: 'Claude Code', baseUrl: '', apiKind: 'agent-cli-v1', enabled: true },
        { id: 'gateway', label: 'Gateway', baseUrl: 'https://gateway.invalid', apiKind: 'openai-v1', enabled: true },
      ] });
      case '/api/providers/codex-cli/models': return Response.json({ data: [{ id: 'gpt-6-luna', display_name: 'GPT-6-Luna' }] });
      case '/api/providers/claude-code-cli/models': return Response.json({ data: [
        { id: 'opus', display_name: 'Claude Opus 5.5', owned_by: 'anthropic' },
        { id: 'claude-opus-5-5', display_name: 'Claude Opus 5.5', owned_by: 'anthropic', alias_of: 'opus' },
      ] });
      case '/api/providers/gateway/models': return Response.json({ data: [{ id: 'gpt-6-luna', display_name: 'GPT 6 luna' }] });
      case '/api/generations/routers': return Response.json({ routers: [] });
      case '/api/models/cached': return Response.json({ models: [] });
      case '/api/models/serve': return Response.json({ serves: [] });
      default: return Response.json({ models: {}, defaults: {} });
    }
  }) as typeof fetch;
  seedMinimalSession();
  const select = document.createElement('select');
  select.id = 'modelSelect';
  const menu = document.createElement('ul');
  document.body.append(select, menu);
  await fetchModels();
  setModelHostFilter('all');
  setModelLibraryFilter('all');
  return { select, menu: menu as unknown as HTMLUListElement };
}

const optionText = (select: HTMLSelectElement, value: string) =>
  [...select.options].find(option => option.value === value)?.text ?? '';
const rowValues = (menu: HTMLElement) => [...menu.querySelectorAll<HTMLElement>('.model-select-option')].map(row => row.dataset.value);

test('the maker’s own subscription names a model the same way on every provider', async () => {
  const { select } = await loadCatalog(null);
  assert.match(optionText(select, encodeModelSelectKey('codex-cli', 'gpt-6-luna')), /^GPT-6-Luna — Codex CLI/);
  assert.match(optionText(select, encodeModelSelectKey('gateway', 'gpt-6-luna')), /^GPT-6-Luna — Gateway/);
});

test('a Claude alias and its pinned model are one row; a chat bound to the pinned id still shows it', async () => {
  const pinned = encodeModelSelectKey('claude-code-cli', 'claude-opus-5-5');
  const alias = encodeModelSelectKey('claude-code-cli', 'opus');
  const { select, menu } = await loadCatalog(null);
  setModelSearchQuery('opus');
  renderModelSelectMenuRows(menu, select);
  assert.deepEqual(rowValues(menu), [alias]);
  // An existing binding is neither dropped nor rewritten.
  select.value = pinned;
  renderModelSelectMenuRows(menu, select);
  assert.deepEqual(rowValues(menu).sort(), [pinned, alias].sort());
  assert.equal(select.value, pinned);
  assert.match(select.selectedOptions[0].text, /^Claude Opus 5\.5/);
});

test('a model from an unknown maker shows its provider’s logo, as the picker rail does', () => {
  const known = document.createElement('span');
  assert.equal(applyModelLogo(known, 'claude-opus-5-5', 'cursor-agent-cli'), true);
  assert.ok(known.querySelector('svg'), 'the maker logo wins');
  const unknown = document.createElement('span');
  assert.equal(applyModelLogo(unknown, 'composer-2.5', 'cursor-agent-cli'), true);
  const glyph = unknown.querySelector<HTMLElement>('.mn-provider-glyph')!;
  assert.equal(glyph.dataset.logo, 'cursor');
  assert.match(glyph.style.maskImage, /\/logos\/providers\/cursor\.svg/);
});
