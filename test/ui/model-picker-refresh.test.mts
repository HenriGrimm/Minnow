import '../tools/install-dom-before-imports.mts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { modelsFetchAbort, setModelsFetchAbort } from '../../src/app-state.ts';
import { setStorageModeForTests } from '../../src/config/storage-mode.ts';
import { encodeModelSelectKey } from '../../src/lib/model-select-key.ts';
import { setSessionStateForTests } from '../../src/state/sessions.ts';
import { closeComposerModelMenu, mountComposerModelTrigger } from '../../src/ui/composer-model-trigger.ts';
import { closeModelSelectMenu, initModelSelectPicker, syncModelSelectPicker } from '../../src/ui/model-select-picker.ts';
import { seedMinimalSession } from '../os/dom-helpers.mts';

async function waitFor(check: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (check()) return;
    await delay(10);
  }
  assert.fail('Catalog did not settle');
}

test('default and composer pickers rediscover on open, keep the selection and search, and recover from an empty catalog', async () => {
  const chat = seedMinimalSession();
  chat.providerId = 'codex-cli';
  chat.modelId = 'alpha';
  const selected = encodeModelSelectKey('codex-cli', 'alpha');
  const original = globalThis.fetch;
  setStorageModeForTests('server');
  let calls = 0;
  let registryReads = 0;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  globalThis.fetch = async input => {
    switch (String(input)) {
      case '/api/providers':
        registryReads++;
        return Response.json({ providers: [{ id: 'codex-cli', label: 'Codex CLI', apiKind: 'agent-cli-v1', baseUrl: '' }] });
      case '/api/config/default-model': return Response.json({ value: selected });
      case '/api/providers/codex-cli/models?refresh=1':
        calls++;
        if (calls === 2) await pending;
        if (calls === 3) throw new Error('Offline');
        return Response.json({ data: [{ id: 'alpha' }, { id: 'nova-' + calls }] });
      case '/api/models/cached': return Response.json({ models: [] });
      case '/api/models/serve': return Response.json({ serves: [] });
      case '/api/generations/routers': return Response.json({ routers: [] });
      default: return Response.json({ models: {}, defaults: {} });
    }
  };
  document.body.innerHTML = '<div class="model-select-inner"><select id="modelSelect"></select>' +
    '<button id="modelSelectTrigger"><span id="modelSelectTriggerText"></span></button>' +
    '<ul id="modelSelectMenu" class="model-select-menu hidden"></ul></div><div id="anchor"></div>';
  const select = document.querySelector('select')!;
  try {
    initModelSelectPicker();
    syncModelSelectPicker();
    document.getElementById('modelSelectTrigger')!.click();
    await waitFor(() => calls === 1 && !modelsFetchAbort);
    assert.equal(select.value, selected);
    assert.match(select.innerHTML, /nova-1/);
    closeModelSelectMenu();
    const anchor = document.getElementById('anchor')!;
    mountComposerModelTrigger(anchor, 'desktop');
    const trigger = anchor.querySelector<HTMLButtonElement>('.composer-model-trigger')!;
    trigger.click();
    await waitFor(() => calls === 2);
    const search = document.querySelector<HTMLInputElement>('.composer-model-menu:not(.hidden) input[type=search]')!;
    search.value = 'nova';
    search.dispatchEvent(new window.Event('input', { bubbles: true }));
    assert.match(select.innerHTML, /nova-1/, 'cached options remain usable');
    release();
    await waitFor(() => !modelsFetchAbort && !!document.querySelector('.composer-model-menu [data-value$="nova-2"]'));
    assert.equal(search.value, 'nova');
    assert.equal(select.value, selected);
    assert.equal(chat.modelId, 'alpha');
    assert.doesNotMatch(select.innerHTML, /nova-1/);
    assert.equal(registryReads, 2, 'reopening bypasses the provider registry TTL');
    closeComposerModelMenu();
    trigger.click();
    await waitFor(() => calls === 3 && !modelsFetchAbort);
    assert.match(select.innerHTML, /nova-2/, 'offline refresh retains last usable catalog');
  } finally {
    release();
    closeComposerModelMenu();
    closeModelSelectMenu();
    modelsFetchAbort?.abort();
    setModelsFetchAbort(null);
    setSessionStateForTests(null);
    setStorageModeForTests(null);
    globalThis.fetch = original;
    document.body.replaceChildren();
  }
});
