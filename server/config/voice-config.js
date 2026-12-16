/**
 * `config.voice`, version 2: dictation, read aloud, and the audio devices.
 *
 * Model files, session limits and thread counts are not settings. A v1 block
 * (stt/tts backends with Whisper and Qwen knobs) is migrated the first time it
 * is read or written; see documentation/plans/voice-v2.md § Configuration.
 *
 * Pure: imported by validators.js, which the headless runner bundles.
 */

const DICTATION_ENGINES = new Set(['device', 'provider']);
const READ_ALOUD_ENGINES = new Set(['device', 'system', 'provider']);
export const DEFAULT_READ_ALOUD_VOICE = 'af_heart';
const MAX_PAUSE_SECONDS = 10;

/**
 * @typedef {{
 *   version: 2,
 *   dictation: { enabled: boolean, engine: 'device' | 'provider', language: string, highAccuracy: boolean,
 *     stopOnPause: boolean, pauseSeconds: number, provider: { providerId: string, model: string } },
 *   readAloud: { enabled: boolean, engine: 'device' | 'system' | 'provider', voice: string, speed: number,
 *     autoRead: boolean, system: { voiceUri: string },
 *     provider: { providerId: string, model: string, voice: string } },
 *   audio: { inputDeviceId: string, outputDeviceId: string, echoCancellation: boolean,
 *     noiseSuppression: boolean, autoGainControl: boolean },
 * }} VoiceConfig
 */

