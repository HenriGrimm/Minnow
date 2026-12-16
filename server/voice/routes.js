/**
 * HTTP routes for voice: status, the live status feed, model downloads, the
 * old runtime's leftovers, and warming the engine. Dictation and read aloud
 * themselves run over the sockets in hub.js.
 *
 *   GET  /api/voice/status           what is installed, downloading and chosen
 *   GET  /api/voice/events           the same, pushed on every change (SSE)
 *   POST /api/voice/models/download  { ids? }  install (default: what the settings need)
 *   POST /api/voice/models/pause
 *   POST /api/voice/models/remove    { ids? }  stops the engine first
 *   GET  /api/voice/legacy           bytes the old voice runtime uses
 *   POST /api/voice/legacy/remove
 *   POST /api/voice/warm             { locale? }  load the models now
 */

import { readJsonBody } from '../runtime/json-body.js';
import { SPEECH_VOICES, MULTILINGUAL_DICTATION_LANGUAGES } from './catalog.js';
import { dictationLanguage, dictationModelId, loadVoiceSettings, wantedModelIds } from './config.js';
import { voiceEngine } from './engine-host.js';
import { measureLegacyVoice, removeLegacyVoice, stopLegacyWorker } from './legacy.js';
import {
  ensureModels,
  isModelInstalled,
  listModelStatus,
  modelEvents,
  modelFilePaths,
  pauseDownloads,
  removeModels,
} from './models.js';

/** @param {import('node:http').ServerResponse} res @param {number} status @param {unknown} payload */
function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

/** @type {{ at: number, value: Awaited<ReturnType<typeof measureLegacyVoice>> } | null} */
let legacyCache = null;
const LEGACY_CACHE_MS = 5 * 60_000;

async function legacyStatus(force = false) {
  if (!force && legacyCache && Date.now() - legacyCache.at < LEGACY_CACHE_MS) return legacyCache.value;
  const value = await measureLegacyVoice();
  legacyCache = { at: Date.now(), value };
  return value;
}

/** Engine and model state, without reading settings: what the push feed sends. */
export function voiceRuntimeSnapshot() {
  return {
    engine: { running: voiceEngine.running, starting: voiceEngine.starting !== null },
    models: listModelStatus(),
  };
}

/** @param {string} [locale] */
export async function voiceStatus(locale) {
  const config = await loadVoiceSettings();
  const language = dictationLanguage(config, locale);
  const dictationModel = dictationModelId(config, locale);
  return {
    ...voiceRuntimeSnapshot(),
    dictation: {
      language,
      model: dictationModel,
      ready: config.dictation.engine === 'provider' || Boolean(dictationModel && isModelInstalled(dictationModel)),
      supported: config.dictation.engine === 'provider' || dictationModel !== null,
    },
    readAloud: {
      ready: config.readAloud.engine !== 'device' || isModelInstalled('speech-kokoro'),
    },
    wanted: wantedModelIds(config, locale),
    voices: SPEECH_VOICES,
    languages: Object.entries(MULTILINGUAL_DICTATION_LANGUAGES).map(([code, name]) => ({ code, name })),
    legacy: legacyCache?.value ?? null,
  };
}

/** @param {import('node:http').IncomingMessage} req @param {import('node:http').ServerResponse} res */
function streamEvents(req, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  const send = () => {
    if (res.destroyed || res.writableEnded) return;
    if (res.writableLength > 64 * 1024) {
      res.destroy();
      return;
    }
    res.write(`data: ${JSON.stringify(voiceRuntimeSnapshot())}\n\n`);
  };
  modelEvents.on('change', send);
  voiceEngine.on('state', send);
  voiceEngine.on('exit', send);
  send();
  const heartbeat = setInterval(() => {
    if (!res.destroyed) res.write(': ping\n\n');
  }, 15_000);
  heartbeat.unref?.();
  res.once('close', () => {
    clearInterval(heartbeat);
    modelEvents.off('change', send);
    voiceEngine.off('state', send);
    voiceEngine.off('exit', send);
  });
}

/** @param {unknown} value */
const idList = (value) => (Array.isArray(value) ? value.filter((id) => typeof id === 'string').slice(0, 8) : []);

