/**
 * Continue a chat on another computer: its transcript, its commits and its
 * unfinished changes, copied straight between the two.
 *
 * Either side can start it. The steps are always the same: describe the chat
 * where it lives, plan where it goes, copy, confirm, and only then mark the
 * original as continued elsewhere. Nothing at the source is ever deleted, so a
 * move that fails at any point leaves the chat usable where it was.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { resolveScreenshotPath, writeScreenshot } from '../cdp/paths.js';
import { lockMovingChat, unlockMovingChat } from '../chats/move-state.js';
import { createChatRepository } from '../chats/repository.js';
import { peekProductionChatRuntime } from '../chats/runtime.js';
import { readConfigJson } from '../config/store.js';
import { listProviders } from '../providers/store.js';
import { getAddedFolders, getWorkspaceName } from '../workspace/folders.js';
import { readRepoRemote } from '../workspace/repos.js';
import { ensureDefaultProjectsParent } from '../workspace/browse.js';
import { ComputerError, computerJson, computerRequest } from './client.js';
import { readProjects, repositoryKey } from './feed.js';
import { describeThisComputer } from './identity.js';
import { describeCheckout, freeBytes, packCheckout, prepareMovedCheckout, readHaves, unpackCheckout } from './move-git.js';

const FORMAT = 1;
const COPY_TIMEOUT_MS = 20 * 60_000;
const MAX_HEADER_BYTES = 512 * 1024 * 1024;
const MAX_SCREENSHOT_BYTES = 128 * 1024 * 1024;
/** Room to unpack the bundle, check the files out and still work. */
const SPARE_BYTES = 512 * 1024 * 1024;
const MOVE_ID = /^[0-9a-f]{24}$/;
const SCREENSHOT = /\/api\/browser\/screenshot\/([A-Za-z0-9_-]+)/g;

const refuse = (message, code = 'refused', status = 409) => new ComputerError(message, code, status);
const announce = chatId => { try { peekProductionChatRuntime()?.presentation.changed(chatId); } catch { /* viewers poll too */ } };
export const movedChatId = moveId => `moved-${moveId}`;

function assertMoveId(moveId) {
  if (typeof moveId !== 'string' || !MOVE_ID.test(moveId)) throw refuse('Invalid move.', 'refused', 400);
}

// ── Where the chat lives ─────────────────────────────────────────────────────

function readSource(chatId) {
  const repository = createChatRepository();
  const chat = repository.getChat(chatId);
  return { repository, chat, checkout: chat.worktreeRoot || chat.workspacePath };
}

/** What would go along and what would stay. Changes nothing. */
export async function describeMove(chatId) {
  const { repository, chat, checkout } = readSource(chatId);
  const blocked = repository.moveBlocker(chatId);
  const base = { title: chat.name || 'New chat', providerId: chat.providerId ?? '', modelId: chat.modelId ?? '' };
  if (blocked && blocked.code !== 'busy') throw refuse(blocked.message, blocked.code);
  if (!chat.workspacePath || getAddedFolders(chat.workspacePath).length) throw refuse('This project has several folders. Moving works for projects with one folder.');
  const remote = await readRepoRemote(chat.workspacePath);
  const key = repositoryKey(remote);
  if (!key) throw refuse('This project has no Git remote, so Minnow cannot tell which project it is on the other computer.');
  return { ...base, busy: blocked?.message ?? '', key, workspace: chat.workspacePath, ...await describeCheckout(checkout) };
}

async function readScreenshots(messages) {
  const ids = new Set();
  for (const { message } of messages) for (const match of JSON.stringify(message).matchAll(SCREENSHOT)) ids.add(match[1]);
  const files = [];
  let size = 0, missed = 0;
  for (const id of ids) {
    const file = await resolveScreenshotPath(id);
    const bytes = file ? (await fsp.stat(file)).size : 0;
    if (!file || size + bytes > MAX_SCREENSHOT_BYTES) { missed += file ? 1 : 0; continue; }
    size += bytes;
    files.push({ id, data: (await fsp.readFile(file)).toString('base64') });
  }
  return { files, missed };
}

