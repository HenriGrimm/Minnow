/**
 * `/api/models/engines/*` and `/api/models/download-plan`: which engine runs what,
 * and setting engines up. Changing a runtime is for the computer running Minnow.
 */

import { getRequestIngress } from '../network/ingress.js';
import { ENGINE_LABELS } from '../../src/models/engine-ids.mjs';
import { getInstallStatus as getMlxStatus, isMlxSupported } from '../servers/mlx-lm.js';
import { planDownload } from './download-plan.js';
import { assertNoSplashModels } from './engine-updates.js';
import { getDefaultEngine, resolveEngine, setDefaultEngine } from './engine-resolver.js';
import { cancelEngineSetup, setUpEngine, subscribeEngineSetup } from './engine-setup.js';
import { resolveLibraryCachedTarget } from './library-binding.js';
import { resolveLlamaServer } from './llama-runtime.js';
import { clearSplashCompatibility } from './splash/compat.js';
import { getSplashInstallJob, getSplashStatus, installSplash, readSplashNotices, rollbackSplash, uninstallSplash } from './splash/runtime.js';

const RESOLVE_LIMIT = 200;
const RESOLVE_PARALLEL = 4;

function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

const isHost = (req) => getRequestIngress(req) === 'loopback' && (!req.minnowAuth || req.minnowAuth.kind === 'host');

/** What the browser needs. The contract stays on the server. */
function publicSplashStatus(status) {
  const { contract, ...rest } = status;
  return { ...rest, families: Object.keys(contract?.families ?? {}), job: getSplashInstallJob() };
}

export async function describeEngines() {
  const [preferred, splash, llama, mlx] = await Promise.all([getDefaultEngine(), getSplashStatus(), resolveLlamaServer(), getMlxStatus()]);
  return {
    default: preferred,
    splash: publicSplashStatus(splash),
    engines: [
      // Only offered where it can run: never on Windows, Linux or an older Mac.
      ...(splash.supported ? [{ id: 'splash', label: ENGINE_LABELS.splash, installed: splash.installed, version: splash.version }] : []),
      { id: 'llama-cpp', label: ENGINE_LABELS['llama-cpp'], installed: Boolean(llama.path), version: null },
      ...(isMlxSupported() ? [{ id: 'mlx-lm', label: ENGINE_LABELS['mlx-lm'], installed: mlx.installed === true, version: mlx.version }] : []),
    ],
  };
}

/** Resolve only models the scanner lists, never a path a client sends. */
async function targetFor(libraryId) {
  if (typeof libraryId !== 'string' || !libraryId.trim()) throw new Error('libraryId is required');
  const target = await resolveLibraryCachedTarget(libraryId.trim());
  if (!target) throw new Error('Model not found in My models. Rescan local folders and try again.');
  return target;
}

async function resolveMany(ids) {
  const queue = [...new Set(ids)].slice(0, RESOLVE_LIMIT);
  const engines = {};
  await Promise.all(Array.from({ length: Math.min(RESOLVE_PARALLEL, queue.length) }, async () => {
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
      try {
        const target = await targetFor(id);
        engines[id] = await resolveEngine({ modelPath: target.modelPath, libraryId: id });
      } catch (err) {
        engines[id] = { error: err instanceof Error ? err.message : String(err) };
      }
    }
  }));
  return engines;
}

const APPROVABLE = ['splash', 'llama-cpp', 'mlx-lm', 'assistant'];

/**
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @param {string} pathname
 * @param {(req: import('http').IncomingMessage) => Promise<any>} readJsonBody
 * @returns {Promise<boolean>}
 */
export async function handleEngineRequest(req, res, pathname, readJsonBody) {
  if (pathname === '/api/models/download-plan' && req.method === 'GET') {
    try {
      const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
      send(res, 200, await planDownload({ repoId: params.get('repo') ?? '', filename: params.get('file') ?? undefined, format: params.get('format') === 'mlx' ? 'mlx' : 'gguf' }));
    } catch (err) {
      send(res, 502, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }
  if (!/^\/api\/models\/engines(?:$|\/(?:default|resolve|setup|splash)(?:\/|$))/.test(pathname)) return false;

  try {
    if (pathname === '/api/models/engines' && req.method === 'GET') {
      send(res, 200, await describeEngines());
      return true;
    }
    if (pathname === '/api/models/engines/resolve' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (Array.isArray(body.libraryIds)) send(res, 200, { engines: await resolveMany(body.libraryIds.filter((id) => typeof id === 'string')) });
      else {
        const target = await targetFor(body.libraryId);
        send(res, 200, await resolveEngine({ modelPath: target.modelPath, libraryId: body.libraryId, engine: body.engine, needs: { vision: body.vision === true } }));
      }
      return true;
    }
    if (pathname === '/api/models/engines/setup/stream' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      const unsubscribe = subscribeEngineSetup((job) => res.write(`data: ${JSON.stringify(job)}\n\n`));
      req.on('close', unsubscribe);
      return true;
    }
    if (pathname === '/api/models/engines/splash/notices' && req.method === 'GET') {
      send(res, 200, await readSplashNotices());
      return true;
    }

    if (!isHost(req)) {
      send(res, 403, { error: 'Manage engines on the computer running Minnow.' });
      return true;
    }
    if (pathname === '/api/models/engines/default' && req.method === 'PUT') {
      const { engine } = await readJsonBody(req);
      if (engine === 'splash' && !(await getSplashStatus()).supported) throw new Error((await getSplashStatus()).reason);
      if (engine === 'mlx-lm' && !isMlxSupported()) throw new Error('MLX requires a supported Apple silicon Mac.');
      await setDefaultEngine(engine);
      send(res, 200, await describeEngines());
      return true;
    }
    if (pathname === '/api/models/engines/setup' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const target = await targetFor(body.libraryId);
      const parts = (Array.isArray(body.parts) ? body.parts : []).filter((part) => APPROVABLE.includes(part));
      send(res, 200, await setUpEngine({ modelPath: target.modelPath, libraryId: body.libraryId, ...(body.engine ? { engine: body.engine } : {}) }, parts));
      return true;
    }
    if (pathname === '/api/models/engines/setup/cancel' && req.method === 'POST') {
      const body = await readJsonBody(req);
      send(res, 200, { ok: cancelEngineSetup(String(body.libraryId ?? '')) });
      return true;
    }
    const action = /^\/api\/models\/engines\/splash\/(install|repair|rollback|uninstall|recheck)$/.exec(pathname)?.[1];
    if (action && req.method === 'POST') {
      if (action === 'recheck') await clearSplashCompatibility();
      else {
        if (action !== 'install') await assertNoSplashModels();
        if (action === 'install') await installSplash();
        else if (action === 'repair') await installSplash({ reinstall: true });
        else if (action === 'rollback') await rollbackSplash();
        else await uninstallSplash();
      }
      send(res, 200, publicSplashStatus(await getSplashStatus()));
      return true;
    }
    send(res, 405, { error: 'Method not allowed' });
  } catch (err) {
    send(res, 400, { error: err instanceof Error ? err.message : String(err), ...(err?.code ? { code: err.code } : {}) });
  }
  return true;
}
