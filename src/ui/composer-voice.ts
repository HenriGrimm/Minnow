/**
 * The composer mic: dictation into the active composer.
 *
 * A press opens the microphone and the voice socket at once; words appear as
 * they are spoken and settle when each pause ends an utterance. Nothing is
 * checked first: if the model is still downloading or loading, the audio is
 * held on the server and transcribed when it is ready, and the mic's tooltip
 * says how far along it is.
 *
 * Mod+Shift+D: hold to talk, tap to toggle. (Ctrl+Shift+Space switches input
 * methods on Windows and Linux.)
 */

import { getActiveComposerSurface } from './composer-surface';
import { autoResize } from './input';
import { iconHtml } from './icon';
import { initFluidComposerButton } from '../fluid/ui/button';
import { DictationRange } from '../voice/dictation-range';
import { loadVoiceSettings, getVoiceSettingsSync, onVoiceSettingsChange } from '../voice/config';
import { ListenFailure, ListenSession, warmVoiceEngine, type ListenError } from '../voice/input';
import { stopSpeaking } from '../voice/output';
import { reportVoiceProblem } from '../voice/feedback';

export type MicState = 'idle' | 'starting' | 'recording' | 'transcribing';

const MIC_BUTTON_IDS = ['btnComposerMic', 'btnChatAppMic', 'btnDesktopMic'] as const;

const MIC_BUTTON_MARKUP =
  '<span class="composer-mic-btn__ring" aria-hidden="true"></span>' +
  '<span class="composer-mic-btn__bars" aria-hidden="true">' +
  '<span></span><span></span><span></span>' +
  '</span>' +
  iconHtml('mic', { className: 'composer-mic-btn__icon' }) +
  '<span class="composer-mic-btn__spinner" aria-hidden="true"></span>';

/** Level above which the mic counts as hearing speech. */
const SPEECH_LEVEL = 0.08;
/** A key held at least this long is push-to-talk; shorter is a toggle. */
const HOLD_MS = 350;
const WARM_EVERY_MS = 5 * 60_000;

let micState: MicState = 'idle';
let session: ListenSession | null = null;
/** The session that already reported an error, so its stop says nothing more. */
let failedSession: ListenSession | null = null;
let range: DictationRange | null = null;
let dictationInput: HTMLTextAreaElement | null = null;
let warming: { phase: 'downloading' | 'loading'; progress: number } | null = null;
let lastSpeechAt = 0;
let heardSpeech = false;
let pauseTimer: ReturnType<typeof setInterval> | null = null;
let detecting = false;
let errorFlashTimer: ReturnType<typeof setTimeout> | null = null;
let lastWarmAt = 0;
let shortcutDownAt = 0;
let shortcutStartedSession = false;

export function shortcutLabel(): string {
  const mac = typeof navigator !== 'undefined' && /mac/i.test(navigator.platform || navigator.userAgent);
  return mac ? '⌘⇧D' : 'Ctrl+Shift+D';
}

// ── Buttons ─────────────────────────────────────────────────────────────────

function eachMicButton(fn: (btn: HTMLElement) => void): void {
  for (const id of MIC_BUTTON_IDS) {
    const btn = document.getElementById(id);
    if (btn) fn(btn);
  }
}

function micLabel(): string {
  switch (micState) {
    case 'recording':
      if (warming?.phase === 'downloading') {
        return `Getting dictation ready… ${Math.round(warming.progress * 100)}%. Keep talking.`;
      }
      if (warming?.phase === 'loading') return 'Getting dictation ready… Keep talking.';
      return `Listening. Click or press ${shortcutLabel()} to stop`;
    case 'transcribing':
      return 'Finishing';
    case 'starting':
      return 'Opening the microphone';
    default:
      return `Dictate (${shortcutLabel()})`;
  }
}

function renderButtons(): void {
  const label = micLabel();
  // Dictation turned off in Settings → Voice hides the mic (not mid-session).
  const hidden = micState === 'idle' && !getVoiceSettingsSync().dictation.enabled;
  eachMicButton((btn) => {
    btn.hidden = hidden;
    btn.classList.toggle('composer-mic-btn--recording', micState === 'recording');
    btn.classList.toggle('composer-mic-btn--warming', micState === 'recording' && warming !== null);
    btn.classList.toggle('composer-mic-btn--busy', micState === 'transcribing' || micState === 'starting');
    btn.setAttribute('aria-busy', micState === 'transcribing' || micState === 'starting' ? 'true' : 'false');
    btn.setAttribute('aria-pressed', micState === 'recording' ? 'true' : 'false');
    btn.setAttribute('aria-label', label);
    btn.title = label;
    if (micState !== 'recording') btn.style.removeProperty('--mic-level');
  });
}

