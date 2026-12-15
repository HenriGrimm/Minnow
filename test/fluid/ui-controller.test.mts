import '../tools/install-dom-before-imports.mts';
import { CHAT, fakeEngine, flush, installFluidGlobals, mountComposer, previewChoice } from './ui-fixtures.mts';
installFluidGlobals();

import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import type { FluidControllerDeps } from '../../src/fluid/ui/controller.ts';
import {
  fluidRecordingStateForTests,
  pressFluid,
  resetFluidControllerForTests,
  setFluidControllerDepsForTests,
} from '../../src/fluid/ui/controller.ts';
import { FLUID_CHOICE_STORAGE_KEY, readFluidChoice, saveFluidChoice } from '../../src/fluid/ui/choice-store.ts';
import {
  fluidStagedCount,
  fluidStagedTokens,
  isFluidRecording,
  runFluidPrimaryAction,
  syncFluidComposer,
} from '../../src/fluid/ui/hooks.ts';
import { initFluidComposerButton } from '../../src/fluid/ui/button.ts';

type Fake = ReturnType<typeof fakeEngine>;
let fake: Fake;
let toasts: string[];
let submits: number;
let vision: boolean;
let reducedMotion: boolean;

function useEngine(next: Fake, overrides: Partial<FluidControllerDeps> = {}): void {
  fake = next;
  setFluidControllerDepsForTests({
    loadEngine: async () => next.engine,
    activeChatId: () => CHAT,
    prepareChat: async () => {},
    vision: () => vision,
    destination: () => ({ local: true, label: 'Stays on this machine' }),
    toast: (message) => { toasts.push(message); },
    composerChanged: () => {},
    submit: () => { submits++; },
    bridge: () => undefined,
    reducedMotion: () => reducedMotion,
    openModelPicker: () => {},
    ...overrides,
  });
}

beforeEach(() => {
  mountComposer();
  initFluidComposerButton();
  localStorage.removeItem(FLUID_CHOICE_STORAGE_KEY);
  toasts = [];
  submits = 0;
  vision = true;
  reducedMotion = false;
  useEngine(fakeEngine());
});

afterEach(() => {
  resetFluidControllerForTests();
  setFluidControllerDepsForTests(null);
  Reflect.deleteProperty(document, 'startViewTransition');
  document.querySelectorAll('.fluid-pop').forEach((node) => node.remove());
});

async function startRecording(): Promise<void> {
  saveFluidChoice(CHAT, previewChoice());
  await pressFluid(CHAT);
  await flush();
  assert.ok(isFluidRecording(CHAT), 'recording started');
}

test('the first press opens the popover; later presses record the remembered source', async () => {
  await pressFluid(CHAT);
  assert.ok(document.querySelector('.fluid-pop'), 'popover is open');
  assert.equal(fake.calls.start.length, 0);
  await flush();
  const tile = document.querySelector<HTMLElement>('.fluid-src[aria-checked="true"]');
  assert.equal(tile?.textContent?.includes('Preview'), true);
  const go = document.querySelector<HTMLButtonElement>('.fluid-pop__go')!;
  assert.equal(go.disabled, false);
  go.click();
  await flush();
  assert.ok(!document.querySelector('.fluid-pop'), 'popover closed on Record');
  assert.equal(fake.calls.start.length, 1);
  assert.deepEqual(fake.calls.start[0]!.source, { kind: 'preview', instanceId: 'i1', tabId: 't1' });
  assert.equal(readFluidChoice(CHAT)?.label, 'Preview');
  assert.ok(document.querySelector('.fluid-tray .fluid-strip'), 'live strip shows');
  assert.equal(document.getElementById('btnComposerFluid')?.dataset.state, 'recording');

  await pressFluid(CHAT);
  await flush();
  assert.equal(fake.session().calls.stop, 1);
  assert.ok(document.querySelector('.fluid-tray .fluid-card'), 'clip card staged');
  assert.ok(!document.querySelector('.fluid-tray .fluid-strip'));
  assert.equal(fluidStagedCount(CHAT), 1);

  await pressFluid(CHAT);
  await flush();
  assert.ok(!document.querySelector('.fluid-pop'), 'no popover the second time');
  assert.equal(fake.calls.start.length, 2);
});

test('right-click (reopen) shows the popover even with a remembered source', async () => {
  saveFluidChoice(CHAT, previewChoice());
  await pressFluid(CHAT, { reopen: true });
  assert.ok(document.querySelector('.fluid-pop'));
  assert.equal(fake.calls.start.length, 0);
});

test('Esc in the composer stops into the card and never discards', async () => {
  await startRecording();
  const input = document.getElementById('msgInput')!;
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  await flush();
  const session = fake.session();
  assert.equal(session.calls.stop, 1);
  assert.equal(session.calls.discard, 0);
  assert.deepEqual(fake.calls.discard, []);
  assert.ok(document.querySelector('.fluid-card'));
  assert.equal(fluidRecordingStateForTests(), null);
});

test('the pill and global shortcut commands stop, pause and discard', async () => {
  await startRecording();
  const session = fake.session();
  session.command('pause');
  session.command('resume');
  assert.equal(session.calls.pause, 1);
  assert.equal(session.calls.resume, 1);
  session.command('discard');
  await flush();
  assert.equal(session.calls.discard, 1);
  assert.equal(fluidStagedCount(CHAT), 0);
  assert.ok(!document.querySelector('.fluid-card'));
});

