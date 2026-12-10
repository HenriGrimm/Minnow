/**
 * Load settings console: Basic and Advanced draw the server's preview of the launch, and every
 * edit is a pin on top of Auto. The preview endpoint is stubbed; the planner has its own tests.
 */
import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import type { LibraryModel } from '../../src/models/library.ts';
import type { HardwareSnapshot } from '../../src/models/types.ts';

const GIB = 1024 ** 3;
const AUTO_CTX = 94208;

function ggufModel(overrides: Partial<LibraryModel> = {}): LibraryModel {
  return {
    id: 'gguf:test/console-model:weights/model-Q4_K_M.gguf',
    name: 'console-model-Q4_K_M',
    repoId: 'test/console-model',
    publisher: 'test',
    producerSlug: 'meta',
    producerName: 'Meta',
    producerLogoId: 'meta',
    format: 'GGUF',
    quant: 'Q4_K_M',
    arch: 'llama',
    domain: 'chat',
    paramsB: 7,
    contextLength: 8192,
    capabilities: [],
    sizeBytes: 4_000_000_000,
    path: '/tmp/console-model-Q4_K_M.gguf',
    fileName: 'model-Q4_K_M.gguf',
    source: 'downloaded',
    servable: true,
    incomplete: false,
    isMoe: false,
    hasProjector: true,
    ...overrides,
  };
}

function cudaHardware(): HardwareSnapshot {
  return {
    os: 'Windows',
    platform: 'win32',
    arch: 'x64',
    cpuName: 'test-cpu',
    cpuCores: 8,
    totalRamGb: 64,
    availableRamGb: 31,
    hasGpu: true,
    gpuName: 'Test GPU',
    gpuVramGb: 24,
    gpuCount: 1,
    gpus: [{ index: 0, name: 'Test GPU', vramGb: 24 }],
    gpuGroups: [{ name: 'Test GPU', vramEach: 24, count: 1, indices: [0], vramTotal: 24 }],
    homogeneous: true,
    backend: 'cuda',
    unifiedMemory: false,
    detectedAt: 1_700_000_000_000,
  };
}

/** A preview shaped like the server's: Auto fits 94k at q8_0; a pin past that spills. */
function fakePreview(llama: Record<string, unknown>, libraryId = '') {
  const tableBytes = libraryId.includes('no-ngram') ? 0 : 10.7 * GIB;
  const ctx = Number(llama.ctx_pin) || AUTO_CTX;
  const cacheType = String(llama.cache_type_pin ?? 'q8_0');
  const overflowGb = ctx > AUTO_CTX ? 1.3 : 0;
  const args = ['-m', '/models/console-model.gguf', '--port', '8085', '-c', String(ctx),
    '--cache-type-k', cacheType, '--cache-type-v', cacheType, '--parallel', String(llama.parallel ?? 1),
    '--spec-type', 'draft-mtp', '--spec-draft-n-max', '2', '--fit', 'on', '--flash-attn', 'on'];
  return {
    plan: {
      ctx, ctxPerSlot: ctx, n_gpu_layers: null, cache_type: cacheType, flash_attn: 'on', fits: true,
      estimateGb: 21, vramGb: 21.1, expertsOnHostGb: overflowGb, projectorBytes: 1.1 * GIB,
      mmprojOffload: llama.fast_images === true, maxCtxPerSlot: AUTO_CTX, budgetGb: 21.1, overflowGb,
      kvBytesPerToken: 20_000,
      breakdown: {
        weightsVram: 18.8 * GIB, weightsRam: 0, weightsHostOnly: 0, kvVram: 1.6 * GIB, kvRam: 0,
        compute: 0.5 * GIB, overhead: 0.4 * GIB, projectorVram: 0, projectorRam: 1.1 * GIB,
        hostTable: tableBytes, hostTableOnDisk: tableBytes > 0 && llama.lazy_mode !== 'off',
      },
      ...(llama.ctx_pin || llama.cache_type_pin
        ? { pinned: { ctx: Boolean(llama.ctx_pin), cache_type: Boolean(llama.cache_type_pin) } }
        : {}),
      reason: 'test plan',
      clampedFrom: null,
    },
    args,
    settings: llama,
    warning: null,
    variant: 'cuda-13',
    engineId: 'upstream',
    hardware: { gpuName: 'Test GPU', gpuVramGb: 24, ramGb: 64, freeVramGb: 22.5, residentGb: 0 },
    marginGb: 1.375,
    alternatives: {
      ...(llama.ctx_pin ? { autoCtxPerSlot: AUTO_CTX, autoCtx: AUTO_CTX } : {}),
      f16MaxCtxPerSlot: 57344,
      projector: { mmprojOffload: true, ctxPerSlot: 32768, maxCtxPerSlot: 32768 },
    },
  };
}

