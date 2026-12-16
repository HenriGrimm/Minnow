/**
 * Voice settings as the server uses them: `config.voice` read as v2, and the
 * choices that follow from it (which dictation model, which voice).
 *
 * Reading is one config.json read; nothing scans the disk or probes hardware.
 */

import { readConfigJson } from '../config/store.js';
import { readVoiceConfig } from '../config/voice-config.js';
import { dictationModelFor, findSpeechVoice, phonemeLanguageForVoice } from './catalog.js';

/** @typedef {import('../config/voice-config.js').VoiceConfig} VoiceConfig */

/** @returns {Promise<VoiceConfig>} */
export async function loadVoiceSettings() {
  const meta = (await readConfigJson('config.json')) ?? {};
  return readVoiceConfig(meta.voice);
}

/** Two-letter language of the operating system (the server's ICU locale). */
export function systemLanguage() {
  try {
    const locale = Intl.DateTimeFormat().resolvedOptions().locale || 'en';
    return locale.toLowerCase().slice(0, 2);
  } catch {
    return 'en';
  }
}

/**
 * The language dictation listens for: the setting, else the page's locale,
 * else the system's.
 * @param {VoiceConfig} config
 * @param {string} [locale] The renderer's `navigator.language`.
 */
export function dictationLanguage(config, locale) {
  if (config.dictation.language) return config.dictation.language;
  const fromLocale = typeof locale === 'string' ? locale.toLowerCase().slice(0, 2) : '';
  return /^[a-z]{2}$/.test(fromLocale) ? fromLocale : systemLanguage();
}

/**
 * The on-device dictation model for these settings, or null when the language
 * has none (dictation then needs a provider).
 * @param {VoiceConfig} config
 * @param {string} [locale]
 */
export function dictationModelId(config, locale) {
  return dictationModelFor(dictationLanguage(config, locale), config.dictation.highAccuracy);
}

/** @param {VoiceConfig} config */
export function speechVoiceFor(config) {
  const voice = findSpeechVoice(config.readAloud.voice);
  return { ...voice, language: phonemeLanguageForVoice(voice.id) };
}

/**
 * Models the on-device engine needs for these settings.
 * @param {VoiceConfig} config
 * @param {string} [locale]
 */
export function wantedModelIds(config, locale) {
  /** @type {string[]} */
  const ids = [];
  if (config.dictation.enabled && config.dictation.engine === 'device') {
    const id = dictationModelId(config, locale);
    if (id) ids.push(id);
  }
  if (config.readAloud.enabled && config.readAloud.engine === 'device') ids.push('speech-kokoro');
  return ids;
}

/**
 * OpenAI-compatible audio API paths for a provider profile.
 * @param {{ transcriptionsPath?: string, speechPath?: string }} paths
 */
export function resolveVoicePaths(paths = {}) {
  return {
    transcriptionsPath: paths.transcriptionsPath || '/v1/audio/transcriptions',
    speechPath: paths.speechPath || '/v1/audio/speech',
  };
}
