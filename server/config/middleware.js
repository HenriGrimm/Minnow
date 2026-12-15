import { readRememberedModel } from './model-selection.js';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import {
  ensureMinnowLayout,
  ensureMinnowLayoutInitialized,
  getMinnowHome,
} from './home.js';
import {
  readResource,
  writeResource,
  mergeIssuesResource,
  patchResource,
  readConfigJson,
  writeConfigJson,
  updateConfigJson,
  updateResource,
  configFileExists,
  CONFIG_UNCHANGED,
} from './store.js';
import {
  validateSessionState,
  normalizeToolConfig,
  normalizeSubAgentsConfig,
  validateSystemPromptSettings,
  mergeConfigMeta,
} from './validators.js';
import { resolveConfigPath, ALLOWED_CONFIG_FILES } from './paths.js';
import { handleRunsConfigRequest } from '../runs/middleware.js';
import {
  exportSessionStateToJson,
  readChatDetail,
  readChatHistory,
  readSessionRevision,
  serializeSessionSummaries,
  readSessionTokenLedgers,
  searchSessionChats,
} from './sessions-repo.js';
import { acknowledgeSessionsRecovery, getSessionsDb, readSessionMeta, readSessionsRecovery } from './sessions-db.js';
import { revealInSystemExplorer } from '../workspace/reveal-in-explorer.js';
import { withFactoryActivity } from '../chats/factory-activity.js';
import { jsonBodyErrorStatus, readJsonBody as readBoundedJsonBody } from '../runtime/json-body.js';
import { sessionsDbPath } from './sessions-paths.js';
import { updateOnboarding } from './onboarding.js';
import { getTavilyUsage } from '../tools/tavily-usage.js';
import { loadSearchSettings } from '../tools/search-settings.js';

const MAX_MIGRATE_BYTES = 10 * 1024 * 1024;
/** Largest PUT /api/config/issues body. Saves send changed cards only, so this is headroom, not a budget. */
export const ISSUES_PUT_MAX_BYTES = 64 * 1024 * 1024;
// Polls and bulk issue sync can encounter the same damaged file repeatedly.
// Keep returning the error to every caller, but log each damaged version once.
const reportedConfigCorruption = new Map();

const STORAGE_KEYS = {
  sessions: 'minnow-sessions-v1',
  tools: 'minnow.tools',
  systemPrompt: 'minnow.systemPrompt',
};

/**
 * RFC 7386 JSON merge patch: objects merge, `null` deletes, anything else
 * replaces. Lets a settings page change one field without resending (and so
 * overwriting) the whole file.
 * @param {unknown} target
 * @param {unknown} patch
 */
export function applyJsonMergePatch(target, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return patch;
  const base = target && typeof target === 'object' && !Array.isArray(target) ? { ...target } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (value === null) delete base[key];
    else base[key] = applyJsonMergePatch(base[key], value);
  }
  return base;
}

/** Weak validator for a resource body (rules uses it for If-Match). */
function resourceEtag(data) {
  return `"${createHash('sha1').update(JSON.stringify(data ?? null)).digest('base64url')}"`;
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(payload));
}

const gzipAsync = promisify(zlib.gzip);

/**
 * Gzip large answers for clients that accept it: session summaries and a busy
 * chat's transcript run to megabytes, and phones fetch them over Tailscale.
 * @param {import('node:http').IncomingMessage} req
 * @param {import('node:http').ServerResponse} res
 * @param {number} status
 * @param {unknown} payload
 */
async function sendJsonCompressed(req, res, status, payload) {
  return sendSerializedJsonCompressed(req, res, status, JSON.stringify(payload));
}

async function sendSerializedJsonCompressed(req, res, status, body) {
  const accepts = /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''));
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Vary', 'Accept-Encoding');
  if (!accepts || body.length < 64 * 1024) {
    res.end(body);
    return;
  }
  res.setHeader('Content-Encoding', 'gzip');
  res.end(await gzipAsync(body, { level: 1 }));
}