function setMicState(state: MicState): void {
  micState = state;
  if (state !== 'recording') {
    setDetecting(false);
    warming = null;
  }
  if (state === 'idle') dictationInput?.classList.remove('composer-dictating');
  renderButtons();
}

function setDetecting(active: boolean): void {
  if (detecting === active) return;
  detecting = active;
  eachMicButton((btn) => btn.classList.toggle('composer-mic-btn--detecting', active));
}

function flashError(): void {
  if (errorFlashTimer) clearTimeout(errorFlashTimer);
  eachMicButton((btn) => btn.classList.add('composer-mic-btn--error'));
  errorFlashTimer = setTimeout(() => {
    errorFlashTimer = null;
    eachMicButton((btn) => btn.classList.remove('composer-mic-btn--error'));
  }, 2_500);
}

// ── Composer text ───────────────────────────────────────────────────────────

/**
 * Apply a change to the dictated text and write it into the composer. A field
 * changed since the last write (the message was sent, the user typed) is taken
 * up as it is first, so a sent message never comes back.
 */
function updateDictation(change: (range: DictationRange) => void): void {
  if (!range) return;
  const input = dictationInput;
  const writable = Boolean(input && input.isConnected && !input.disabled && !input.readOnly);
  if (writable) range.sync(input!);
  change(range);
  if (!writable || !range.render(input!)) return;
  input!.dispatchEvent(new Event('input', { bubbles: true }));
  autoResize(input!);
}

// ── Listening ───────────────────────────────────────────────────────────────

function onLevel(level: number): void {
  if (micState !== 'recording') return;
  const speaking = level > SPEECH_LEVEL;
  if (speaking) {
    lastSpeechAt = performance.now();
    heardSpeech = true;
  }
  setDetecting(speaking);
  const value = level.toFixed(3);
  eachMicButton((btn) => btn.style.setProperty('--mic-level', value));
}

function armPauseStop(): void {
  clearPauseStop();
  const settings = getVoiceSettingsSync();
  if (!settings.dictation.stopOnPause) return;
  const pauseMs = settings.dictation.pauseSeconds * 1000;
  pauseTimer = setInterval(() => {
    if (micState !== 'recording' || !heardSpeech || warming) return;
    if (performance.now() - lastSpeechAt >= pauseMs) stopRecording();
  }, 200);
}

function clearPauseStop(): void {
  if (pauseTimer) clearInterval(pauseTimer);
  pauseTimer = null;
}

async function startRecording(): Promise<void> {
  if (micState !== 'idle') return;
  const input = getActiveComposerSurface().inputEl;
  if (!input || input.disabled || input.readOnly) return;
  if (!getVoiceSettingsSync().dictation.enabled) return;
  if (!navigator.mediaDevices?.getUserMedia || !window.isSecureContext) {
    reportVoiceProblem({ code: 'mic-unsupported', message: 'The microphone is not available here.' });
    return;
  }

  stopSpeaking();
  setMicState('starting');
  dictationInput = input;
  range = new DictationRange();
  range.start(input);
  heardSpeech = false;
  lastSpeechAt = performance.now();
  const settings = await loadVoiceSettings().catch(() => getVoiceSettingsSync());

  const listen = new ListenSession({
    purpose: 'dictation',
    audio: settings.audio,
    onLevel,
    onState: ({ engine, progress }) => {
      warming = engine === 'ready' ? null : { phase: engine, progress };
      renderButtons();
    },
    onPartial: (utterance, text) => updateDictation((r) => r.setInterim(text, utterance)),
    onFinal: (final) => updateDictation((r) => r.applySegment(final.text, final.utterance)),
    onError: (error) => onSessionError(error),
  });
  session = listen;
  try {
    await listen.start();
  } catch (error) {
    session = null;
    range?.restore(input);
    range = null;
    setMicState('idle');
    flashError();
    const detail = error instanceof ListenFailure ? error.detail : { code: 'mic-failed', message: 'The microphone could not start.' };
    reportVoiceProblem(detail, () => void startRecording());
    return;
  }
  // Stopped, or failed, while the microphone was opening.
  if (session !== listen || (micState as MicState) !== 'starting') return;
  input.classList.add('composer-dictating');
  setMicState('recording');
  armPauseStop();
}

function onSessionError(error: ListenError): void {
  failedSession = session;
  flashError();
  reportVoiceProblem(error, () => void startRecording());
  stopRecording();
}

/** Stop dictation; the last words are transcribed before the mic goes idle. */
export function stopRecording(): void {
  const listen = session;
  if (!listen || (micState !== 'recording' && micState !== 'starting')) return;
  clearPauseStop();
  setMicState('transcribing');
  void listen.stop().then(() => {
    if (session !== listen) return;
    session = null;
    const input = dictationInput;
    if (range && input) {
      updateDictation((r) => r.setInterim(''));
      if (failedSession !== listen && !listen.failure && !range.getDictationText().trim() && !heardSpeech) {
        reportVoiceProblem({ code: 'no-speech', message: 'No speech was heard. Check the microphone in Settings → Voice.', action: 'open-voice-settings' });
      }
    }
    range = null;
    setMicState('idle');
    input?.focus();
    dictationInput = null;
  });
}