/** Lock the chat and write everything into one file: length, JSON, Git bundle. */
export async function packMove(chatId, { moveId, haves }, file) {
  assertMoveId(moveId);
  if (!lockMovingChat(chatId, moveId)) throw refuse('This chat is already being moved.');
  const bundle = `${file}.bundle`;
  try {
    const { repository, chat, checkout } = readSource(chatId);
    const described = await describeMove(chatId);
    if (described.busy) throw refuse(described.busy, 'busy');
    const data = repository.exportMovingChat(chatId);
    const packed = await packCheckout(checkout, { moveId, haves: Array.isArray(haves) ? haves : [], file: bundle });
    const screenshots = await readScreenshots(data.messages);
    const header = Buffer.from(JSON.stringify({ format: FORMAT, moveId, key: described.key, title: described.title, packed, ...data,
      screenshots: screenshots.files, movedFrom: { ...pick(describeThisComputer()), chatId, path: chat.worktreeRoot || chat.workspacePath } }));
    if (header.length > MAX_HEADER_BYTES) throw refuse('This chat is too large to move.');
    const length = Buffer.alloc(4);
    length.writeUInt32BE(header.length);
    await fsp.writeFile(file, Buffer.concat([length, header]), { mode: 0o600 });
    await pipeline(fs.createReadStream(bundle), fs.createWriteStream(file, { flags: 'a' }));
    return { lastSeq: data.lastSeq, screenshotsMissed: screenshots.missed };
  } catch (error) {
    unlockMovingChat(chatId, moveId);
    throw error;
  } finally { await fsp.rm(bundle, { force: true }); }
}

const pick = computer => ({ computerId: computer.id, name: computer.name });

export function finishMove(chatId, { moveId, lastSeq, movedTo }) {
  assertMoveId(moveId);
  try {
    createChatRepository().markChatMoved(chatId, movedTo, lastSeq);
    announce(chatId);
  } finally { unlockMovingChat(chatId, moveId); }
}

/** The person chose the older copy, for when the other computer is gone. */
export function useMovedChatAgain(chatId) {
  createChatRepository().clearChatMoved(chatId);
  announce(chatId);
}

export function releaseMove(chatId, moveId) {
  assertMoveId(moveId);
  unlockMovingChat(chatId, moveId);
}

// ── Where the chat goes ──────────────────────────────────────────────────────

async function findProject(key) {
  return (await readProjects({ fresh: true })).find(project => project.remote === key) ?? null;
}

async function resolveModel(providerId, modelId) {
  const { providers } = await listProviders();
  if (providerId && providers.some(provider => provider.id === providerId)) return { providerId, modelId, available: true, replacement: '' };
  const saved = await readConfigJson('default-model.json').catch(() => null);
  const [fallbackProvider = '', fallbackModel = ''] = typeof saved?.value === 'string' ? saved.value.trim().split('\u001f') : [];
  // With nothing to use instead, the chat keeps its own choice, so it is right again if it moves back.
  if (!fallbackProvider || !fallbackModel) return { providerId, modelId, available: false, replacement: '' };
  return { providerId: fallbackProvider, modelId: fallbackModel, available: false, replacement: fallbackModel };
}

export async function planMove({ key, providerId, modelId }) {
  const project = await findProject(key);
  const model = await resolveModel(providerId, modelId);
  return {
    project: project && { path: project.path, name: project.name },
    haves: project ? await readHaves(project.path) : [],
    freeBytes: await freeBytes(project?.path ?? await ensureDefaultProjectsParent()),
    model: { available: model.available, replacement: model.replacement },
  };
}

