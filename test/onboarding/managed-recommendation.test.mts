import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { Window } from 'happy-dom';
import { installHappyDomGlobals } from '../os/dom-helpers.mts';
import { buildOnboardingContext, createDefaultOnboardingState } from '../../src/onboarding/state-core';

function fitRow(name: string, sizeGb: number, fit = 'perfect') {
  return { name, provider: 'catalog', params_b: 14, is_moe: false, use_case: 'general', fit_level: fit,
    run_mode: 'gpu', quant: 'Q4_K_M', context: 32768, size_gb: sizeGb, required_gb: sizeGb + 2,
    speed_tps: 40, score: 90, scores: { quality: 90, speed: 80, fit: 95, context: 80 }, gguf_sources: [],
    context_length: 32768 };
}

const recommended = fitRow('org/Recommended-14B', 15.1);
const smaller = fitRow('org/Smaller-7B', 4.7, 'good');
const listOptions: Array<{ fitOnly?: boolean }> = [];
let started: unknown = null;
let finishSetup: (value: unknown) => void = () => {};

mock.module('../../src/models/api-client.ts', { namedExports: {
  fetchModelsConfig: async () => ({ modelDirs: [] }),
  saveModelsConfig: async (patch: unknown) => patch,
  fetchCachedModels: async () => [],
} });
mock.module('../../src/models/library.ts', { namedExports: { buildLibrary: async () => [] } });
mock.module('../../src/ui/workspace-folder-picker.ts', { namedExports: {
  openWorkspaceFolderPicker: async () => ({ cancelled: true, path: null }),
} });
mock.module('../../src/models/hardware-client.ts', { namedExports: {
  fetchHardware: async () => ({ cpuName: 'CPU', totalRamGb: 32, gpuName: 'GPU', gpuVramGb: 24 }),
} });
mock.module('../../src/onboarding/managed-setup.ts', { namedExports: {
  describeManagedDownload: async () => null,
  pickRecommendedModel: async () => recommended,
  listModelsForHardware: async (_hw: unknown, options: { fitOnly?: boolean }) => {
    listOptions.push(options);
    return options.fitOnly ? [recommended, smaller] : [recommended, smaller, fitRow('org/Huge-70B', 40, 'too_tight')];
  },
  runManagedModelSetup: (onProgress: (progress: unknown) => void, options: { model: unknown }) => {
    started = options.model;
    onProgress({ phase: 'downloading', percent: 10, message: 'Downloading…' });
    return new Promise((resolve) => { finishSetup = resolve; });
  },
  runExistingModelSetup: async () => ({ ok: false }),
} });
mock.module('../../src/ui/default-model.ts', { namedExports: { persistDefaultModelValue: async () => {} } });

const { providerManagedStep, resetManagedStepState } = await import('../../src/onboarding/steps/managed');
const flush = async () => { for (let i = 0; i < 40; i++) await Promise.resolve(); };

function setup(serverAvailable = true) {
  resetManagedStepState();
  listOptions.length = 0;
  started = null;
  const win = new Window();
  installHappyDomGlobals(win);
  const container = document.createElement('div');
  document.body.append(container);
  const ctx = buildOnboardingContext(createDefaultOnboardingState(), { serverAvailable, configServerAvailable: true });
  ctx.providerPath = 'managed';
  const actions = { next() {}, back() {}, skip() {}, patchContext(patch: any) { Object.assign(ctx, patch); },
    setPrimaryEnabled() {}, setPrimaryLabel() {}, stepIndex: 1, totalSteps: 3 };
  const cleanup = providerManagedStep.render(container, ctx, actions);
  return { win, container, ctx, cleanup };
}

const text = (node: Element | null | undefined) => node?.textContent?.trim() ?? '';
const visible = (node: Element | null) => Boolean(node) && !node!.closest('[hidden], .hidden');

test('Run with Minnow offers one recommended model, its download size, and no status before work starts', async () => {
  const state = setup();
  try {
    await flush();
    assert.equal(text(state.container.querySelector('h2')), 'Run with Minnow');
    const cards = state.container.querySelectorAll('.mn-onboarding-recommend-card');
    assert.equal(cards.length, 1);
    assert.match(text(cards[0]), /Recommended-14B/);
    const download = cards[0].querySelector('button');
    assert.equal(text(download), 'Download and start (15.1 GB)');
    assert.equal(visible(state.container.querySelector('.mn-onboarding-status')), false);
    const more = state.container.querySelector('details.mn-onboarding-managed-picker');
    assert.ok(more, 'expected a disclosure for other models');
    assert.equal(text(more!.querySelector('summary')), 'Choose a different model');
    assert.equal((more as HTMLDetailsElement).open, false);
    assert.ok(listOptions.length > 0 && listOptions.every((options) => options.fitOnly === true),
      'only models that fit are listed');
    assert.deepEqual([...more!.querySelectorAll('.mn-onboarding-model-row__name')].map(text),
      ['Recommended-14B', 'Smaller-7B']);
  } finally { if (state.cleanup) state.cleanup(); state.win.close(); }
});

test('choosing a different model updates the card, and the status appears once the download starts', async () => {
  const state = setup();
  try {
    await flush();
    const rows = [...state.container.querySelectorAll<HTMLButtonElement>('details .mn-onboarding-model-row')];
    rows.find((row) => /Smaller-7B/.test(text(row)))!.click();
    await flush();
    const card = state.container.querySelector('.mn-onboarding-recommend-card')!;
    assert.match(text(card), /Smaller-7B/);
    const download = card.querySelector<HTMLButtonElement>('button')!;
    assert.equal(text(download), 'Download and start (4.7 GB)');
    download.click();
    await flush();
    assert.equal(started, smaller);
    const pill = state.container.querySelector('.mn-onboarding-status');
    assert.equal(visible(pill), true);
    assert.equal(text(pill), 'Working…');
    finishSetup({ ok: true, providerId: 'llama-cpp-local', modelId: 'Smaller-7B' });
    await flush();
    assert.equal(text(state.container.querySelector('.mn-onboarding-status')), 'Running');
  } finally { if (state.cleanup) state.cleanup(); state.win.close(); }
});

test('without the local server, setup explains that downloading needs it', () => {
  const state = setup(false);
  try {
    assert.equal(text(state.container.querySelector('.mn-onboarding-notice')),
      'Downloading a model needs Minnow’s local server. Choose another option, or set up later.');
  } finally { if (state.cleanup) state.cleanup(); state.win.close(); }
});
