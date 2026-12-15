import '../tools/install-dom-before-imports.mts';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { encodeModelSelectKey } from '../../src/lib/model-select-key.ts';
import { closeComposerModelMenu, mountComposerModelTrigger } from '../../src/ui/composer-model-trigger.ts';
import {
  closeModelSelectMenu, initModelSelectPicker, renderModelSelectMenuRows, setModelHostFilter, setModelLibraryFilter, setModelSearchQuery,
} from '../../src/ui/model-select-picker.ts';
import { seedMinimalSession } from '../os/dom-helpers.mts';

Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: window.localStorage });
// The composer picks a highlighted row by dispatching a MouseEvent.
Object.assign(globalThis, { MouseEvent: window.MouseEvent });
const alpha = encodeModelSelectKey('cloud', 'alpha-model');
const beta = encodeModelSelectKey('cloud', 'beta-model');
const options = `<optgroup label="Cloud">
  <option value="${alpha}" data-provider-id="cloud" data-provider-label="Cloud" data-provider-host="cloud">Alpha — Cloud</option>
  <option value="${beta}" data-provider-id="cloud" data-provider-label="Cloud" data-provider-host="cloud">Beta — Cloud</option>
</optgroup>`;

afterEach(() => {
  closeComposerModelMenu();
  closeModelSelectMenu();
  setModelSearchQuery('');
  document.body.replaceChildren();
});

const enter = (target: EventTarget) => target.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));

test('the top-bar picker highlights the only search match, so Enter picks it', () => {
  document.body.innerHTML = `<div class="model-select-inner">
    <select id="modelSelect">${options}</select>
    <button type="button" id="modelSelectTrigger"><span id="modelSelectTriggerText"></span></button>
    <ul id="modelSelectMenu" class="model-select-menu hidden"></ul>
  </div>`;
  setModelHostFilter('all');
  setModelLibraryFilter('all');
  const select = document.getElementById('modelSelect') as HTMLSelectElement;
  select.value = alpha;
  initModelSelectPicker();
  (document.getElementById('modelSelectTrigger') as HTMLButtonElement).click();
  const menu = document.getElementById('modelSelectMenu') as HTMLUListElement;
  setModelSearchQuery('beta');
  renderModelSelectMenuRows(menu, select);
  const rows = [...menu.querySelectorAll<HTMLElement>('.model-select-option')];
  assert.equal(rows.length, 1);
  assert.ok(rows[0].classList.contains('model-select-option--active'));
  assert.equal(menu.getAttribute('aria-activedescendant'), rows[0].id);
  enter(document.querySelector('.model-host-filter-search') ?? menu);
  assert.equal(select.value, beta);
});

test('the composer picker highlights the first search match, so Enter picks it', async () => {
  const chat = seedMinimalSession();
  chat.providerId = 'cloud';
  chat.modelId = 'alpha-model';
  const select = document.createElement('select');
  select.id = 'modelSelect';
  select.innerHTML = options;
  select.value = alpha;
  const anchor = document.createElement('div');
  document.body.append(select, anchor);
  setModelHostFilter('all');
  setModelLibraryFilter('all');
  mountComposerModelTrigger(anchor, 'desktop');
  anchor.querySelector<HTMLButtonElement>('.composer-model-trigger')!.click();
  const panel = document.querySelector<HTMLElement>('.composer-model-menu:not(.hidden)')!;
  const search = panel.querySelector<HTMLInputElement>('.model-host-filter-search')!;
  search.value = 'beta';
  search.dispatchEvent(new window.Event('input', { bubbles: true }));
  await delay(200);
  const active = panel.querySelector<HTMLElement>('.model-select-option--active');
  assert.equal(active?.dataset.value, beta);
  enter(search);
  assert.equal(chat.modelId, 'beta-model');
});