async function readPackage(file, bundle) {
  const handle = await fsp.open(file, 'r');
  try {
    const { size } = await handle.stat();
    const length = Buffer.alloc(4);
    await handle.read(length, 0, 4, 0);
    const bytes = length.readUInt32BE();
    if (!bytes || bytes > MAX_HEADER_BYTES || bytes + 4 >= size) throw refuse('The copy did not arrive complete.');
    const header = Buffer.alloc(bytes);
    let read = 0;
    while (read < bytes) {
      const result = await handle.read(header, read, bytes - read, 4 + read);
      if (!result.bytesRead) throw refuse('The copy did not arrive complete.');
      read += result.bytesRead;
    }
    await pipeline(fs.createReadStream(file, { start: 4 + bytes }), fs.createWriteStream(bundle, { mode: 0o600 }));
    return JSON.parse(header.toString('utf8'));
  } finally { await handle.close(); }
}

/** Rebuild the chat here from a package. Either all of it is here afterwards, or none. */
export async function receiveMove(file) {
  const bundle = `${file}.in`;
  try {
    const data = await readPackage(file, bundle);
    if (data.format !== FORMAT) throw refuse('Update Minnow on both computers to move chats.', 'incompatible');
    assertMoveId(data.moveId);
    const chatId = movedChatId(data.moveId);
    const project = await findProject(data.key);
    if (!project) throw refuse('This project is not on this computer.');
    const checkout = await unpackCheckout(project.path, { moveId: data.moveId, chatId, title: String(data.title ?? ''), file: bundle, packed: data.packed });
    try {
      const model = await resolveModel(data.chat?.providerId, data.chat?.modelId);
      const chat = createChatRepository().importMovedChat({ messages: data.messages, meta: data.meta, movedFrom: data.movedFrom,
        chat: { ...data.chat, providerId: model.providerId, modelId: model.modelId, id: chatId, workspacePath: project.path, worktreeRoot: checkout.path, gitBranch: checkout.branch } });
      for (const { id, data: bytes } of data.screenshots ?? []) {
        if (/^[A-Za-z0-9_-]+$/.test(id) && !await resolveScreenshotPath(id)) await writeScreenshot(Buffer.from(bytes, 'base64'), id);
      }
      announce(chat.id);
    } catch (error) { await checkout.undo(); throw error; }
    prepareMovedCheckout(project.path, checkout.path);
    return describeReceived(data.moveId);
  } finally { await fsp.rm(bundle, { force: true }); }
}

/** Whether a move already arrived, for a sender that lost the answer. */
export function describeReceived(moveId) {
  assertMoveId(moveId);
  try {
    const chat = createChatRepository().getChat(movedChatId(moveId));
    return { chatId: chat.id, workspacePath: chat.workspacePath, project: getWorkspaceName(chat.workspacePath), branch: chat.gitBranch ?? '' };
  } catch (error) {
    if (error?.code === 'chat_not_found') return { chatId: '' };
    throw error;
  }
}

// ── The two sides of one move ────────────────────────────────────────────────

const here = {
  describe: async chatId => describeMove(chatId),
  plan: async input => planMove(input),
  pack: packMove,
  receive: receiveMove,
  received: async moveId => describeReceived(moveId),
  finish: async (chatId, input) => finishMove(chatId, input),
  release: async (chatId, moveId) => releaseMove(chatId, moveId),
  identity: async () => pick(describeThisComputer()),
};