/** Drop the dictation without waiting for its last words. */
export function cancelRecording(): void {
  if (!session) return;
  clearPauseStop();
  session.cancel();
  session = null;
  range = null;
  setMicState('idle');
  dictationInput = null;
}

function warmOnIntent(): void {
  if (Date.now() - lastWarmAt < WARM_EVERY_MS) return;
  lastWarmAt = Date.now();
  warmVoiceEngine();
}

// ── Input ───────────────────────────────────────────────────────────────────

function onMicClick(): void {
  if (micState === 'recording' || micState === 'starting') {
    stopRecording();
    return;
  }
  if (micState === 'transcribing') return;
  void startRecording();
}

/** Mod+Shift+D (any keyboard layout: the physical D key also counts). */
export function isDictationShortcut(event: Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>): boolean {
  if (!event.shiftKey || event.altKey || event.ctrlKey === event.metaKey) return false;
  return event.key?.toLowerCase() === 'd' || event.code === 'KeyD';
}

function onShortcutDown(event: KeyboardEvent): void {
  if (!isDictationShortcut(event)) return;
  event.preventDefault();
  if (event.repeat) return;
  shortcutDownAt = performance.now();
  if (micState === 'idle') {
    shortcutStartedSession = true;
    void startRecording();
  } else {
    shortcutStartedSession = false;
    onMicClick();
  }
}

function onShortcutUp(event: KeyboardEvent): void {
  if (!shortcutDownAt) return;
  if (event.key !== 'Shift' && event.key !== 'Control' && event.key !== 'Meta' && event.key?.toLowerCase() !== 'd' && event.code !== 'KeyD') return;
  const held = performance.now() - shortcutDownAt;
  shortcutDownAt = 0;
  // Held: push-to-talk, so letting go stops. Tapped: it stays on until the next press.
  if (shortcutStartedSession && held >= HOLD_MS) stopRecording();
  shortcutStartedSession = false;
}

function upgradeMicButton(btn: HTMLButtonElement): void {
  if (btn.id === 'btnDesktopMic') {
    btn.classList.remove('attach-btn', 'input-inset-btn');
    btn.classList.add('mn-os-desktop-comp-btn');
  } else {
    btn.classList.remove('attach-btn');
    btn.classList.add('input-inset-btn');
  }
  btn.classList.add('composer-mic-btn');
  if (!btn.querySelector('.composer-mic-btn__icon')) btn.innerHTML = MIC_BUTTON_MARKUP;
  bindMicButton(btn);
}

function bindMicButton(btn: HTMLButtonElement): void {
  if (btn.dataset.micBound) return;
  btn.addEventListener('click', onMicClick);
  btn.addEventListener('pointerenter', warmOnIntent);
  btn.dataset.micBound = '1';
}

function ensureMicButton(id: string, anchorId: string): void {
  const existing = document.getElementById(id);
  if (existing instanceof HTMLButtonElement) {
    upgradeMicButton(existing);
    return;
  }
  const anchor = document.getElementById(anchorId);
  const host = id === 'btnComposerMic' ? document.getElementById('composerInsetActions') : null;
  if (!anchor?.parentElement && !host) return;

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.id = id;
  btn.className = id === 'btnDesktopMic' ? 'mn-os-desktop-comp-btn composer-mic-btn' : 'input-inset-btn composer-mic-btn';
  btn.setAttribute('aria-busy', 'false');
  btn.innerHTML = MIC_BUTTON_MARKUP;
  bindMicButton(btn);
  if (host) host.prepend(btn);
  else anchor!.insertAdjacentElement('afterend', btn);
}

let shortcutsBound = false;

/** Mount mic buttons on the Code, Chat and desktop composers. */
export function initComposerVoice(): void {
  ensureMicButton('btnComposerMic', 'composerInsetActions');
  ensureMicButton('btnChatAppMic', 'btnChatAppAttach');
  ensureMicButton('btnDesktopMic', 'btnDesktopAttach');
  initFluidComposerButton();
  renderButtons();
  if (!shortcutsBound) {
    shortcutsBound = true;
    window.addEventListener('keydown', onShortcutDown, true);
    window.addEventListener('keyup', onShortcutUp, true);
    window.addEventListener('blur', () => {
      if (shortcutDownAt && shortcutStartedSession) stopRecording();
      shortcutDownAt = 0;
    });
  }
  void loadVoiceSettings().then(() => renderButtons()).catch(() => undefined);
}

onVoiceSettingsChange(() => renderButtons());

export function getMicState(): MicState {
  return micState;
}