/** @param {string} [locale] */
async function warmEngine(locale) {
  const config = await loadVoiceSettings();
  /** @type {Parameters<typeof voiceEngine.warm>[0]} */
  const models = {};
  if (config.dictation.enabled && config.dictation.engine === 'device') {
    const id = dictationModelId(config, locale);
    if (id && isModelInstalled(id)) models.recognizer = { id, files: modelFilePaths(id) };
  }
  if (config.readAloud.enabled && config.readAloud.engine === 'device' && isModelInstalled('speech-kokoro')) {
    models.speech = { files: modelFilePaths('speech-kokoro') };
  }
  if (!models.recognizer && !models.speech) return false;
  await voiceEngine.warm(models);
  return true;
}

/**
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {string} pathname
 */
async function handle(req, res, pathname) {
  const method = req.method ?? 'GET';
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (pathname === '/api/voice/status' && method === 'GET') {
    sendJson(res, 200, await voiceStatus(url.searchParams.get('locale') ?? undefined));
    return;
  }
  if (pathname === '/api/voice/events' && method === 'GET') {
    streamEvents(req, res);
    return;
  }
  if (pathname === '/api/voice/models/download' && method === 'POST') {
    const body = /** @type {{ ids?: unknown, locale?: string }} */ (await readJsonBody(req).catch(() => ({})));
    let ids = idList(body.ids);
    if (!ids.length) ids = wantedModelIds(await loadVoiceSettings(), body.locale);
    void ensureModels(ids).catch(() => {});
    sendJson(res, 202, { ok: true, ids, ...voiceRuntimeSnapshot() });
    return;
  }
  if (pathname === '/api/voice/models/pause' && method === 'POST') {
    pauseDownloads();
    sendJson(res, 200, { ok: true, ...voiceRuntimeSnapshot() });
    return;
  }
  if (pathname === '/api/voice/models/remove' && method === 'POST') {
    const body = /** @type {{ ids?: unknown }} */ (await readJsonBody(req).catch(() => ({})));
    await voiceEngine.stop();
    await removeModels(idList(body.ids));
    sendJson(res, 200, { ok: true, ...voiceRuntimeSnapshot() });
    return;
  }
  if (pathname === '/api/voice/legacy' && method === 'GET') {
    sendJson(res, 200, await legacyStatus(url.searchParams.get('refresh') === '1'));
    return;
  }
  if (pathname === '/api/voice/legacy/remove' && method === 'POST') {
    const value = await removeLegacyVoice();
    legacyCache = { at: Date.now(), value };
    sendJson(res, 200, value);
    return;
  }
  if (pathname === '/api/voice/warm' && method === 'POST') {
    const body = /** @type {{ locale?: string }} */ (await readJsonBody(req).catch(() => ({})));
    const warmed = await warmEngine(body.locale).catch(() => false);
    sendJson(res, 200, { ok: true, warmed });
    return;
  }
  sendJson(res, 404, { error: 'Not found' });
}

export function createVoiceMiddleware() {
  return async (req, res, next) => {
    const pathname = req.url?.split('?')[0] ?? '';
    if (!pathname.startsWith('/api/voice/')) {
      next();
      return;
    }
    try {
      await handle(req, res, pathname);
    } catch (error) {
      if (!res.headersSent) sendJson(res, 500, { error: error instanceof Error ? error.message : String(error) });
    }
  };
}

/** Delay before a fresh install fetches its voice models, so boot stays quick. */
const BACKGROUND_DOWNLOAD_DELAY_MS = 60_000;

/**
 * At boot: stop a worker the old stack left running, and a minute later fetch
 * the models the settings need once setup is finished. Downloads never block
 * anything: a press of the mic before they finish waits on the same download.
 * @param {{ isOnboardingComplete: () => Promise<boolean>, delayMs?: number }} options
 */
export function startVoiceBackground({ isOnboardingComplete, delayMs = BACKGROUND_DOWNLOAD_DELAY_MS }) {
  void stopLegacyWorker().catch(() => false);
  const timer = setTimeout(async () => {
    try {
      if (!(await isOnboardingComplete())) return;
      const ids = wantedModelIds(await loadVoiceSettings()).filter((id) => !isModelInstalled(id));
      if (ids.length) void ensureModels(ids).catch(() => {});
    } catch {
      // The next use downloads instead.
    }
  }, delayMs);
  timer.unref?.();
  return () => clearTimeout(timer);
}

/** Stop the engine when the server shuts down. */
export function stopVoiceEngine() {
  pauseDownloads();
  return voiceEngine.stop();
}