const previewBodies: Array<Record<string, unknown>> = [];

/** Long enough for the preview debounce and the stubbed fetch. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 220));
}

function fire(node: Element, type: string): void {
  const EventCtor = node.ownerDocument!.defaultView!.Event;
  node.dispatchEvent(new EventCtor(type, { bubbles: true }));
}

async function open(model: LibraryModel): Promise<void> {
  const { initInspector, showModelInInspector } = await import('../../src/ui/models/inspector.ts');
  const { getModelsState } = await import('../../src/ui/models/store.ts');
  getModelsState().library = [model];
  getModelsState().hardware = cudaHardware();
  getModelsState().serves = [];
  getModelsState().loads = [];
  initInspector();
  showModelInInspector(model.id, 'load');
  await settle();
}

describe('models load console', () => {
  const realFetch = globalThis.fetch;
  beforeEach(async () => {
    const { Window } = await import('happy-dom');
    const window = new Window();
    globalThis.window = window;
    globalThis.document = window.document;
    globalThis.localStorage = window.localStorage;
    globalThis.requestAnimationFrame = (cb: FrameRequestCallback) => {
      cb(0);
      return 1;
    };
    previewBodies.length = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/api/models/serve/preview')) {
        const body = JSON.parse(String(init?.body ?? '{}'));
        previewBodies.push(body);
        return new Response(JSON.stringify({ preview: fakePreview(body.llama ?? {}, String(body.libraryId ?? '')) }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as typeof fetch;
    document.body.innerHTML = `
      <main id="modelsView" class="models-page is-workbench">
        <aside id="modelsInspector"></aside>
      </main>
    `;
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    document.body.innerHTML = '';
  });

  test('Basic draws the planned launch: memory, Auto context and Auto memory detail', async () => {
    await open(ggufModel({ id: 'gguf:test/console-basic:model.gguf' }));
    assert.ok(previewBodies.length >= 1);
    assert.deepEqual(previewBodies.at(-1)!.llama, {});
    assert.equal(document.querySelector('.lc-ctx__readout')!.textContent, '94,208');
    assert.equal(document.querySelector('.lc-ctx__badge')!.textContent, 'AUTO');
    const key = document.querySelector('.lc-meter__key')!.textContent!;
    assert.match(key, /Desktop & apps1\.5 GB/);
    assert.match(key, /Model18\.8 GB/);
    assert.match(key, /Image encoderin RAM/);
    assert.equal(
      document.querySelector('.lc-segmented__btn[aria-pressed="true"]')!.textContent,
      'Auto',
    );
    assert.match(document.querySelector('.lc-images .lc-help')!.textContent!, /image encoder on the card/);
    assert.match(document.querySelector('.models-load-popover__save-note')!.textContent!, /Everything on Auto/);
  });

  test('moving context pins it on top of Auto; Back to Auto clears the pin', async () => {
    const { settingsFor } = await import('../../src/ui/models/inspector.ts');
    const model = ggufModel({ id: 'gguf:test/console-pin:model.gguf' });
    await open(model);
    const { contextToSliderPosition } = await import('../../src/ui/models/inspector-launch.ts');
    const range = document.querySelector<HTMLInputElement>('.lc-ctx__range')!;
    // A log track of 1000 positions; with no GGUF header it runs from 4k to 256k.
    assert.equal(range.max, '1000');
    range.value = String(contextToSliderPosition(131072, 4096, 262144));
    fire(range, 'input');
    fire(range, 'change');
    await settle();
    assert.deepEqual(settingsFor(model), { ctx_pin: 131072 });
    assert.deepEqual(previewBodies.at(-1)!.llama, { ctx_pin: 131072 });
    assert.equal(document.querySelector('.models-load-levels__count')!.textContent, '1');
    assert.match(document.querySelector('.lc-ctx__note')!.textContent!, /1\.3 GB of the model runs from system RAM/);
    const back = document.querySelector<HTMLButtonElement>('.lc-ctx__badge button')!;
    assert.match(back.textContent!, /Back to Auto · 92k/);
    back.click();
    await settle();
    assert.deepEqual(settingsFor(model), {});
    assert.equal(document.querySelector('.lc-ctx__badge')!.textContent, 'AUTO');
  });

  test('Memory detail and Fast images are pins too', async () => {
    const { settingsFor } = await import('../../src/ui/models/inspector.ts');
    const model = ggufModel({ id: 'gguf:test/console-precision:model.gguf' });
    await open(model);
    const exact = Array.from(document.querySelectorAll<HTMLButtonElement>('.lc-segmented__btn'))
      .find((button) => button.textContent === 'Exact')!;
    exact.click();
    await settle();
    assert.deepEqual(settingsFor(model), { cache_type_pin: 'f16' });
    assert.equal(document.querySelector('.lc-segmented__btn[aria-pressed="true"]')!.textContent, 'Exact');
    const fast = document.querySelector<HTMLInputElement>('.lc-images input[role="switch"]')!;
    fast.checked = true;
    fire(fast, 'change');
    await settle();
    assert.deepEqual(settingsFor(model), { cache_type_pin: 'f16', fast_images: true });
  });

  test('a row in Advanced is edited in place and resets to Auto', async () => {
    const { settingsFor } = await import('../../src/ui/models/inspector.ts');
    const model = ggufModel({ id: 'gguf:test/console-advanced:model.gguf' });
    await open(model);
    document.getElementById('modelsLoadTab-advanced')!.click();
    const row = () => document.querySelector<HTMLElement>('[data-setting="parallel"]')!;
    assert.equal(row().querySelector('.lc-tag')!.textContent, 'AUTO');
    const input = row().querySelector<HTMLInputElement>('input')!;
    assert.equal(input.value, '');
    assert.equal(input.placeholder, '1');
    assert.equal(row().querySelector<HTMLButtonElement>('.lc-setting__action')!.hidden, true);
    input.value = '2';
    fire(input, 'change');
    await settle();
    assert.deepEqual(settingsFor(model), { parallel: 2 });
    assert.equal(row().classList.contains('is-set'), true);
    const userLine = Array.from(document.querySelectorAll('.lc-command__line.is-user'))
      .map((line) => line.textContent);
    assert.ok(userLine.some((text) => text?.startsWith('--parallel2')), userLine.join(' | '));
    assert.match(document.querySelector('.lc-reasons')!.textContent!, /f16 fits 56k tokens/);
    const reset = row().querySelector<HTMLButtonElement>('.lc-setting__action')!;
    assert.equal(reset.hidden, false);
    reset.click();
    await settle();
    assert.deepEqual(settingsFor(model), {});
    // Emptying the field is the other way back to Auto.
    const again = row().querySelector<HTMLInputElement>('input')!;
    again.value = '3';
    fire(again, 'change');
    await settle();
    assert.deepEqual(settingsFor(model), { parallel: 3 });
    const typed = row().querySelector<HTMLInputElement>('input')!;
    typed.value = '';
    fire(typed, 'change');
    await settle();
    assert.deepEqual(settingsFor(model), {});
  });

  test('the n-gram table shows where it lives and moves with the Advanced row', async () => {
    const { settingsFor } = await import('../../src/ui/models/inspector.ts');
    const model = ggufModel({ id: 'gguf:test/console-ngram:model.gguf' });
    await open(model);
    assert.match(document.querySelector('.lc-meter__key')!.textContent!, /N-gram tableon disk/);
    document.getElementById('modelsLoadTab-advanced')!.click();
    Array.from(document.querySelectorAll<HTMLButtonElement>('.lc-nav__item'))
      .find((button) => button.textContent?.startsWith('GPU & placement'))!.click();
    const row = () => document.querySelector<HTMLElement>('[data-setting="ngram"]')!;
    assert.ok(row(), 'N-gram table row is listed for a model with a table');
    const select = row().querySelector<HTMLSelectElement>('select')!;
    assert.equal(select.value, '');
    assert.equal(select.selectedOptions[0]!.textContent, 'auto · disk');
    assert.match(document.querySelector('.lc-reasons')!.textContent!, /over 4 GB, so llama\.cpp reads it from disk/);
    select.value = 'RAM';
    fire(select, 'change');
    await settle();
    assert.deepEqual(settingsFor(model), { lazy_mode: 'off' });
    assert.deepEqual(previewBodies.at(-1)!.llama, { lazy_mode: 'off' });
    assert.match(document.querySelector('.lc-meter__key')!.textContent!, /N-gram table10\.7 GB in RAM/);
    // Picking the auto entry clears the setting.
    const back = row().querySelector<HTMLSelectElement>('select')!;
    back.value = '';
    fire(back, 'change');
    await settle();
    assert.deepEqual(settingsFor(model), {});
  });

  test('a model without an n-gram table has no N-gram table row', async () => {
    await open(ggufModel({ id: 'gguf:test/console-no-ngram:model.gguf' }));
    assert.doesNotMatch(document.querySelector('.lc-meter__key')!.textContent!, /N-gram/);
    document.getElementById('modelsLoadTab-advanced')!.click();
    Array.from(document.querySelectorAll<HTMLButtonElement>('.lc-nav__item'))
      .find((button) => button.textContent?.startsWith('GPU & placement'))!.click();
    assert.ok(document.querySelector('[data-setting="encoder"]'), 'GPU section is showing');
    assert.equal(document.querySelector('[data-setting="ngram"]'), null);
    assert.doesNotMatch(document.querySelector('.lc-reasons')!.textContent!, /n-gram/);
  });

  test('a saved Manual row opens as Auto with its values pinned', async () => {
    const { settingsFor } = await import('../../src/ui/models/inspector.ts');
    const { setLibraryLaunchPrefsForTests } = await import('../../src/config/library-launch-meta.ts');
    const model = ggufModel({ id: 'gguf:test/console-manual:model.gguf' });
    setLibraryLaunchPrefsForTests({ byLibraryId: { [model.id]: { fit_mode: 'manual', ctx: 101376, cache_type: 'f16' } } });
    await open(model);
    assert.deepEqual(settingsFor(model), { ctx_pin: 101376, cache_type_pin: 'f16' });
    assert.equal(document.querySelector('.lc-ctx__readout')!.textContent, '101,376');
  });

  test('does not remount the context slider while it has focus', async () => {
    const { render } = await import('../../src/ui/models/inspector.ts');
    await open(ggufModel({ id: 'gguf:test/console-focus:model.gguf' }));
    const range = document.querySelector<HTMLInputElement>('.lc-ctx__range')!;
    range.focus();
    assert.equal(document.activeElement, range);
    render();
    assert.equal(document.querySelector('.lc-ctx__range'), range);
  });

  test('load popover returns focus and preserves the hidden details pane on dismissal', async () => {
    const { showModelInInspector } = await import('../../src/ui/models/inspector.ts');
    const { getModelsState } = await import('../../src/ui/models/store.ts');
    const { closeLoadSettingsPopover } = await import('../../src/ui/models/load-settings-popover.ts');
    const page = document.getElementById('modelsView')!;
    page.classList.add('is-inspector-hidden');
    const trigger = document.createElement('button');
    page.prepend(trigger);
    trigger.focus();
    const model = ggufModel({ id: 'gguf:test/console-popover:model.gguf' });
    getModelsState().library = [model];
    getModelsState().hardware = cudaHardware();
    showModelInInspector(model.id, 'load');
    assert.ok(document.querySelector('#modelsLoadSettingsPopover #modelsInspector'));
    assert.equal(page.classList.contains('is-inspector-hidden'), true);
    closeLoadSettingsPopover();
    assert.equal(document.getElementById('modelsLoadSettingsPopover'), null);
    assert.equal(document.getElementById('modelsInspector')?.parentElement, page);
    assert.equal(document.activeElement, trigger);
    assert.equal(page.classList.contains('is-inspector-hidden'), true);
    await settle();
  });

  test('Basic and Advanced switching keeps the same controls', async () => {
    await open(ggufModel({ id: 'gguf:test/console-levels:model.gguf' }));
    const basic = document.getElementById('modelsLoadPanel-basic')!;
    const advanced = document.getElementById('modelsLoadPanel-advanced')!;
    const range = basic.querySelector<HTMLInputElement>('input[type="range"]')!;
    const tab = document.getElementById('modelsLoadTab-advanced')!;
    tab.click();
    assert.equal(basic.hidden, true);
    assert.equal(advanced.hidden, false);
    tab.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
    assert.equal(basic.hidden, false);
    assert.equal(basic.querySelector('input[type="range"]'), range);
  });
});
