/**
 * /api/computers/*. The feed, the clone request, the steps of a move and the
 * way back are for computers that connect to this one; everything else is only for the person
 * at this computer, so no connected device can reach through to a third one.
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createConnectSession } from '../auth/pairing.js';
import { getDevice } from '../auth/device-store.js';
import { createChatRepository } from '../chats/repository.js';
import { getProductionChatRuntime } from '../chats/runtime.js';
import { getConnectTargets } from '../remote/ingress-manager.js';
import { readJsonBody } from '../runtime/json-body.js';
import { ensureDefaultProjectsParent } from '../workspace/browse.js';
import { cloneWorkspaceRepository } from '../workspace/clone.js';
import { readRepoRemote } from '../workspace/repos.js';
import { touchRecentWorkspacePath } from '../workspace/root.js';
import { ComputerError, computerJson } from './client.js';
import { addComputer, inspectComputer, offerWayBack, removeComputer } from './connect.js';
import { MAX_WAIT_MS, readProjects, repositoryKey, waitForFeed } from './feed.js';
import { COMPUTER_PROTOCOL, describeThisComputer } from './identity.js';
import { describeMove, describeReceived, finishMove, moveChat, packMove, planMove, previewMove, receiveMove, releaseMove, useMovedChatAgain } from './move.js';
import { answerLeadExchange, LEAD_EXCHANGE_PATH } from './lead-exchange.js';
import { createViewLink, holdLaunch } from './proxy.js';
import { getLink, publicLink, updateLink } from './store.js';
import { computersChanged, retryComputer, waitForComputers } from './watch.js';

const MAX_BODY_BYTES = 1024 * 1024;
/** Up to 32 messages of 24 KB each, and what the other computer's chats are doing. */
const MAX_LEAD_BYTES = 8 * 1024 * 1024;
const CLONE_TIMEOUT_MS = 6 * 60_000;

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

function abortOnClose(res) {
  const stop = new AbortController();
  res.once('close', () => stop.abort());
  return stop.signal;
}

const text = (value, max) => typeof value === 'string' && value.length <= max ? value.trim() : '';

/** A clone address without any name or password saved in it. */
function shareableRemote(url) {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'ssh:') parsed.username = '';
    parsed.password = '';
    return parsed.href;
  } catch { return url; }
}

/** A project here that is a clone of the same repository, cloning it first when there is none. */
async function openOrCloneProject(remoteUrl, key) {
  const existing = (await readProjects({ fresh: true })).find(project => project.remote === key);
  if (existing) return existing;
  const created = await cloneWorkspaceRepository(await ensureDefaultProjectsParent(), null, remoteUrl);
  await touchRecentWorkspacePath(created.path);
  const added = (await readProjects({ fresh: true })).find(project => project.path === created.path);
  return added ?? { path: created.path, name: created.path.split(/[\\/]/).at(-1), remote: key };
}

function parseLaunch(value) {
  if (!value || typeof value !== 'object') return null;
  const launch = { workspace: text(value.workspace, 4096), chatId: text(value.chatId, 160), draft: typeof value.draft === 'string' ? value.draft.slice(0, 200_000) : '' };
  return launch.workspace || launch.chatId || launch.draft ? launch : null;
}

/** One side of a move, for the connected computer that is running it. */
async function handleMoveStep(step, req, res) {
  if (step === 'receive' || step === 'pack') {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'minnow-move-'));
    try {
      const file = path.join(dir, 'chat');
      if (step === 'receive') {
        await pipeline(req, fs.createWriteStream(file, { mode: 0o600 }));
        sendJson(res, 200, await receiveMove(file));
        return;
      }
      const { chatId, ...input } = await readJsonBody(req, MAX_BODY_BYTES);
      const packed = await packMove(text(chatId, 160), input, file);
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store', 'Content-Length': (await fsp.stat(file)).size,
        'X-Minnow-Move-Seq': String(packed.lastSeq), 'X-Minnow-Move-Missed': String(packed.screenshotsMissed) });
      await pipeline(fs.createReadStream(file), res);
    } finally { await fsp.rm(dir, { recursive: true, force: true }).catch(() => {}); }
    return;
  }
  const body = await readJsonBody(req, MAX_BODY_BYTES);
  const chatId = text(body?.chatId, 160);
  if (step === 'describe') sendJson(res, 200, await describeMove(chatId));
  else if (step === 'plan') sendJson(res, 200, await planMove({ key: text(body?.key, 1024), providerId: text(body?.providerId, 160), modelId: text(body?.modelId, 512) }));
  else if (step === 'received') sendJson(res, 200, describeReceived(body?.moveId));
  else if (step === 'release') { releaseMove(chatId, body?.moveId); sendJson(res, 200, { ok: true }); }
  else if (step === 'finish') { finishMove(chatId, { moveId: body?.moveId, lastSeq: body?.lastSeq, movedTo: body?.movedTo ?? {} }); sendJson(res, 200, { ok: true }); }
  else sendJson(res, 404, { error: 'Not found' });
}