function there(link) {
  const post = (action, json, timeoutMs = 60_000) => computerJson(link.id, { method: 'POST', path: `/api/computers/move/${action}`, json, timeoutMs });
  return {
    describe: chatId => post('describe', { chatId }),
    plan: input => post('plan', input),
    async pack(chatId, input, file) {
      const body = Buffer.from(JSON.stringify({ chatId, ...input }));
      const response = await computerRequest(link.id, { method: 'POST', path: '/api/computers/move/pack', timeoutMs: COPY_TIMEOUT_MS, body,
        headers: { 'Content-Type': 'application/json', 'Content-Length': body.length, 'Accept-Encoding': 'identity' } });
      if (response.statusCode !== 200) {
        const chunks = [];
        for await (const chunk of response) if (chunks.length < 64) chunks.push(chunk);
        let message = '';
        try { message = JSON.parse(Buffer.concat(chunks).toString('utf8')).error; } catch { /* not JSON */ }
        throw refuse(message || `${link.name} could not copy this chat.`);
      }
      await pipeline(response, fs.createWriteStream(file, { mode: 0o600 }));
      return { lastSeq: Number(response.headers['x-minnow-move-seq']), screenshotsMissed: Number(response.headers['x-minnow-move-missed']) || 0 };
    },
    async receive(file) {
      const { size } = await fsp.stat(file);
      const response = await computerRequest(link.id, { method: 'POST', path: '/api/computers/move/receive', timeoutMs: COPY_TIMEOUT_MS,
        body: fs.createReadStream(file), headers: { 'Content-Type': 'application/octet-stream', 'Content-Length': size, Accept: 'application/json', 'Accept-Encoding': 'identity' } });
      const chunks = [];
      for await (const chunk of response) chunks.push(chunk);
      let payload = null;
      try { payload = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { /* handled below */ }
      if (response.statusCode !== 200 || !payload?.chatId) throw refuse(payload?.error || `${link.name} could not take this chat.`, response.statusCode >= 400 ? 'refused' : 'unreachable');
      return payload;
    },
    received: moveId => post('received', { moveId }),
    finish: (chatId, input) => post('finish', { chatId, ...input }),
    release: (chatId, moveId) => post('release', { chatId, moveId }),
    identity: async () => ({ computerId: link.id, name: link.name }),
  };
}

/** @param {'send' | 'bring'} direction */
const sides = (link, direction) => direction === 'send' ? { from: here, to: there(link) } : { from: there(link), to: here };

/** What the person should know before saying yes. */
export async function previewMove(link, direction, chatId) {
  const { from, to } = sides(link, direction);
  const source = await from.describe(chatId);
  const plan = await to.plan({ key: source.key, providerId: source.providerId, modelId: source.modelId });
  return { title: source.title, busy: source.busy, changedFiles: source.changedFiles, branch: source.branch,
    leftBehind: source.leftBehind, leftBehindCount: source.leftBehindCount, project: plan.project, model: { ...plan.model, id: source.modelId } };
}

export async function moveChat(link, direction, chatId) {
  const { from, to } = sides(link, direction);
  const moveId = crypto.randomBytes(12).toString('hex');
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'minnow-move-'));
  const file = path.join(dir, 'chat');
  let locked = false;
  try {
    const source = await from.describe(chatId);
    if (source.busy) throw refuse(source.busy, 'busy');
    const plan = await to.plan({ key: source.key, providerId: source.providerId, modelId: source.modelId });
    const place = direction === 'send' ? link.name : 'this computer';
    if (!plan.project) throw refuse(`The project is not on ${place} yet.`, 'no_project');
    locked = true;
    const packed = await from.pack(chatId, { moveId, haves: plan.haves }, file);
    const { size } = await fsp.stat(file);
    if (plan.freeBytes !== null && plan.freeBytes < size * 3 + SPARE_BYTES) throw refuse(`There is not enough free disk space on ${place}.`);
    let arrived;
    try { arrived = await to.receive(file); }
    catch (error) {
      // The answer may be lost after the chat arrived. Ask, rather than leave two of them.
      const found = await to.received(moveId).catch(() => null);
      if (!found?.chatId) throw found ? error : refuse(`The connection to ${link.name} was lost. The chat is still here. If a copy appears there, delete it.`, 'unreachable', 502);
      arrived = found;
    }
    const movedTo = { ...await to.identity(), chatId: arrived.chatId };
    let marked = true;
    try { await from.finish(chatId, { moveId, lastSeq: packed.lastSeq, movedTo }); locked = false; }
    catch (error) { marked = false; console.warn('[computers] could not mark the original chat as moved:', error?.message ?? error); }
    return { ...arrived, marked, leftBehind: source.leftBehind, leftBehindCount: source.leftBehindCount, screenshotsMissed: packed.screenshotsMissed };
  } finally {
    if (locked) await from.release(chatId, moveId).catch(() => {});
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
