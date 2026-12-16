/**
 * Voice settings (`config.voice`, version 2) on the page: dictation, read
 * aloud and the audio devices. The server migrates an older block on read
 * and merges a saved patch field by field (server/config/voice-config.js).
 */

import { detectConfigServer, isServerStorageMode, onConfigServerDetected } from '../config/storage-mode';

export type DictationEngine = 'device' | 'provider';
export type ReadAloudEngine = 'device' | 'system' | 'provider';

export interface VoiceSettings {
  version: 2;
  dictation: {
    enabled: boolean;
    engine: DictationEngine;
    /** '' follows the system language. */
    language: string;
    highAccuracy: boolean;
    stopOnPause: boolean;
    pauseSeconds: number;
    provider: { providerId: string; model: string };
  };
  readAloud: {
    enabled: boolean;
    engine: ReadAloudEngine;
    voice: string;
    speed: number;
    autoRead: boolean;
    system: { voiceUri: string };
    provider: { providerId: string; model: string; voice: string };
  };
  audio: {
    inputDeviceId: string;
    outputDeviceId: string;
    echoCancellation: boolean;
    noiseSuppression: boolean;
    autoGainControl: boolean;
  };
}

export type VoiceSettingsPatch = {
  dictation?: Partial<Omit<VoiceSettings['dictation'], 'provider'>> & { provider?: Partial<VoiceSettings['dictation']['provider']> };
  readAloud?: Partial<Omit<VoiceSettings['readAloud'], 'system' | 'provider'>> & {
    system?: Partial<VoiceSettings['readAloud']['system']>;
    provider?: Partial<VoiceSettings['readAloud']['provider']>;
  };
  audio?: Partial<VoiceSettings['audio']>;
};

export function defaultVoiceSettings(): VoiceSettings {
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
      voice: 'af_heart',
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

const STORAGE_KEY = 'minnow.voice.v2';
const DICTATION_ENGINES = new Set(['device', 'provider']);
const READ_ALOUD_ENGINES = new Set(['device', 'system', 'provider']);

let cached: VoiceSettings | null = null;
const listeners = new Set<(settings: VoiceSettings) => void>();

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const str = (value: unknown, fallback: string) => (typeof value === 'string' ? value : fallback);
const bool = (value: unknown, fallback: boolean) => (typeof value === 'boolean' ? value : fallback);
function num(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback;
}

/** A stored or served block as v2; anything else is defaults (the server migrates v1). */
export function parseVoiceSettings(raw: unknown): VoiceSettings {
  const out = defaultVoiceSettings();
  if (!isRecord(raw) || raw.version !== 2) return out;
  const d = isRecord(raw.dictation) ? raw.dictation : {};
  const r = isRecord(raw.readAloud) ? raw.readAloud : {};
  const a = isRecord(raw.audio) ? raw.audio : {};
  const dp = isRecord(d.provider) ? d.provider : {};
  const rs = isRecord(r.system) ? r.system : {};
  const rp = isRecord(r.provider) ? r.provider : {};
  out.dictation = {
    enabled: bool(d.enabled, out.dictation.enabled),
    engine: DICTATION_ENGINES.has(d.engine as string) ? (d.engine as DictationEngine) : out.dictation.engine,
    language: str(d.language, out.dictation.language),
    highAccuracy: bool(d.highAccuracy, out.dictation.highAccuracy),
    stopOnPause: bool(d.stopOnPause, out.dictation.stopOnPause),
    pauseSeconds: num(d.pauseSeconds, out.dictation.pauseSeconds, 0.5, 10),
    provider: { providerId: str(dp.providerId, ''), model: str(dp.model, '') },
  };
  out.readAloud = {
    enabled: bool(r.enabled, out.readAloud.enabled),
    engine: READ_ALOUD_ENGINES.has(r.engine as string) ? (r.engine as ReadAloudEngine) : out.readAloud.engine,
    voice: str(r.voice, out.readAloud.voice) || out.readAloud.voice,
    speed: num(r.speed, out.readAloud.speed, 0.5, 2),
    autoRead: bool(r.autoRead, out.readAloud.autoRead),
    system: { voiceUri: str(rs.voiceUri, '') },
    provider: { providerId: str(rp.providerId, ''), model: str(rp.model, ''), voice: str(rp.voice, '') },
  };
  out.audio = {
    inputDeviceId: str(a.inputDeviceId, ''),
    outputDeviceId: str(a.outputDeviceId, ''),
    echoCancellation: bool(a.echoCancellation, true),
    noiseSuppression: bool(a.noiseSuppression, true),
    autoGainControl: bool(a.autoGainControl, true),
  };
  return out;
}

function readLocal(): VoiceSettings {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? parseVoiceSettings(JSON.parse(raw)) : defaultVoiceSettings();
  } catch {
    return defaultVoiceSettings();
  }
}

function writeLocal(settings: VoiceSettings): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
  } catch {
    // Storage full or blocked: the server copy is the source of truth.
  }
}

async function fetchFromServer(): Promise<VoiceSettings | null> {
  const res = await fetch('/api/config/meta', { cache: 'no-store' }).catch(() => null);
  if (!res?.ok) return null;
  const meta = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  return meta ? parseVoiceSettings(meta.voice) : null;
}

function publish(settings: VoiceSettings): void {
  cached = settings;
  writeLocal(settings);
  for (const listener of listeners) listener(settings);
}

/** Voice settings, cached after the first read. */
export async function loadVoiceSettings(): Promise<VoiceSettings> {
  if (cached) return cached;
  await detectConfigServer();
  if (!isServerStorageMode()) return readLocal();
  const loaded = await fetchFromServer();
  if (!loaded) return readLocal();
  publish(loaded);
  return loaded;
}

/** The last loaded settings without waiting (defaults or the local copy before the first read). */
export function getVoiceSettingsSync(): VoiceSettings {
  return cached ?? readLocal();
}

/** Save the fields `patch` names; resolves with the saved settings, or null when the save failed. */
export async function saveVoiceSettings(patch: VoiceSettingsPatch): Promise<VoiceSettings | null> {
  await detectConfigServer();
  if (!isServerStorageMode()) return null;
  const res = await fetch('/api/config/meta', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ voice: { version: 2, ...patch } }),
  }).catch(() => null);
  if (!res?.ok) return null;
  const saved = await fetchFromServer();
  if (saved) publish(saved);
  return saved;
}

/** Called after every load or save that changed the settings. */
export function onVoiceSettingsChange(listener: (settings: VoiceSettings) => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Forget the cached copy (tests, and a settings write made elsewhere). */
export function resetVoiceSettingsCache(): void {
  cached = null;
}

onConfigServerDetected(() => {
  if (cached === null) return;
  cached = null;
  void loadVoiceSettings().catch(() => undefined);
});