/** @returns {VoiceConfig} */
export function defaultVoiceConfig() {
  return {
    version: 2,
    dictation: {
      enabled: true,
      engine: 'device',
      language: '',
      highAccuracy: false,
      stopOnPause: false,
      pauseSeconds: 2,
      provider: { providerId: '', model: '' },
    },
    readAloud: {
      enabled: true,
      engine: 'device',
      voice: DEFAULT_READ_ALOUD_VOICE,
      speed: 1,
      autoRead: false,
      system: { voiceUri: '' },
      provider: { providerId: '', model: '', voice: '' },
    },
    audio: {
      inputDeviceId: '',
      outputDeviceId: '',
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  };
}

/** @param {unknown} value */
const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
/** @param {unknown} value @param {number} max */
const str = (value, max = 200) => (typeof value === 'string' ? value.trim().slice(0, max) : undefined);
/** @param {unknown} value */
const bool = (value) => (typeof value === 'boolean' ? value : undefined);
/** @param {unknown} value @param {number} min @param {number} max */
function num(value, min, max) {
  const n = typeof value === 'number' ? value : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : undefined;
}
/** Language: '' (follow the system) or a two-letter code. */
function language(value) {
  const raw = str(value, 16);
  if (raw === undefined) return undefined;
  if (!raw || raw === 'auto') return '';
  // A language tag ("de", "pt-BR", "en_GB"): only its two-letter language is kept.
  if (!/^[a-z]{2}(?:[-_][a-z0-9]{2,8})*$/i.test(raw)) return undefined;
  return raw.slice(0, 2).toLowerCase();
}

/** True when `raw` is a v1 block (stt/tts) rather than v2. */
export function isLegacyVoiceConfig(raw) {
  return isObject(raw) && raw.version !== 2 && (isObject(raw.stt) || isObject(raw.tts) || isObject(raw.limits));
}

/**
 * v1 → v2. Whisper, Qwen, clone and design settings are dropped.
 * @param {Record<string, any>} v1
 * @returns {VoiceConfig}
 */
export function migrateVoiceConfigV1(v1) {
  const out = defaultVoiceConfig();
  const stt = isObject(v1.stt) ? v1.stt : {};
  const tts = isObject(v1.tts) ? v1.tts : {};
  if (typeof stt.enabled === 'boolean') out.dictation.enabled = stt.enabled;
  const sttProvider = isObject(stt.provider) ? stt.provider : {};
  const sttProviderId = str(sttProvider.providerId) || str(stt.providerId) || '';
  if (stt.backend === 'provider' || (!stt.backend && sttProviderId)) {
    out.dictation.engine = 'provider';
    out.dictation.provider = { providerId: sttProviderId, model: str(sttProvider.model) || str(stt.model) || '' };
  }
  const sttLanguage = language(sttProvider.language ?? (isObject(stt.local) ? stt.local.language : undefined) ?? stt.language);
  // v1 defaulted every install to 'en'; only a language someone changed is kept.
  if (sttLanguage && sttLanguage !== 'en') out.dictation.language = sttLanguage;
  const silence = num(isObject(v1.limits) ? v1.limits.silenceTimeoutSeconds : undefined, 0.5, MAX_PAUSE_SECONDS);
  if (silence !== undefined) out.dictation.pauseSeconds = Math.round(silence * 2) / 2;

  if (typeof tts.enabled === 'boolean') out.readAloud.enabled = tts.enabled;
  const browser = isObject(tts.browser) ? tts.browser : {};
  const ttsProvider = isObject(tts.provider) ? tts.provider : {};
  if (tts.backend === 'provider') {
    out.readAloud.engine = 'provider';
    out.readAloud.provider = {
      providerId: str(ttsProvider.providerId) || str(tts.providerId) || '',
      model: str(ttsProvider.model) || str(tts.model) || '',
      voice: str(ttsProvider.voice) || str(tts.voice) || '',
    };
    const speed = num(ttsProvider.speed ?? tts.speed, 0.5, 2);
    if (speed !== undefined) out.readAloud.speed = speed;
  } else if (tts.backend === 'browser' && str(browser.voiceUri)) {
    out.readAloud.engine = 'system';
    out.readAloud.system.voiceUri = str(browser.voiceUri) ?? '';
    const rate = num(browser.rate, 0.5, 2);
    if (rate !== undefined) out.readAloud.speed = rate;
  }
  if (isObject(v1.audio)) Object.assign(out.audio, normalizeAudio(v1.audio, out.audio));
  return out;
}

/** @param {Record<string, unknown>} raw @param {VoiceConfig['audio']} base */
function normalizeAudio(raw, base) {
  return {
    inputDeviceId: str(raw.inputDeviceId, 512) ?? base.inputDeviceId,
    outputDeviceId: str(raw.outputDeviceId, 512) ?? base.outputDeviceId,
    echoCancellation: bool(raw.echoCancellation) ?? base.echoCancellation,
    noiseSuppression: bool(raw.noiseSuppression) ?? base.noiseSuppression,
    autoGainControl: bool(raw.autoGainControl) ?? base.autoGainControl,
  };
}

/**
 * A stored block as v2: v1 is migrated, missing fields take defaults.
 * @param {unknown} stored
 * @returns {VoiceConfig}
 */
export function readVoiceConfig(stored) {
  if (!isObject(stored)) return defaultVoiceConfig();
  if (isLegacyVoiceConfig(stored)) return migrateVoiceConfigV1(/** @type {Record<string, any>} */ (stored));
  return applyVoicePatch(defaultVoiceConfig(), /** @type {Record<string, any>} */ (stored));
}

/**
 * Merge a partial `patch` onto `existing` (either version) field by field,
 * so a page holding an older copy cannot overwrite fields it did not send.
 * @param {unknown} patch
 * @param {unknown} [existing]
 * @returns {VoiceConfig}
 */
export function normalizeVoiceConfig(patch, existing = {}) {
  if (isLegacyVoiceConfig(patch)) return migrateVoiceConfigV1(/** @type {Record<string, any>} */ (patch));
  const base = readVoiceConfig(existing);
  if (!isObject(patch)) return base;
  return applyVoicePatch(base, /** @type {Record<string, any>} */ (patch));
}

/**
 * @param {VoiceConfig} base
 * @param {Record<string, any>} patch
 * @returns {VoiceConfig}
 */
function applyVoicePatch(base, patch) {
  const out = structuredClone(base);
  out.version = 2;

  if (isObject(patch.dictation)) {
    const d = patch.dictation;
    out.dictation.enabled = bool(d.enabled) ?? out.dictation.enabled;
    if (DICTATION_ENGINES.has(d.engine)) out.dictation.engine = d.engine;
    const lang = language(d.language);
    if (lang !== undefined) out.dictation.language = lang;
    out.dictation.highAccuracy = bool(d.highAccuracy) ?? out.dictation.highAccuracy;
    out.dictation.stopOnPause = bool(d.stopOnPause) ?? out.dictation.stopOnPause;
    const pause = num(d.pauseSeconds, 0.5, MAX_PAUSE_SECONDS);
    if (pause !== undefined) out.dictation.pauseSeconds = Math.round(pause * 2) / 2;
    if (isObject(d.provider)) {
      out.dictation.provider = {
        providerId: str(d.provider.providerId) ?? out.dictation.provider.providerId,
        model: str(d.provider.model) ?? out.dictation.provider.model,
      };
    }
  }

  if (isObject(patch.readAloud)) {
    const r = patch.readAloud;
    out.readAloud.enabled = bool(r.enabled) ?? out.readAloud.enabled;
    if (READ_ALOUD_ENGINES.has(r.engine)) out.readAloud.engine = r.engine;
    const voice = str(r.voice, 64);
    if (voice && /^[a-z]{2}_[a-z]+$/.test(voice)) out.readAloud.voice = voice;
    const speed = num(r.speed, 0.5, 2);
    if (speed !== undefined) out.readAloud.speed = Math.round(speed * 20) / 20;
    out.readAloud.autoRead = bool(r.autoRead) ?? out.readAloud.autoRead;
    if (isObject(r.system)) out.readAloud.system = { voiceUri: str(r.system.voiceUri, 512) ?? out.readAloud.system.voiceUri };
    if (isObject(r.provider)) {
      out.readAloud.provider = {
        providerId: str(r.provider.providerId) ?? out.readAloud.provider.providerId,
        model: str(r.provider.model) ?? out.readAloud.provider.model,
        voice: str(r.provider.voice) ?? out.readAloud.provider.voice,
      };
    }
  }

  if (isObject(patch.audio)) out.audio = normalizeAudio(patch.audio, out.audio);
  return out;
}
