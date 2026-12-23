import '../tools/install-dom-before-imports.mts';
import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { bindShellOverlayTrigger, closeShellOverlay, isShellOverlayOpen, openShellOverlay } from '../../src/ui/shell-overlay-state.ts';
import type { RouterConfig } from '../../src/models/routers.ts';
import type { ServeRecord } from '../../src/models/api-client.ts';
import type { LibraryModel } from '../../src/models/library.ts';

const model = { id: 'gguf:demo:weights.gguf', name: 'Demo', path: '/demo/weights.gguf', quant: 'Q4',
  sizeBytes: 1024, servable: true, format: 'GGUF' } as LibraryModel;
const local = { library: [model], serves: [] as ServeRecord[], scanning: false, error: '' };
const listeners = new Set<() => void>();
const notify = () => listeners.forEach(fn => fn());
const actions: unknown[] = [];
let watchers = 0;
let scans = 0;
let failLoad = false;
mock.module('../../src/ui/models/store.ts', { namedExports: {
  getModelsState: () => local,
  subscribeModelsStore: (fn: () => void) => { listeners.add(fn); return () => listeners.delete(fn); },
  watchPopoverServes: () => { watchers++; return () => { watchers--; }; },
  refreshModels: async () => { scans++; notify(); },
  isDeletingModel: () => false,
  libraryModelForServe: (serve: ServeRecord) => local.library.find(m => m.id === serve.libraryId),
  serveForModel: (m: LibraryModel) => local.serves.find(s => s.libraryId === m.id),
  loadModel: async (row: LibraryModel, settings: unknown) => {
    actions.push([row.id, settings]);
    if (failLoad) throw new Error('Not enough memory');
    local.serves = [{ id: 'srv', libraryId: row.id, runtime: 'llama-cpp', status: 'starting',
      baseUrl: 'http://localhost:9999/v1' } as ServeRecord];
    notify();
  },
  unloadServe: async (id: string) => { actions.push(id); local.serves = []; notify(); },
} });
mock.module('../../src/ui/models/inspector.ts', { namedExports: { settingsFor: () => ({ ctx_pin: 8192 }) } });
mock.module('../../src/ui/models/runtime-install-prompt.ts', { namedExports: { ensureRuntimeForModel: async () => true } });
mock.module('../../src/ui/model-select-picker.ts', { namedExports: {
  openModelLoadSettings: (key: string) => actions.push(key),
} });

let pools: RouterConfig = { revision: 1, defaultRouterId: null, routers: [{
  id: 'auto', name: 'Everyday work', policy: 'evaluate', enabled: true, entries: [
    { id: 'coder', providerId: 'cloud', modelId: 'coder', enabled: true, concurrencyLimit: 1, taskTypes: ['coding', 'ux-design'], tier: 'frontier' },
    { id: 'general', providerId: 'cloud', modelId: 'general', enabled: true, concurrencyLimit: 1 },
  ],
}] };
mock.module('../../src/models/routers.ts', { namedExports: {
  getRouterConfigSync: () => pools,
  loadRouterConfig: async () => pools,
} });

let disposed = 0;
mock.module('../../src/ui/routing-form.ts', { namedExports: {
  mountRoutingForm: (host: HTMLElement) => {
    host.append(document.createElement('select'));
    return { dispose: () => { disposed++; } };
  },
} });
const openedSections: string[] = [];
mock.module('../../src/ui/models-page.ts', { namedExports: {
  openModels: (section: string) => { openedSections.push(section); },
} });
const { openModelsPopover } = await import('../../src/ui/models-popover.ts');

test('Models scans each open, loads the saved plan, follows live server state, unloads and opens settings', async () => {
  await import('../../src/ui/models/popover-library.ts');
  const trigger = document.createElement('button');
  document.body.append(trigger);
  const settle = () => new Promise(resolve => setTimeout(resolve, 10));
  const action = () => document.querySelector<HTMLButtonElement>('.models-system__action')!;
  const content = () => document.querySelector('.models-system__local')!.textContent!;
  let close = openModelsPopover(trigger);
  try {
    await settle();
    assert.match(content(), /Unloaded.*Context 8K/s);
    assert.equal(watchers, 1);
    failLoad = true;
    action().click();
    assert.equal(action().disabled, true);
    await settle();
    assert.match(content(), /Not enough memory/);
    failLoad = false;
    action().click();
    await settle();
    assert.deepEqual(actions.at(-1), [model.id, { ctx_pin: 8192 }]);
    assert.match(content(), /Starting/);
    assert.equal(action().disabled, true);
    Object.assign(local.serves[0], { status: 'running', llamaSettings: { ctx: 32768, n_gpu_layers: 0 } });
    notify();
    assert.match(content(), /Loaded.*llama.cpp.*localhost:9999.*Context 32K.*GPU layers 0/s);
    assert.equal(action().textContent, 'Unload');
    action().click();
    await settle();
    assert.equal(actions.at(-1), 'srv');
    assert.match(content(), /Unloaded/);
    close();
    assert.equal(listeners.size, 0);
    assert.equal(watchers, 0);
    close = openModelsPopover(trigger);
    await settle();
    assert.equal(scans, 2);
    document.querySelector<HTMLButtonElement>('.models-system__settings')!.click();
    assert.equal(actions.at(-1), 'minnow-library\u001f' + model.id);
    assert.equal(isShellOverlayOpen('models'), false);
  } finally { close(); trigger.remove(); }
});

