/** /api/chat-import/*: reads other apps' chats on this computer, so it is only for the person at it. */
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { getProductionChatRuntime, peekProductionChatRuntime } from '../chats/runtime.js';
import { patchSessionState } from '../config/sessions-repo.js';
import { readConfigJson, writeConfigJson } from '../config/store.js';
import { mergeConfigMeta } from '../config/validators.js';
import { jsonBodyErrorStatus, readJsonBody } from '../runtime/json-body.js';
import { getRequestWorkspaceRoot } from '../runtime/path-access.js';
import { ChatImportError, importChatFile, importChats, listImportableChats } from './index.js';

const MAX_FILE_BYTES = 512 * 1024 * 1024;
const MAX_CHATS = 200;

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

const text = value => typeof value === 'string' ? value.slice(0, 1024) : '';
const announce = chatId => { try { peekProductionChatRuntime()?.presentation.changed(chatId); } catch { /* viewers poll too */ } };

const linkedChats = async () => (await getProductionChatRuntime()).linkedChats;

async function receiveFile(req, use) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'minnow-chat-import-'));
  // Only the ending matters: it says whether the file is packed.
  const file = path.join(dir, `chat${text(req.headers['x-file-name']).endsWith('.zst') ? '.jsonl.zst' : '.jsonl'}`);
  let bytes = 0;
  const limit = new Transform({ transform(chunk, _encoding, done) {
    bytes += chunk.length;
    done(bytes > MAX_FILE_BYTES ? new ChatImportError('This file is too large to import.', 413) : null, chunk);
  } });
  try {
    await pipeline(req, limit, fs.createWriteStream(file, { mode: 0o600 }));
    return await use(file);
  } finally { await fsp.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

export function createChatImportMiddleware() {
  return async function chatImportMiddleware(req, res, next) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (!url.pathname.startsWith('/api/chat-import/')) { next(); return; }
    try {
      if (req.minnowAuth?.kind !== 'host') throw new ChatImportError('Import chats on the computer they are saved on.', 403);
      const workspacePath = getRequestWorkspaceRoot();
      const route = `${req.method} ${url.pathname.slice('/api/chat-import/'.length)}`;
      if (route === 'GET chats') { sendJson(res, 200, { chats: await listImportableChats(workspacePath) }); return; }
      if (route === 'POST linked') { sendJson(res, 200, await (await linkedChats()).refresh(workspacePath)); return; }
      if (route === 'PUT linked') {
        const { enabled } = await readJsonBody(req) ?? {};
        if (typeof enabled !== 'boolean') throw new ChatImportError('Choose on or off.');
        await writeConfigJson('config.json', mergeConfigMeta(await readConfigJson('config.json'), { showOtherAppChats: enabled }));
        const removed = enabled ? [] : (await linkedChats()).removeAll();
        if (removed.length) patchSessionState({ deleteChatIds: removed });
        sendJson(res, 200, { enabled }); return;
      }
      if (route === 'POST chats') {
        const body = await readJsonBody(req);
        const ids = Array.isArray(body?.ids) ? body.ids.filter(id => typeof id === 'string') : [];
        if (!ids.length || ids.length > MAX_CHATS) throw new ChatImportError(`Choose between 1 and ${MAX_CHATS} chats.`);
        const results = await importChats(ids, { workspacePath, providerId: text(body.providerId), modelId: text(body.modelId) });
        for (const result of results) if (result.chatId) announce(result.chatId);
        sendJson(res, 200, { results }); return;
      }
      if (route === 'POST file') {
        const result = await receiveFile(req, file => importChatFile(file, { workspacePath,
          providerId: text(url.searchParams.get('providerId')), modelId: text(url.searchParams.get('modelId')) }));
        announce(result.chatId);
        sendJson(res, 200, { results: [result] }); return;
      }
      sendJson(res, 404, { error: 'Not found' });
    } catch (error) {
      if (res.headersSent) { res.destroy(); return; }
      const known = error instanceof ChatImportError;
      if (!known) console.error('[chat-import]', error);
      sendJson(res, known ? error.status : jsonBodyErrorStatus(error, 500), { error: known ? error.message : 'The import failed. Try again.' });
    }
  };
}
