/**
 * Read aloud in the chat: the speaker button on each reply, the Reading pill
 * that stops playback from anywhere, and reading finished replies when
 * "Read replies automatically" is on.
 */

import { markPreviewOccluder, unmarkPreviewOccluder } from './preview-occlusion';
import { iconHtml } from './icon';
import { extractSpeechText } from './voice-speech-text.ts';
import { getVoiceSettingsSync, loadVoiceSettings, saveVoiceSettings } from '../voice/config';
import { getReading, onReadingChange, speak, stopSpeaking, type ReadingState } from '../voice/output';
import { reportVoiceProblem } from '../voice/feedback';
import { warmVoiceEngine } from '../voice/input';

export { extractSpeechText } from './voice-speech-text.ts';

/** The speaker button that started the current reading. */
let activeButton: HTMLButtonElement | null = null;

function setButtonState(btn: HTMLButtonElement, state: 'idle' | 'loading' | 'playing'): void {
  btn.classList.toggle('voice-play-btn--loading', state === 'loading');
  btn.classList.toggle('voice-play-btn--playing', state === 'playing');
  btn.setAttribute('aria-pressed', state === 'idle' ? 'false' : 'true');
  const label = state === 'idle' ? 'Read aloud' : 'Stop reading';
  btn.setAttribute('aria-label', label);
  btn.title = label;
  btn.innerHTML = iconHtml(state === 'idle' ? 'speaker' : 'stop');
}

/** Read `text` aloud from a reply's speaker button, or stop it when it is already reading. */
export function playAssistantText(text: string, button?: HTMLButtonElement): void {
  if (button && activeButton === button) {
    stopSpeaking();
    return;
  }
  const plain = extractSpeechText(text);
  if (!plain) return;
  const handle = speak(plain, {
    label: 'Reading reply',
    onStart: () => { if (button && activeButton === button) setButtonState(button, 'playing'); },
    onError: (error) => reportVoiceProblem(error, () => playAssistantText(text, button)),
  });
  if (button) {
    activeButton = button;
    setButtonState(button, 'loading');
  }
  void handle.done.then(() => {
    if (button && activeButton === button) {
      activeButton = null;
      setButtonState(button, 'idle');
    }
  });
}

/** Attach a read-aloud button to a finished assistant reply. */
export function attachVoicePlayButton(wrap: HTMLElement, text: string): void {
  if (wrap.dataset.streaming === 'true') return;
  if (wrap.querySelector('.voice-play-btn')) return;
  if (!extractSpeechText(text)) return;
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'voice-play-btn message-actions__trigger';
  setButtonState(btn, 'idle');
  btn.addEventListener('pointerenter', warmVoiceEngine, { once: true });
  btn.addEventListener('click', (event) => {
    event.stopPropagation();
    playAssistantText(text, btn);
  });
  wrap.classList.add('msg--has-actions');
  wrap.append(btn);
}

/** Read a reply that just finished, when the settings ask for it. */
export function autoReadReply(text: string): void {
  const settings = getVoiceSettingsSync();
  if (!settings.readAloud.enabled || !settings.readAloud.autoRead) return;
  const plain = extractSpeechText(text);
  if (!plain) return;
  speak(plain, {
    label: 'Reading reply',
    onError: (error) => reportVoiceProblem(error),
  });
}

// ── Reading pill ────────────────────────────────────────────────────────────

const SPEEDS = [0.8, 1, 1.2, 1.5];
let pill: HTMLElement | null = null;

function formatSpeed(speed: number): string {
  return `${Number.isInteger(speed) ? speed.toFixed(1) : String(speed)}×`;
}

function ensurePill(): HTMLElement {
  if (pill?.isConnected) return pill;
  pill = document.createElement('div');
  pill.className = 'voice-reading-pill';
  pill.setAttribute('role', 'status');
  pill.innerHTML =
    '<span class="voice-reading-pill__bars" aria-hidden="true"><span></span><span></span><span></span></span>' +
    '<span class="voice-reading-pill__label"></span>' +
    '<button type="button" class="voice-reading-pill__speed" aria-label="Reading speed"></button>' +
    `<button type="button" class="voice-reading-pill__stop" aria-label="Stop reading" title="Stop reading">${iconHtml('stop')}</button>`;
  pill.querySelector('.voice-reading-pill__stop')!.addEventListener('click', () => stopSpeaking());
  pill.querySelector('.voice-reading-pill__speed')!.addEventListener('click', () => {
    const current = getVoiceSettingsSync().readAloud.speed;
    const next = SPEEDS[(SPEEDS.findIndex((s) => Math.abs(s - current) < 0.01) + 1) % SPEEDS.length] ?? 1;
    renderSpeed(next);
    // Takes effect from the next reading: audio already made keeps its pace.
    void saveVoiceSettings({ readAloud: { speed: next } });
  });
  document.body.append(pill);
  return pill;
}

function renderSpeed(speed: number): void {
  const button = pill?.querySelector<HTMLButtonElement>('.voice-reading-pill__speed');
  if (!button) return;
  button.textContent = formatSpeed(speed);
  button.title = `Reading speed ${formatSpeed(speed)}. Click to change.`;
}

function renderPill(state: ReadingState | null): void {
  if (!state) {
    if (pill) {
      pill.classList.remove('voice-reading-pill--visible');
      // It fades out in place: keep its buttons out of reach and unheard meanwhile.
      pill.inert = true;
      pill.setAttribute('aria-hidden', 'true');
      unmarkPreviewOccluder(pill);
    }
    return;
  }
  const el = ensurePill();
  el.querySelector('.voice-reading-pill__label')!.textContent =
    state.source === 'system' ? `${state.label} · system voice` : state.label;
  renderSpeed(getVoiceSettingsSync().readAloud.speed);
  el.classList.add('voice-reading-pill--visible');
  el.inert = false;
  el.removeAttribute('aria-hidden');
  // It floats over the page, so a native preview under it pauses where they overlap.
  markPreviewOccluder(el, 'notification');
}

function onKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || !getReading() || event.defaultPrevented) return;
  const target = event.target instanceof Element ? event.target : null;
  // Escape in another field or a dialog belongs to it. The chat composer is usually
  // focused, and its own Escape uses (suggestions, expand) prevent default when they act.
  const inComposer = Boolean(target?.closest('.input-bar, .input-bar-composer'));
  if (!inComposer && target?.closest('input, textarea, select, [contenteditable="true"], dialog, [role="dialog"]')) return;
  stopSpeaking();
}

let initialized = false;

/** Boot: load the voice settings and mount the Reading pill. */
export async function initVoiceStatus(): Promise<void> {
  if (initialized) return;
  initialized = true;
  onReadingChange(renderPill);
  document.addEventListener('keydown', onKeydown);
  await loadVoiceSettings().catch(() => undefined);
}