/** The list of computers still shows when chats cannot start. */
async function readSharedLeads() {
  try { return (await getProductionChatRuntime()).leadSharing.overview(); }
  catch { return { shares: [], leads: [], leadChats: [] }; }
}

/** @returns {import('connect').NextHandleFunction} */
export function createComputersMiddleware() {
  return async function computersMiddleware(req, res, next) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const { pathname } = url;
    if (pathname !== '/api/computers' && !pathname.startsWith('/api/computers/')) { next(); return; }
    const method = req.method ?? 'GET';
    const waitMs = Math.min(Number(url.searchParams.get('wait')) || 0, MAX_WAIT_MS);
    try {
      if (pathname === '/api/computers/feed' && method === 'GET') {
        if (Number(url.searchParams.get('v')) !== COMPUTER_PROTOCOL) { sendJson(res, 404, { error: 'Unsupported version' }); return; }
        sendJson(res, 200, await waitForFeed({ since: url.searchParams.get('since') ?? '', waitMs, signal: abortOnClose(res) }));
        return;
      }
      if (pathname === '/api/computers/clone' && method === 'POST') {
        const body = await readJsonBody(req, MAX_BODY_BYTES);
        const key = text(body?.key, 1024), remoteUrl = text(body?.remoteUrl, 4096);
        if (!key || !remoteUrl) { sendJson(res, 400, { error: 'Send a repository to clone.' }); return; }
        sendJson(res, 200, { project: await openOrCloneProject(remoteUrl, key) });
        return;
      }
      if (pathname === '/api/computers/way-back' && method === 'POST') {
        // Only a connected computer may offer itself, and only itself.
        const computerId = req.minnowAuth?.kind === 'device' ? getDevice(req.minnowAuth.deviceId)?.computerId : null;
        if (!computerId) { sendJson(res, 403, { error: 'Only a connected computer can do this.' }); return; }
        const body = await readJsonBody(req, MAX_BODY_BYTES);
        const link = await addComputer({ input: text(body?.link, 4096), expectedId: computerId });
        sendJson(res, 200, { computer: { id: link.id, name: link.name } });
        return;
      }

      if (pathname === LEAD_EXCHANGE_PATH && method === 'POST') {
        if (Number(url.searchParams.get('v')) !== COMPUTER_PROTOCOL) { sendJson(res, 404, { error: 'Unsupported version' }); return; }
        const computerId = req.minnowAuth?.kind === 'device' ? getDevice(req.minnowAuth.deviceId)?.computerId : null;
        if (!computerId) { sendJson(res, 403, { error: 'Only a connected computer can do this.', code: 'refused' }); return; }
        const frame = await readJsonBody(req, MAX_LEAD_BYTES);
        const { leadSharing } = await getProductionChatRuntime();
        sendJson(res, 200, await answerLeadExchange(leadSharing, computerId, frame, { signal: abortOnClose(res) }));
        return;
      }

      if (pathname === '/api/computers/leads' && method === 'GET') {
        // Phones and computers viewing this one show where the Lead is; the list of computers stays with the host.
        const { leads, leadChats } = await readSharedLeads();
        sendJson(res, 200, { leads, leadChats });
        return;
      }

      const moveStep = /^\/api\/computers\/move\/([a-z]+)$/.exec(pathname)?.[1];
      if (moveStep && method === 'POST') { await handleMoveStep(moveStep, req, res); return; }

      if (req.minnowAuth?.kind !== 'host') { sendJson(res, 403, { error: 'Host session required' }); return; }
      if (pathname === '/api/computers/moved' && method === 'DELETE') {
        useMovedChatAgain(url.searchParams.get('chat') ?? '');
        sendJson(res, 200, { ok: true });
        return;
      }

      if (pathname === '/api/computers' && method === 'GET') {
        const list = await waitForComputers({ since: Number(url.searchParams.get('since')) || 0, waitMs, signal: abortOnClose(res) });
        sendJson(res, 200, { ...list, self: describeThisComputer(), ...await readSharedLeads() });
        return;
      }
      if (pathname === '/api/computers/inspect' && method === 'POST') {
        sendJson(res, 200, await inspectComputer((await readJsonBody(req, MAX_BODY_BYTES))?.input));
        return;
      }
      if (pathname === '/api/computers' && method === 'POST') {
        const body = await readJsonBody(req, MAX_BODY_BYTES);
        const link = await addComputer({ input: text(body?.input, 4096), code: text(body?.code, 16), expectedId: text(body?.expectedId, 64) });
        sendJson(res, 201, { computer: publicLink(link), canOfferWayBack: getConnectTargets().length > 0 });
        return;
      }
      if (pathname === '/api/computers/repository' && method === 'GET') {
        const workspace = url.searchParams.get('workspace') ?? '';
        sendJson(res, 200, { remote: repositoryKey(workspace ? await readRepoRemote(workspace) : null) });
        return;
      }

      const match = /^\/api\/computers\/([0-9a-f]{24})(?:\/(open|retry|way-back|clone|send|bring|main-lead))?$/.exec(pathname);
      const sharedId = /^\/api\/computers\/([0-9a-f]{24})\/lead$/.exec(pathname)?.[1];
      if (sharedId && method === 'POST') {
        // Also for a computer that connected to this one, which has no link here.
        const body = await readJsonBody(req, MAX_BODY_BYTES);
        if (typeof body?.on !== 'boolean') { sendJson(res, 400, { error: 'Turn the shared Lead on or off.' }); return; }
        const { leadSharing, leadExchange } = await getProductionChatRuntime();
        await leadSharing.setShared(sharedId, body.on, (await getLink(sharedId))?.name);
        void leadExchange?.check();
        computersChanged();
        sendJson(res, 200, leadSharing.overview());
        return;
      }
      if (!match) { sendJson(res, 404, { error: 'Not found' }); return; }
      const [, id, action] = match;
      const link = await getLink(id);
      if (!link) throw new ComputerError('This computer is not in your list.', 'unknown', 404);
      if (!action && method === 'PATCH') {
        const body = await readJsonBody(req, MAX_BODY_BYTES);
        const name = body?.name === undefined ? link.name : text(body.name, 80);
        if (!name) { sendJson(res, 400, { error: 'Enter a name.' }); return; }
        const allowLan = typeof body?.allowLan === 'boolean' ? body.allowLan : link.allowLan;
        const updated = await updateLink(id, current => current && { ...current, name, allowLan });
        void getProductionChatRuntime().then(runtime => runtime.leadExchange?.check()).catch(() => {});
        computersChanged();
        sendJson(res, 200, { computer: updated && publicLink(updated) });
        return;
      }
      if (!action && method === 'DELETE') { sendJson(res, 200, await removeComputer(id)); return; }
      if (method !== 'POST') { sendJson(res, 405, { error: 'Method not allowed' }); return; }
      if (action === 'retry') { retryComputer(id); sendJson(res, 200, { retrying: true }); return; }
      if (action === 'open') {
        const launch = parseLaunch((await readJsonBody(req, MAX_BODY_BYTES))?.launch);
        // The link loads the page; the fragment moves a page that is already open.
        sendJson(res, 200, { ...await createViewLink(id, { launch }), ...(launch ? { hash: holdLaunch(id, launch) } : {}), name: link.name });
        return;
      }
      if (action === 'way-back') {
        const target = getConnectTargets()[0];
        if (!target) { sendJson(res, 409, { error: 'Turn on home network or Anywhere access on this computer first.', code: 'no_remote_access' }); return; }
        const session = createConnectSession();
        sendJson(res, 200, await offerWayBack(id, `${new URL(target.url).origin}/connect#t=${session.ticket}`));
        return;
      }
      const body = await readJsonBody(req, MAX_BODY_BYTES);
      if (action === 'main-lead') {
        sendJson(res, 200, await computerJson(id, { method: 'POST', timeoutMs: 30_000,
          path: `/api/chats/${encodeURIComponent(text(body?.chatId, 160))}/lead?workspace=${encodeURIComponent(text(body?.workspace, 4096))}`,
          headers: { 'X-Minnow-Chat-Protocol': '1' }, json: { main: true } }));
        return;
      }
      if (action === 'send' || action === 'bring') {
        const chatId = text(body?.chatId, 160);
        sendJson(res, 200, body?.preview === true ? await previewMove(link, action, chatId) : await moveChat(link, action, chatId));
        return;
      }
      const remote = await readRepoRemote(text(body?.workspace, 4096));
      const key = repositoryKey(remote);
      if (!key) { sendJson(res, 409, { error: 'This project has no Git remote, so it cannot be cloned on the other computer.' }); return; }
      sendJson(res, 200, await computerJson(id, { method: 'POST', path: '/api/computers/clone', timeoutMs: CLONE_TIMEOUT_MS,
        json: { key, remoteUrl: shareableRemote(remote.url) } }));
    } catch (error) {
      if (res.headersSent) { res.destroy(); return; }
      const status = error?.statusCode ?? 500;
      sendJson(res, status, { error: error instanceof Error ? error.message : 'Something went wrong.', ...(error?.code ? { code: String(error.code) } : {}) });
    }
  };
}
