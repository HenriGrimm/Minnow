/**
 * The Reading pill: shown while a reply is read aloud, and Esc stops reading
 * from the page or the chat composer, but not from another field or a dialog.
 */

import assert from 'node:assert/strict';
import { beforeEach, mock, test } from 'node:test';
import { Window } from 'happy-dom';

type Reading = { id: string; label: string; source: 'device' | 'system' | 'provider' };

const settings = { readAloud: { speed: 1 } };
let reading: Reading | null = null;
let listener: ((state: Reading | null) => void) | null = null;
let stops = 0;

mock.module('../../src/voice/config.ts', {
  namedExports: {
    loadVoiceSettings: async () => settings,
    getVoiceSettingsSync: () => settings,
    saveVoiceSettings: async () => settings,
  },
});
mock.module('../../src/voice/output.ts', {
  namedExports: {
    speak: () => undefined,
    stopSpeaking: () => { stops++; setReading(null); },
    getReading: () => reading,
    onReadingChange: (fn: (state: Reading | null) => void) => { listener = fn; return () => undefined; },
  },
});
mock.module('../../src/voice/input.ts', { namedExports: { warmVoiceEngine: () => assert.fail('unexpected voice warmup') } });
mock.module('../../src/voice/feedback.ts', { namedExports: { reportVoiceProblem: () => undefined } });

function setReading(next: Reading | null): void {
  reading = next;
  listener?.(next);
}

const domWindow = new Window();
Object.assign(globalThis, {
  window: domWindow,
  document: domWindow.document,
  HTMLElement: domWindow.HTMLElement,
  Element: domWindow.Element,
  Node: domWindow.Node,
  Event: domWindow.Event,
  KeyboardEvent: domWindow.KeyboardEvent,
});

const { attachVoicePlayButton, initVoiceStatus } = await import('../../src/ui/voice-controls.ts');
await initVoiceStatus();

function pressEscape(target: EventTarget): void {
  target.dispatchEvent(new domWindow.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }) as unknown as Event);
}

function pillVisible(): boolean {
  return Boolean(document.querySelector('.voice-reading-pill')?.classList.contains('voice-reading-pill--visible'));
}

beforeEach(() => {
  document.body.innerHTML = `
    <div class="input-bar"><textarea id="msgInput"></textarea></div>
    <input id="rename" />
    <div role="dialog"><button id="inDialog">OK</button></div>`;
  stops = 0;
  setReading({ id: 'r1', label: 'Reading', source: 'device' });
});

test('passing over a reply does not load local voice models', () => {
  const wrap = document.createElement('div');
  attachVoicePlayButton(wrap, 'Hello');
  wrap.querySelector('button')!.dispatchEvent(new Event('pointerenter'));
});

test('the pill shows while reading and hides when it ends, out of reach of screen readers', () => {
  const pill = document.querySelector('.voice-reading-pill') as HTMLElement;
  assert.equal(pillVisible(), true);
  assert.equal(pill.getAttribute('aria-hidden'), null);
  setReading(null);
  assert.equal(pillVisible(), false);
  assert.equal(pill.getAttribute('aria-hidden'), 'true');
  assert.equal(pill.inert, true);
});

test('Esc stops reading from the page and from the chat composer', () => {
  pressEscape(document.body);
  assert.equal(stops, 1);
  setReading({ id: 'r2', label: 'Reading', source: 'device' });
  pressEscape(document.getElementById('msgInput')!);
  assert.equal(stops, 2);
  assert.equal(pillVisible(), false);
});

test('Esc in another field or a dialog is left to it', () => {
  pressEscape(document.getElementById('rename')!);
  pressEscape(document.getElementById('inDialog')!);
  assert.equal(stops, 0);
  assert.equal(pillVisible(), true);
});

test('Esc on the document itself does not throw', () => {
  pressEscape(document);
  assert.equal(stops, 1);
});
