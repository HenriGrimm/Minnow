/**
 * The system voice: the operating system's speech through `speechSynthesis`.
 *
 * Chromium fills the voice list after the page loads and announces it with
 * `voiceschanged`, so the list is read again on that event. On Windows it
 * holds only the SAPI voices; voices added in Windows Settings → Speech are
 * not offered to apps through this API.
 */

import { takeSpeechSentences } from './speech-sentences';

export interface SystemVoice {
  uri: string;
  name: string;
  lang: string;
  local: boolean;
  isDefault: boolean;
}

export function systemSpeechAvailable(): boolean {
  return typeof window !== 'undefined' && 'speechSynthesis' in window && typeof SpeechSynthesisUtterance !== 'undefined';
}

/** The voices the system offers right now (may be empty until `voiceschanged`). */
export function listSystemVoices(): SystemVoice[] {
  if (!systemSpeechAvailable()) return [];
  return window.speechSynthesis.getVoices().map((voice) => ({
    uri: voice.voiceURI,
    name: voice.name,
    lang: voice.lang,
    local: voice.localService,
    isDefault: voice.default,
  }));
}

/** Calls `listener` with the voice list now and whenever the system changes it. */
export function watchSystemVoices(listener: (voices: SystemVoice[]) => void): () => void {
  if (!systemSpeechAvailable()) {
    listener([]);
    return () => undefined;
  }
  const update = () => listener(listSystemVoices());
  window.speechSynthesis.addEventListener('voiceschanged', update);
  update();
  return () => window.speechSynthesis.removeEventListener('voiceschanged', update);
}

/**
 * Speak `text` with the system voice, a sentence at a time (Chromium cuts off
 * long utterances). Resolves when it finishes or is cancelled.
 */
export function speakWithSystemVoice(
  text: string,
  options: { voiceUri?: string; rate?: number; signal?: AbortSignal } = {},
): Promise<void> {
  if (!systemSpeechAvailable()) return Promise.reject(new Error('This system has no speech voice.'));
  const synth = window.speechSynthesis;
  const { sentences } = takeSpeechSentences(text, true);
  const voice = options.voiceUri ? synth.getVoices().find((v) => v.voiceURI === options.voiceUri) : undefined;
  synth.cancel();
  return new Promise((resolve) => {
    let index = 0;
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      options.signal?.removeEventListener('abort', abort);
      resolve();
    };
    const abort = () => {
      synth.cancel();
      done();
    };
    options.signal?.addEventListener('abort', abort, { once: true });
    const next = () => {
      if (finished) return;
      if (index >= sentences.length) {
        done();
        return;
      }
      const utterance = new SpeechSynthesisUtterance(sentences[index++]);
      if (voice) utterance.voice = voice;
      utterance.rate = options.rate ?? 1;
      utterance.onend = next;
      utterance.onerror = (event) => {
        if (event.error === 'interrupted' || event.error === 'canceled') done();
        else next();
      };
      synth.speak(utterance);
    };
    next();
  });
}

export function cancelSystemSpeech(): void {
  if (systemSpeechAvailable()) window.speechSynthesis.cancel();
}
