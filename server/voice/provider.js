/**
 * Voice through a provider's OpenAI-compatible audio API:
 * `/v1/audio/transcriptions` for dictation (one call per utterance) and
 * `/v1/audio/speech` for read aloud (one call per sentence).
 */

import { getProviderRuntime } from '../providers/store.js';
import { resolveVoicePaths } from './config.js';

const PROVIDER_TIMEOUT_MS = 120_000;

/**
 * @param {{ providerId: string, model: string, language?: string, audio: Buffer, mime?: string, filename?: string, signal?: AbortSignal }} params
 * @returns {Promise<string>}
 */
export async function transcribeWithProvider({ providerId, model, language, audio, mime = 'audio/wav', filename = 'speech.wav', signal }) {
  if (!providerId) throw providerError('Choose a provider for dictation in Settings → Voice.');
  const runtime = await getProviderRuntime(providerId);
  const url = `${runtime.profile.baseUrl}${resolveVoicePaths(runtime.paths).transcriptionsPath}`;
  const form = new FormData();
  form.append('file', new Blob([audio], { type: mime }), filename);
  form.append('model', model || 'whisper-1');
  if (language) form.append('language', language);
  const response = await fetchWithTimeout(url, { method: 'POST', headers: { ...runtime.headers }, body: form }, signal);
  const json = await response.json().catch(() => ({}));
  return typeof json.text === 'string' ? json.text.trim() : '';
}

/**
 * @param {{ providerId: string, model: string, voice: string, speed?: number, text: string, signal?: AbortSignal }} params
 * @returns {Promise<{ audio: Buffer, mime: string }>}
 */
export async function synthesizeWithProvider({ providerId, model, voice, speed = 1, text, signal }) {
  if (!providerId) throw providerError('Choose a provider for read aloud in Settings → Voice.');
  const runtime = await getProviderRuntime(providerId);
  const url = `${runtime.profile.baseUrl}${resolveVoicePaths(runtime.paths).speechPath}`;
  const response = await fetchWithTimeout(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'audio/*', ...runtime.headers },
    body: JSON.stringify({ model: model || 'tts-1', input: text, voice: voice || 'alloy', speed, response_format: 'mp3' }),
  }, signal);
  const mime = response.headers.get('content-type')?.split(';')[0]?.trim() || 'audio/mpeg';
  return { audio: Buffer.from(await response.arrayBuffer()), mime };
}

/** @param {string} url @param {RequestInit} init @param {AbortSignal} [signal] */
async function fetchWithTimeout(url, init, signal) {
  const timeout = AbortSignal.timeout(PROVIDER_TIMEOUT_MS);
  const response = await fetch(url, { ...init, signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).slice(0, 300);
    throw providerError(`The provider answered ${response.status}${detail ? `: ${detail}` : ''}`);
  }
  return response;
}

/** @param {string} message */
function providerError(message) {
  return Object.assign(new Error(message), { code: 'provider-failed' });
}

/**
 * 16 kHz mono Int16 samples as a WAV file.
 * @param {Int16Array} pcm
 * @param {number} [sampleRate]
 */
export function encodeWav(pcm, sampleRate = 16_000) {
  const data = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write('WAVE', 8);
  header.write('fmt ', 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36);
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

/** Float samples in [-1, 1] as Int16. @param {Float32Array} samples */
export function floatToInt16(samples) {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    out[i] = v < 0 ? v * 32768 : v * 32767;
  }
  return out;
}
