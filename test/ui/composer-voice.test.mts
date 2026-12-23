/**
 * Composer mic: a press opens one listen session, words stream into the
 * composer, and Stop keeps them. Mod+Shift+D holds to talk or taps to toggle.
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, mock, test } from 'node:test';
import { Window } from 'happy-dom';

type ListenOptions = {
  purpose: string;
  onPartial?: (utterance: number, text: string) => void;
  onFinal?: (final: { utterance: number; text: string; t0: number; t1: number }) => void;
  onError?: (error: { code: string; message: string }) => void;
  onState?: (state: { engine: 'downloading' | 'loading' | 'ready'; progress: number }) => void;
};

class FakeListen {
  static all: FakeListen[] = [];
  stopped = false;
  cancelled = false;
  failure = null;
  constructor(readonly options: ListenOptions) {
    FakeListen.all.push(this);
  }
  start() { return Promise.resolve(); }
  stop() {
    this.stopped = true;
    return Promise.resolve('');
  }
  cancel() { this.cancelled = true; }
}

class FakeFailure extends Error {
  constructor(readonly detail: { code: string; message: string }) { super(detail.message); }
}

const settings = { dictation: { enabled: true, stopOnPause: false, pauseSeconds: 2 }, audio: {} };
const problems: { code: string }[] = [];
let spoken = 0;

mock.module('../../src/voice/input.ts', {
  namedExports: { ListenSession: FakeListen, ListenFailure: FakeFailure, warmVoiceEngine: () => assert.fail('unexpected voice warmup') },
});
mock.module('../../src/voice/config.ts', {
  namedExports: {
    loadVoiceSettings: async () => settings,
    getVoiceSettingsSync: () => settings,
    onVoiceSettingsChange: () => () => undefined,
    saveVoiceSettings: async () => settings,
    resetVoiceSettingsCache: () => undefined,
  },
});
mock.module('../../src/voice/output.ts', {
  namedExports: {
    stopSpeaking: () => { spoken++; },
    speak: () => undefined,
    getReading: () => null,
    onReadingChange: () => () => undefined,
    isSpeaking: () => false,
  },
});
mock.module('../../src/voice/feedback.ts', { namedExports: { reportVoiceProblem: (problem: { code: string }) => problems.push(problem) } });
mock.module('../../src/fluid/ui/button.ts', { namedExports: { initFluidComposerButton: () => undefined } });

// One window for the file: the mic binds its shortcut listeners once.
const domWindow = new Window();

function setupDom(): HTMLTextAreaElement {
  const window = domWindow;
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    HTMLButtonElement: window.HTMLButtonElement,
    HTMLTextAreaElement: window.HTMLTextAreaElement,
    Node: window.Node,
    Event: window.Event,
    KeyboardEvent: window.KeyboardEvent,
  });
  Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
  Object.defineProperty(globalThis, 'navigator', {
    value: { platform: 'Win32', userAgent: 'test', language: 'en-GB', mediaDevices: { getUserMedia: async () => ({}) } },
    configurable: true,
  });
  document.body.innerHTML = '<div id="composerInsetActions"></div><textarea id="msgInput"></textarea>';
  return document.getElementById('msgInput') as HTMLTextAreaElement;
}

const { registerComposerSurface } = await import('../../src/ui/composer-surface.ts');
const voice = await import('../../src/ui/composer-voice.ts');

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

let input: HTMLTextAreaElement;
let unregister: () => void = () => undefined;

beforeEach(() => {
  FakeListen.all = [];
  problems.length = 0;
  settings.dictation.enabled = true;
  input = setupDom();
  unregister = registerComposerSurface('code', { inputEl: input, sendBtnEl: null });
  voice.initComposerVoice();
});

afterEach(async () => {
  voice.cancelRecording();
  unregister();
  document.body.innerHTML = '';
});

function mic(): HTMLButtonElement {
  return document.getElementById('btnComposerMic') as HTMLButtonElement;
}

test('the shortcut is Mod+Shift+D on any layout, and nothing near it', () => {
  const key = (k: Partial<KeyboardEvent>) => voice.isDictationShortcut({ key: 'd', code: 'KeyD', ctrlKey: false, metaKey: false, altKey: false, shiftKey: true, ...k });
  assert.equal(key({ ctrlKey: true }), true);
  assert.equal(key({ metaKey: true }), true);
  assert.equal(key({ ctrlKey: true, key: 'в' }), true, 'the physical D key on another layout');
  assert.equal(key({ ctrlKey: true, altKey: true }), false);
  assert.equal(key({ ctrlKey: true, metaKey: true }), false);
  assert.equal(key({ ctrlKey: true, shiftKey: false }), false);
  assert.equal(key({}), false);
  assert.equal(voice.shortcutLabel(), 'Ctrl+Shift+D');
});

test('a click dictates into the composer and a second click keeps the words', async () => {
  mic().dispatchEvent(new Event('pointerenter'));
  assert.equal(FakeListen.all.length, 0);
  input.value = 'Fix ';
  input.setSelectionRange(4, 4);
  mic().click();
  await settle();
  assert.equal(FakeListen.all.length, 1);
  const session = FakeListen.all[0]!;
  assert.equal(session.options.purpose, 'dictation');
  assert.equal(voice.getMicState(), 'recording');
  assert.equal(mic().getAttribute('aria-pressed'), 'true');
  assert.ok(spoken > 0, 'starting dictation stops anything being read aloud');

  session.options.onPartial?.(0, 'the login');
  assert.match(input.value, /^Fix the login/);
  session.options.onFinal?.({ utterance: 0, text: 'the login page', t0: 0, t1: 900 });
  assert.match(input.value, /^Fix the login page/);

  mic().click();
  assert.equal(session.stopped, true);
  await settle();
  assert.equal(voice.getMicState(), 'idle');
  assert.match(input.value, /^Fix the login page/);
  assert.deepEqual(problems, []);
});

test('sending while dictating leaves the sent words out of the next message', async () => {
  mic().click();
  await settle();
  const session = FakeListen.all[0]!;
  session.options.onFinal?.({ utterance: 0, text: 'Nice.', t0: 0, t1: 500 });
  session.options.onPartial?.(1, 'Um, what do we need in this project?');
  assert.equal(input.value, 'Nice. Um, what do we need in this project?');

  // Send clears the composer; the mic is still on.
  input.value = '';
  input.dispatchEvent(new Event('input', { bubbles: true }));
  session.options.onPartial?.(1, 'Um, what do we need in this project? Um');
  assert.equal(input.value, 'Um');
  session.options.onFinal?.({ utterance: 1, text: 'Um, what do we need in this project? Um, okay.', t0: 500, t1: 3000 });
  session.options.onFinal?.({ utterance: 2, text: 'What about tests?', t0: 3200, t1: 4000 });
  assert.equal(input.value, 'Um, okay. What about tests?');
  assert.equal(voice.getMicState(), 'recording');
});

test('the model getting ready shows on the mic while it keeps listening', async () => {
  mic().click();
  await settle();
  FakeListen.all[0]!.options.onState?.({ engine: 'downloading', progress: 0.42 });
  assert.ok(mic().classList.contains('composer-mic-btn--warming'));
  assert.match(mic().title, /42%\. Keep talking/);
  FakeListen.all[0]!.options.onState?.({ engine: 'ready', progress: 1 });
  assert.ok(!mic().classList.contains('composer-mic-btn--warming'));
});

test('an error is reported and the mic goes idle', async () => {
  mic().click();
  await settle();
  FakeListen.all[0]!.options.onError?.({ code: 'engine-failed', message: 'It stopped' });
  await settle();
  assert.equal(voice.getMicState(), 'idle');
  assert.deepEqual(problems.map((p) => p.code), ['engine-failed']);
});

test('a read-only composer never opens the microphone', async () => {
  input.readOnly = true;
  mic().click();
  await settle();
  assert.equal(FakeListen.all.length, 0);
  assert.equal(voice.getMicState(), 'idle');
});

test('dictation turned off hides the mic and ignores the shortcut', async () => {
  settings.dictation.enabled = false;
  voice.initComposerVoice();
  assert.equal(mic().hidden, true);
  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'D', code: 'KeyD', ctrlKey: true, shiftKey: true }));
  await settle();
  assert.equal(FakeListen.all.length, 0);
});

test('holding the shortcut talks until it is let go; a tap toggles', async (t) => {
  let now = 1000;
  t.mock.method(performance, 'now', () => now);
  const down = () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'D', code: 'KeyD', ctrlKey: true, shiftKey: true }));
  const up = () => window.dispatchEvent(new KeyboardEvent('keyup', { key: 'D', code: 'KeyD', ctrlKey: true, shiftKey: true }));

  down();
  await settle();
  assert.equal(voice.getMicState(), 'recording');
  now += 800;
  up();
  assert.equal(FakeListen.all[0]!.stopped, true, 'held: letting go stops');
  await settle();

  down();
  await settle();
  now += 100;
  up();
  assert.equal(FakeListen.all[1]!.stopped, false, 'tapped: it stays on');
  assert.equal(voice.getMicState(), 'recording');
  down();
  assert.equal(FakeListen.all[1]!.stopped, true, 'the next press stops it');
  up();
  await settle();
  assert.equal(voice.getMicState(), 'idle');
});