/**
 * @param {object} body
 */
async function handleMigrate(body) {
  const warnings = [];
  const written = [];

  await ensureMinnowLayout();

  const meta = (await readConfigJson('config.json')) ?? {};
  if (meta.migratedFromLocalStorage === true) {
    return { ok: true, skipped: true, migrated: true, written: [], warnings: [] };
  }

  const ls = body?.localStorage && typeof body.localStorage === 'object' ? body.localStorage : {};
  const force = body?.force === true && process.env.MINNOW_DEBUG === '1';

  const migrations = [
    {
      key: 'sessions',
      raw: ls.sessions,
      file: 'sessions/sessions.db',
      parse: (str) => {
        const parsed = JSON.parse(str);
        if (parsed?.conversationArchive || parsed?.kind === 'minnow.conversation-archive') throw new Error('Import a versioned conversation archive through /api/chats/archive/import');
        return validateSessionState(parsed);
      },
      write: async (parsed) => {
        await writeResource('sessions', parsed);
      },
      exists: async () => {
        return fs.existsSync(sessionsDbPath());
      },
    },
    {
      key: 'tools',
      raw: ls.tools,
      file: 'tools.json',
      parse: (str) => normalizeToolConfig(JSON.parse(str)),
      write: async (parsed) => {
        await writeConfigJson('tools.json', parsed);
      },
      exists: async () => configFileExists('tools.json'),
    },
    {
      key: 'systemPrompt',
      raw: ls.systemPrompt,
      file: 'system-prompt.json',
      parse: (str) => validateSystemPromptSettings(JSON.parse(str)),
      write: async (parsed) => {
        await writeConfigJson('system-prompt.json', parsed);
      },
      exists: async () => configFileExists('system-prompt.json'),
    },
  ];

  const keysMigrated = [];

  for (const item of migrations) {
    if (typeof item.raw !== 'string' || !item.raw.trim()) continue;

    try {
      const parsed = item.parse(item.raw);
      if (force === false && (await item.exists()) && meta.migratedFromLocalStorage) {
        warnings.push(`${item.file} already exists; skipped`);
        continue;
      }
      await item.write(parsed);
      written.push(item.file);
      if (item.key === 'sessions') keysMigrated.push(STORAGE_KEYS.sessions);
      if (item.key === 'tools') keysMigrated.push(STORAGE_KEYS.tools);
      if (item.key === 'systemPrompt') keysMigrated.push(STORAGE_KEYS.systemPrompt);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      warnings.push(`${item.key}: ${message}`);
    }
  }

  const hasAnyLocal =
    (typeof ls.sessions === 'string' && ls.sessions.trim()) ||
    (typeof ls.tools === 'string' && ls.tools.trim()) ||
    (typeof ls.systemPrompt === 'string' && ls.systemPrompt.trim());

  if (hasAnyLocal || written.length > 0) {
    await updateConfigJson('config.json', (current) => mergeConfigMeta(current ?? {}, {
      migratedFromLocalStorage: true,
      migratedAt: new Date().toISOString(),
      localStorageKeysMigrated: [
        ...new Set([...(current?.localStorageKeysMigrated ?? []), ...keysMigrated]),
      ],
    }));
  }

  return {
    ok: true,
    migrated: true,
    skipped: false,
    written,
    warnings,
  };
}

/**
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @param {string} pathname
 * @returns {Promise<boolean>}
 */