test('Manage models and Manage pools open their own sections and dismiss the popover', async () => {
  const trigger = document.createElement('button'); document.body.append(trigger);
  try {
    for (const [selector, section] of [
      ['.models-system__footer button', 'installed'],
      ['.models-system__edit-pools', 'routers'],
    ]) {
      openedSections.length = 0;
      const close = openModelsPopover(trigger);
      try {
        document.querySelector<HTMLButtonElement>(selector)!.click();
        await new Promise(resolve => setTimeout(resolve, 0));
        assert.deepEqual(openedSections, [section]);
        assert.equal(document.querySelector('#modelsSystemPopover'), null);
        assert.equal(isShellOverlayOpen('models'), false);
        assert.equal(document.activeElement, trigger);
      } finally { close(); }
    }
  } finally { trigger.remove(); }
});

test('Models shows pool coverage and per-model assignments, and refreshes while open', async () => {
  const trigger = document.createElement('button'); document.body.append(trigger);
  const close = openModelsPopover(trigger);
  try {
    const overview = document.querySelector<HTMLElement>('[aria-label="Pool task assignments"]')!;
    assert.match(overview.textContent || '', /Everyday work.*Match the task.*2 models/s);
    const card = overview.querySelector<HTMLDetailsElement>('[data-pool-id="auto"]')!;
    assert.match(card.querySelector('summary')?.textContent || '', /Coder.*UX Design.*Any task/s);
    card.open = true;
    card.dispatchEvent(new window.Event('toggle'));
    assert.match(card.querySelector('li')?.textContent || '', /Frontier tier.*Coder.*UX Design/s);
    pools = structuredClone(pools); pools.routers[0].name = 'Design work';
    window.dispatchEvent(new window.Event('minnow-routers-changed'));
    assert.match(overview.textContent || '', /Design work/);
    assert.equal(overview.querySelector('details')?.open, true, 'live updates retain expansion');
    assert.ok(overview.querySelector('.models-system__edit-pools'));
  } finally { close(); trigger.remove(); }
});

test('Models preserves nested picker dismissal, tracks mounted preview occlusion and restores trigger focus', () => {
  disposed = 0;
  const trigger = document.createElement('button'); document.body.append(trigger);
  const unbind = bindShellOverlayTrigger(trigger, 'models');
  try {
    const close = openModelsPopover(trigger);
    const panel = document.querySelector<HTMLElement>('#modelsSystemPopover')!;
    assert.equal(isShellOverlayOpen('models'), true);
    assert.equal(panel.isConnected, true);
    assert.equal(panel.classList.contains('mn-occludes-preview'), true);
    assert.equal(panel.getAttribute('data-occluder-kind'), 'panel');
    assert.equal(panel.hidden, false);
    assert.equal(trigger.getAttribute('aria-expanded'), 'true');
    const picker = document.createElement('div'); picker.className = 'auxiliary-model-popover'; panel.append(picker);
    document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    assert.equal(isShellOverlayOpen('models'), true, 'Escape stays with the nested picker');
    picker.remove();
    document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    assert.equal(isShellOverlayOpen('models'), false);
    assert.equal(panel.isConnected, false);
    assert.equal(document.querySelector('#modelsSystemPopover'), null);
    assert.equal(document.activeElement, trigger);
    assert.equal(disposed, 1);
    close(); assert.equal(disposed, 1);
    openModelsPopover(trigger);
    openShellOverlay('other', () => {});
    assert.equal(disposed, 2);
    assert.equal(document.querySelector('#modelsSystemPopover'), null);
  } finally { closeShellOverlay(); unbind(); trigger.remove(); }
});

test('Models closes above Settings on an outside click or Escape', () => {
  const trigger = document.createElement('button');
  document.body.append(trigger);
  const unbind = bindShellOverlayTrigger(trigger, 'models');
  let settingsClosed = 0;
  openShellOverlay('settings', () => { settingsClosed++; });
  try {
    openModelsPopover(trigger);
    document.body.dispatchEvent(new window.PointerEvent('pointerdown', { bubbles: true }));
    assert.equal(isShellOverlayOpen('models'), false);
    assert.equal(isShellOverlayOpen('settings'), true);

    openModelsPopover(trigger);
    document.activeElement!.dispatchEvent(new window.KeyboardEvent('keydown', {
      key: 'Escape', bubbles: true, cancelable: true,
    }));
    assert.equal(isShellOverlayOpen('models'), false);
    assert.equal(isShellOverlayOpen('settings'), true);
    assert.equal(settingsClosed, 0);
  } finally {
    closeShellOverlay('models');
    closeShellOverlay('settings');
    unbind();
    trigger.remove();
  }
});