test('a remembered window that closed reopens the popover with a note', async () => {
  saveFluidChoice(CHAT, previewChoice({ source: { kind: 'window', id: 'window:9', name: 'Notes' }, label: 'Notes' }));
  await pressFluid(CHAT);
  await flush();
  assert.equal(fake.calls.start.length, 0);
  assert.match(document.querySelector('.fluid-pop__note')?.textContent ?? '', /Notes is closed/);
});

test('a window whose id changed is found again by its title', async () => {
  saveFluidChoice(CHAT, previewChoice({ source: { kind: 'window', id: 'window:9', name: 'Figma' }, label: 'Figma' }));
  await pressFluid(CHAT);
  await flush();
  assert.equal(fake.calls.start.length, 1);
  assert.deepEqual(fake.calls.start[0]!.source, { kind: 'window', id: 'window:1', name: 'Figma' });
  assert.ok(!document.querySelector('.fluid-pop'));
});

test('a text-only model gets a warning, a dimmed film and a words-only estimate', async () => {
  vision = false;
  await startRecording();
  await pressFluid(CHAT);
  await flush();
  const warn = document.querySelector<HTMLElement>('.fluid-card__warn')!;
  assert.equal(warn.hidden, false);
  assert.match(warn.textContent ?? '', /can't see images/);
  assert.ok(document.querySelector('.fluid-film.is-dim'));
  assert.equal(document.querySelectorAll('.fluid-frame').length, 4, 'the film still shows what a vision model would get');
  assert.equal(fluidStagedTokens(CHAT), 40);

  vision = true;
  syncFluidComposer();
  assert.equal(warn.hidden, true);
  assert.ok(!document.querySelector('.fluid-film.is-dim'));
  assert.ok(fluidStagedTokens(CHAT) > 40);
});

test('reduced motion draws no waveform and skips the morph', async () => {
  reducedMotion = true;
  let transitions = 0;
  Object.defineProperty(document, 'startViewTransition', {
    configurable: true,
    value: (update: () => void) => { transitions++; update(); return { finished: Promise.resolve() }; },
  });
  await startRecording();
  assert.ok(!document.querySelector('.fluid-tl__wave'), 'no canvas');
  assert.ok(document.querySelector('.fluid-tl__line'), 'a still line instead');
  fake.session().emit({ pips: [{ t: 1500, reasons: ['click'] }] });
  await pressFluid(CHAT);
  await flush();
  assert.equal(transitions, 0);
  assert.ok(document.querySelector('.fluid-card'));
});

test('with motion allowed the pips morph into the filmstrip', async () => {
  let transitions = 0;
  Object.defineProperty(document, 'startViewTransition', {
    configurable: true,
    value: (update: () => void) => { transitions++; update(); return { finished: Promise.resolve() }; },
  });
  await startRecording();
  assert.ok(document.querySelector('.fluid-tl__wave'), 'waveform canvas while recording');
  fake.session().emit({ pips: [{ t: 0, reasons: ['start'] }, { t: 1500, reasons: ['click', 'speech'] }] });
  assert.ok(document.querySelector('.fluid-pip.is-merged'));
  await pressFluid(CHAT);
  await flush();
  assert.equal(transitions, 1);
  assert.ok(document.querySelector('.fluid-card'));
});

test('while recording Send stops and sends, the mic is off, and it comes back after', async () => {
  await startRecording();
  const send = document.getElementById('sendBtn')!;
  const mic = document.getElementById('btnComposerMic') as HTMLButtonElement;
  assert.equal(send.getAttribute('aria-label'), 'Stop and send');
  assert.equal(mic.disabled, true);
  assert.equal(runFluidPrimaryAction(CHAT), true);
  await flush();
  assert.equal(fake.session().calls.stop, 1);
  assert.equal(submits, 1, 'sends once the clip is staged');
  assert.equal(fluidStagedCount(CHAT), 1);
  assert.equal(mic.disabled, false);
  assert.equal(send.dataset.fluid, undefined);
  assert.equal(runFluidPrimaryAction(CHAT), false, 'not recording any more');
});

test('reaching the length limit stops into the card', async () => {
  await startRecording();
  fake.session().emit({ elapsedMs: 120_000, maxMs: 120_000 });
  await flush();
  assert.equal(fake.session().calls.stop, 1);
  assert.ok(document.querySelector('.fluid-card'));
});

test('card edits re-plan at once; removing the card discards the clip', async () => {
  await startRecording();
  await pressFluid(CHAT);
  await flush();
  const before = fluidStagedTokens(CHAT);
  document.querySelector<HTMLButtonElement>('.fluid-frame__x')!.click();
  await flush();
  assert.equal(document.querySelectorAll('.fluid-frame').length, 3);
  assert.ok(fluidStagedTokens(CHAT) < before);
  document.querySelector<HTMLButtonElement>('.fluid-seg button[data-detail="glance"]')!.click();
  assert.equal(readFluidChoice(CHAT)?.quality, 'glance');
  document.querySelector<HTMLButtonElement>('.fluid-card__x')!.click();
  await flush();
  assert.equal(fluidStagedCount(CHAT), 0);
  assert.equal(fake.calls.discard.length, 1);
});

test('a message carries at most three clips', async () => {
  for (let i = 0; i < 3; i++) {
    await startRecording();
    await pressFluid(CHAT);
    await flush();
  }
  assert.equal(fluidStagedCount(CHAT), 3);
  await pressFluid(CHAT);
  assert.equal(fake.calls.start.length, 3);
  assert.match(toasts.at(-1) ?? '', /3 recordings/);
});
