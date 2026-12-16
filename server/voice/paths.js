/**
 * Where voice keeps its files.
 *
 * On-device speech models live in ~/.minnow/models/speech/<model id>/, under
 * the `models` backup category. The bundled voice-activity model ships with
 * the app. The v1 voice runtime's folders are listed here only so they can be
 * measured and removed.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getMinnowHome } from '../config/home-path.js';

/** ~/.minnow/models/speech */
export function getSpeechModelsRoot() {
  return path.join(getMinnowHome(), 'models', 'speech');
}

/** @param {string} id A catalog model id. */
export function speechModelDir(id) {
  return path.join(getSpeechModelsRoot(), id);
}

/** Downloads in progress, and archives kept for resuming. */
export function getSpeechStagingRoot() {
  return path.join(getSpeechModelsRoot(), '.staging');
}

/** The voice engine's stderr log. */
export function getVoiceEngineLogPath() {
  return path.join(getMinnowHome(), 'logs', 'voice-engine.log');
}

const VAD_FILE = 'silero_vad.onnx';

/**
 * The Silero VAD model that ships with Minnow: `resources/voice/` in a
 * checkout, `<resources>/voice/` in a packaged build.
 * @param {string} [modulePath]
 */
export function getBundledVadPath(modulePath = fileURLToPath(import.meta.url)) {
  const resourcesPath = typeof process.resourcesPath === 'string' ? process.resourcesPath.trim() : '';
  if (resourcesPath) {
    const packaged = path.join(resourcesPath, 'voice', VAD_FILE);
    if (fs.existsSync(packaged)) return packaged;
  }
  return path.resolve(path.dirname(modulePath), '..', '..', 'resources', 'voice', VAD_FILE);
}

/** The engine child's entry script. Electron's Node reads it from inside app.asar. */
export function getVoiceEngineEntryPath(modulePath = fileURLToPath(import.meta.url)) {
  return path.join(path.dirname(modulePath), 'engine', 'child.js');
}

/** Folders of the v1 voice runtime (Python venv, Whisper and Qwen models, TTS cache). */
export function getLegacyVoicePaths() {
  const home = getMinnowHome();
  return {
    runtime: path.join(home, 'voice'),
    models: path.join(home, 'models', 'voice'),
    cache: path.join(home, 'tts-cache'),
    meta: path.join(home, 'voice', 'meta.json'),
  };
}