export async function handleConfigRequest(req, res, pathname) {

  if (req.method === 'OPTIONS') {
    res.statusCode = 204;
    res.end();
    return true;
  }

  try {
    if (pathname === '/api/config/search/tavily-usage' && req.method === 'GET') {
      res.setHeader('Cache-Control', 'no-store');
      try {
        const settings = await loadSearchSettings();
        const refresh = new URL(req.url, 'http://localhost').searchParams.get('refresh') === '1';
        sendJson(res, 200, await getTavilyUsage(settings.tavilyApiKey, refresh));
      } catch (error) {
        sendJson(res, 502, { error: error instanceof Error ? error.message : 'Could not load Tavily usage' });
      }
      return true;
    }
    if (pathname === '/api/config/onboarding' && req.method === 'POST') {
      sendJson(res, 200, await updateOnboarding(await readJsonBody(req)));
      return true;
    }
    if (pathname === '/api/config/default-model') {
      if (req.method === 'GET') {
        sendJson(res, 200, await readRememberedModel());
        return true;
      }
      if (req.method === 'PUT') {
        const body = await readJsonBody(req);
        if (typeof body?.value !== 'string' || body.value.length > 4096) {
          sendJson(res, 400, { error: 'Expected a model selection string' });
          return true;
        }
        const saved = await updateConfigJson('default-model.json', (previous) => ({
          value: body.value.trim(), revision: (Number(previous?.revision) || 0) + 1,
        }));
        sendJson(res, 200, saved);
        return true;
      }
    }
    if (pathname === '/api/config/model-reasoning-defaults') {
      if (req.method === 'GET') {
        sendJson(
          res,
          200,
          (await readConfigJson('model-reasoning-defaults.json')) ?? { defaults: {} },
        );
        return true;
      }
      if (req.method === 'PUT') {
        const body = await readJsonBody(req);
        const input = body?.defaults;
        if (!input || typeof input !== 'object' || Array.isArray(input)) {
          sendJson(res, 400, { error: 'Expected a model reasoning defaults object' });
          return true;
        }
        const entries = Object.entries(input);
        const levels = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
        if (
          entries.length > 512 ||
          entries.some(([key, value]) =>
            !key.trim() || key.length > 4096 || !levels.has(value)
          )
        ) {
          sendJson(res, 400, { error: 'Invalid model reasoning default' });
          return true;
        }
        const saved = { defaults: Object.fromEntries(entries.map(([key, value]) => [key.trim(), value])) };
        await writeConfigJson('model-reasoning-defaults.json', saved);
        sendJson(res, 200, saved);
        return true;
      }
    }
    if (pathname === '/api/config/ping' && req.method === 'GET') {
      await ensureMinnowLayoutInitialized();
      const debug = process.env.MINNOW_DEBUG === '1';
      sendJson(res, 200, {
        ok: true,
        home: '.minnow',
        homeResolved: true,
        ...(debug ? { homePath: getMinnowHome() } : {}),
      });
      return true;
    }

    if (pathname === '/api/config/status' && req.method === 'GET') {
      await ensureMinnowLayout();
      const meta = (await readConfigJson('config.json')) ?? {};
      /** @type {Record<string, unknown>} */
      const status = {
        ok: true,
        storage: 'home',
        migrated: meta.migratedFromLocalStorage === true,
        schemaVersion: meta.schemaVersion ?? 1,
        sessionsStore: 'sqlite',
      };
      try {
        const db = getSessionsDb();
        const failedAt = readSessionMeta(db, 'jsonImportFailedAt');
        if (failedAt) status.jsonImportFailedAt = failedAt;
        const recovery = readSessionsRecovery(db);
        if (recovery) status.sessionsRecovery = recovery;
      } catch {
      }
      sendJson(res, 200, status);
      return true;
    }

    if (pathname === '/api/config/sessions/recovery/ack' && req.method === 'POST') {
      acknowledgeSessionsRecovery(getSessionsDb());
      sendJson(res, 200, { ok: true });
      return true;
    }

    if (pathname === '/api/config/sessions/recovery/reveal' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const recovery = readSessionsRecovery(getSessionsDb());
      if (!recovery?.quarantinePath) {
        sendJson(res, 404, { ok: false, error: 'There is no damaged chat history file to show.' });
        return true;
      }
      try {
        // The desktop shell opens it itself when asked; otherwise the server does.
        const result = await revealInSystemExplorer(recovery.quarantinePath, { skipSpawn: body?.openViaHostShell === true });
        sendJson(res, 200, result);
      } catch (error) {
        sendJson(res, 404, { ok: false, error: error instanceof Error ? error.message : String(error) });
      }
      return true;
    }

    if (pathname === '/api/config/sessions/export-json' && req.method === 'POST') {
      await ensureMinnowLayout();
      const data = exportSessionStateToJson();
      sendJson(res, 200, { ok: true, data });
      return true;
    }

    if (pathname === '/api/config/sessions/summaries' && req.method === 'GET') {
      await ensureMinnowLayoutInitialized();
      const url = new URL(req.url ?? '', 'http://localhost');
      const compact = url.searchParams.get('view') === 'compact';
      const workspace = url.searchParams.get('workspace') ?? undefined;
      const sinceRaw = url.searchParams.get('sinceRevision');
      const sinceRevision = sinceRaw && /^\d+$/.test(sinceRaw) ? Number(sinceRaw) : undefined;
      const body = await serializeSessionSummaries({ workspace, sinceRevision, compact });
      await sendSerializedJsonCompressed(req, res, 200, body);
      return true;
    }

    if (pathname === '/api/config/sessions/usage' && req.method === 'GET') {
      await ensureMinnowLayoutInitialized();
      const chatId = new URL(req.url ?? '', 'http://localhost').searchParams.get('chatId')?.trim();
      let ledgers;
      ledgers = readSessionTokenLedgers(chatId);
      await sendJsonCompressed(req, res, 200, { ledgers });
      return true;
    }

    const historyMatch = pathname.match(/^\/api\/config\/sessions\/history\/([^/]+)$/);
    if (historyMatch && req.method === 'GET') {
      await ensureMinnowLayoutInitialized();
      const chatId = decodeURIComponent(historyMatch[1] ?? '').trim();
      const url = new URL(req.url ?? '', 'http://localhost');
      const offsetRaw = url.searchParams.get('offset');
      const limitRaw = url.searchParams.get('limit');
      const opts = {};
      if (offsetRaw != null && offsetRaw !== '') opts.offset = Number(offsetRaw);
      if (limitRaw != null && limitRaw !== '') opts.limit = Number(limitRaw);
      // `detail=1`: also send what summaries leave out (full runs, ledgers, sub-agent runs).
      const withDetail = url.searchParams.get('detail') === '1';


      await sendJsonCompressed(req, res, 200, {
        chatId,
        history: withFactoryActivity(getSessionsDb(), chatId, readChatHistory(chatId, opts)),
        ...(withDetail ? { detail: readChatDetail(chatId) } : {}),
      });
      return true;
    }

    if (pathname === '/api/config/sessions/search' && req.method === 'GET') {
      await ensureMinnowLayout();
      const url = new URL(req.url ?? '', 'http://localhost');
      const q = url.searchParams.get('q') ?? '';
      const workspace = url.searchParams.get('workspace') ?? undefined;
      const limitRaw = url.searchParams.get('limit');
      const limit = limitRaw != null && limitRaw !== '' ? Number(limitRaw) : 30;
      const match = url.searchParams.get('match');


      sendJson(res, 200, searchSessionChats({ q, workspace, limit, match }));
      return true;
    }

    if (pathname === '/api/config/migrate' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const payload = JSON.stringify(body ?? {});
      if (Buffer.byteLength(payload, 'utf8') > MAX_MIGRATE_BYTES) {
        sendJson(res, 400, { error: 'Migration payload too large' });
        return true;
      }
      const result = await handleMigrate(body);
      sendJson(res, 200, result);
      return true;
    }

    const resourceMatch = pathname.match(
      /^\/api\/config\/(sessions|tools|search|servers|skills|system-prompt|rules|sub-agents|bugs|issues|issues-taxonomy|reviews|appearance|meta)$/,
    );
    if (resourceMatch) {
      const resource = resourceMatch[1];

      if (req.method === 'GET') {
        const data = await readResource(resource);
        // A board that was never saved is an empty answer, not a 404 for devtools to log.
        if (resource === 'issues' && data !== null) {
          // Every open window polls this; an unchanged board answers 304 instead of ~1 MB.
          const body = JSON.stringify(data);
          const etag = `"${createHash('sha1').update(body).digest('base64url')}"`;
          res.setHeader('ETag', etag);
          if (req.headers['if-none-match'] === etag) {
            res.statusCode = 304;
            res.end();
            return true;
          }
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/json');
          res.end(body);
          return true;
        }
        if (resource === 'rules') res.setHeader('ETag', resourceEtag(data));
        sendJson(res, 200, data);
        return true;
      }

      if ((resource === 'skills' || resource === 'tools') && req.method === 'PATCH') {
        const patch = await readJsonBody(req);
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
          sendJson(res, 400, { error: 'Expected a JSON merge patch object' });
          return true;
        }
        const saved = await updateResource(resource, (current) => applyJsonMergePatch(current, patch));
        sendJson(res, 200, { ok: true, data: saved });
        return true;
      }

      if (resource === 'rules' && req.method === 'PUT' && typeof req.headers['if-match'] === 'string') {
        // Optimistic concurrency: a save built on a stale (or never loaded) copy
        // is refused instead of replacing rules another window just saved.
        const body = await readJsonBody(req);
        const ifMatch = req.headers['if-match'];
        let conflict = null;
        const saved = await updateResource('rules', (current) => {
          if (resourceEtag(current) !== ifMatch) {
            conflict = current;
            return CONFIG_UNCHANGED;
          }
          return body;
        });
        if (conflict) {
          res.setHeader('ETag', resourceEtag(conflict));
          sendJson(res, 409, { error: 'Rules changed since they were loaded', data: conflict });
          return true;
        }
        res.setHeader('ETag', resourceEtag(saved));
        sendJson(res, 200, { ok: true, data: saved });
        return true;
      }

      if (resource === 'sub-agents' && req.method === 'PATCH') {
        const patch = await readJsonBody(req);
        const saved = await updateConfigJson('sub-agents.json', (current) => {
          const merged = { ...(current || {}), ...patch };
          for (const [key, value] of Object.entries(patch)) if (value === null) delete merged[key];
          if (patch.types) {
            merged.types = { ...(current?.types || {}) };
            for (const [id, row] of Object.entries(patch.types)) merged.types[id] = { ...merged.types[id], ...row };
          }
          return normalizeSubAgentsConfig(merged).config;
        });
        const { resetSubAgentServerConfigCache } = await import('../sub-agents/config.js');
        resetSubAgentServerConfigCache();
        sendJson(res, 200, { ok: true, data: saved });
        return true;
      }

      if (req.method === 'PUT') {
        // Issues saves are bounded on purpose: the cap is far above any real
        // board (saves send only changed cards), and a body past it is a 413
        // the client can name, not an unbounded buffer.
        const body = resource === 'issues'
          ? await readBoundedJsonBody(req, ISSUES_PUT_MAX_BYTES).catch((error) => {
            if (jsonBodyErrorStatus(error) !== 413) throw error;
            throw Object.assign(
              new Error(`Issues save exceeds ${ISSUES_PUT_MAX_BYTES / (1024 * 1024)} MB`),
              { statusCode: 413 },
            );
          })
          : await readJsonBody(req);
        const sessionReceipt = resource === 'sessions';
        const saved = resource === 'issues' && body?.state && Object.hasOwn(body, 'base')
          ? await mergeIssuesResource(body.base, body.state)
          : await writeResource(resource, body, { sessionReceipt });
        const payload = { ok: true, data: sessionReceipt ? saved.state : saved };
        if (sessionReceipt) {
          payload.revision = saved.revision;
          if (Object.keys(saved.chatPresentationRevisions ?? {}).length) payload.chatPresentationRevisions = saved.chatPresentationRevisions;
        }
        sendJson(res, 200, payload);
        return true;
      }

      if (req.method === 'PATCH' || req.method === 'POST') {
        if (resource !== 'sessions') {
          sendJson(res, 405, { error: 'Method not allowed' });
          return true;
        }
        const body = await readJsonBody(req);
        const result = await patchResource(resource, body);
        sendJson(res, 200, result);
        return true;
      }
    }

    if (pathname.startsWith('/api/config/runs')) {
      return handleRunsConfigRequest(req, res, pathname);
    }

    const fileMatch = pathname === '/api/config/file';
    if (fileMatch) {
      const url = new URL(req.url ?? '', 'http://localhost');
      const key = url.searchParams.get('key') ?? '';

      if (req.method === 'GET') {
        try {
          resolveConfigPath(key);
        } catch {
          sendJson(res, 400, { error: 'Invalid config path' });
          return true;
        }
        // A file that has not been written yet reads as null: first runs are not errors.
        sendJson(res, 200, await readConfigJson(key));
        return true;
      }

      if (req.method === 'PUT') {
        try {
          resolveConfigPath(key);
        } catch {
          sendJson(res, 400, { error: 'Invalid config path' });
          return true;
        }
        const body = await readJsonBody(req);
        if (key === 'onboarding.json') {
          await updateOnboarding({ action: 'save', state: body });
          sendJson(res, 200, { ok: true });
          return true;
        }
        await writeConfigJson(key, body);
        sendJson(res, 200, { ok: true });
        return true;
      }
    }

    if (pathname.startsWith('/api/config/') && pathname.includes('..')) {
      sendJson(res, 400, { error: 'Invalid config path' });
      return true;
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const statusCode =
      err && typeof err === 'object' && 'statusCode' in err
        ? Number(/** @type {{ statusCode: number }} */ (err).statusCode)
        : undefined;
    if (statusCode === 413) {
      sendJson(res, 413, { error: message });
      return true;
    }
    if (statusCode === 409) {
      const revision =
        err && typeof err === 'object' && 'revision' in err
          ? Number(/** @type {{ revision: number }} */ (err).revision)
          : undefined;
      const conflictingChatIds = err && typeof err === 'object' && 'conflictingChatIds' in err
        ? /** @type {{ conflictingChatIds: string[] }} */ (err).conflictingChatIds
        : undefined;
      const presentation = err && typeof err === 'object' && 'presentationConflict' in err ? {
        presentationConflict: err.presentationConflict, chatPresentationRevisions: err.chatPresentationRevisions,
      } : {};
      sendJson(res, 409, { error: message, ...(revision != null ? { revision } : {}),
        ...(conflictingChatIds ? { conflictingChatIds } : {}), ...presentation });
      return true;
    }
    if (message === 'Invalid config path' || message.includes('Invalid config')) {
      sendJson(res, 400, { error: 'Invalid config path' });
      return true;
    }
    if (statusCode === 400) {
      sendJson(res, 400, { error: message });
      return true;
    }
    if (err?.code === 'CONFIG_JSON_CORRUPT') {
      if (reportedConfigCorruption.get(err.configKey) !== err.fingerprint) {
        reportedConfigCorruption.set(err.configKey, err.fingerprint);
        console.error('[config]', message);
      }
    } else {
      console.error('[config]', message);
    }
    sendJson(res, 500, { error: message });
    return true;
  }

  if (pathname === '/api/config/lsp') {
    return false;
  }

  if (pathname.startsWith('/api/config')) {
    sendJson(res, 404, { error: 'Not found' });
    return true;
  }

  return false;
}

export function createConfigMiddleware() {
  return async (req, res, next) => {
    const url = req.url?.split('?')[0] ?? '';
    if (!url.startsWith('/api/config')) {
      next();
      return;
    }

    const handled = await handleConfigRequest(req, res, url);
    if (!handled) {
      next();
    }
  };
}

export { ALLOWED_CONFIG_FILES, resolveConfigPath };
