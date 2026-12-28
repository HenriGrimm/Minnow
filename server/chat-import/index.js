/** Bring chats from Claude Code, Codex or a written-down chat into this project. */
import { randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { checkoutKey } from '../chats/checkout-identity.js';
import { createChatRepository } from '../chats/repository.js';
import { getMinnowHome } from '../config/home-path.js';
import { normalizeCompactionCheckpoint, emptyCompactionState, formatCompactionSummary, MAX_SUMMARY_BUDGET_TOKENS, toPersistedCompaction } from '../runner/compaction/index.js';
import * as chatFile from './chat-file.js';
import * as claudeCode from './claude-code.js';
import * as codex from './codex.js';
import { readRecords, statFile } from './lines.js';

export const SOURCES = { claude: { ...claudeCode, name: 'Claude Code' }, codex: { ...codex, name: 'Codex' } };
/** The newest chats of each app. Older ones can still be opened as a file. */
const MAX_LISTED = 1000;
const READERS = 16;
const TITLE_CHARS = 120;

export class ChatImportError extends Error {
  constructor(message, status = 400) { super(message); this.name = 'ChatImportError'; this.status = status; }
}

/** What a file said last time, until it changes. @type {Map<string, { stamp: string, about: any }>} */
const described = new Map();

export const oneLine = text => {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > TITLE_CHARS ? `${flat.slice(0, TITLE_CHARS - 1)}…` : flat;
};

export const isInside = (child, parent) => { const from = checkoutKey(parent), to = checkoutKey(child); return to === from || to.startsWith(from + path.sep); };

/** Claude Code saves the turns Minnow itself runs through it. Those chats are already here. */
async function isOwnFolder(cwd) {
  const home = getMinnowHome(), real = await fsp.realpath(home).catch(() => home);
  return [home, real].some(root => isInside(cwd, path.join(root, 'cli-sessions')) || isInside(cwd, path.join(root, 'tmp')));
}

async function mapLimited(items, work) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(READERS, items.length) }, async () => {
    while (next < items.length) { const at = next++; results[at] = await work(items[at]); }
  }));
  return results;
}

export async function listSource(id, source = SOURCES[id]) {
  const [files, titles] = await Promise.all([source.listFiles(), source.readTitles?.()]);
  const stats = await mapLimited(files, async entry => ({ ...entry, stat: await statFile(entry.file) }));
  const newest = stats.filter(entry => entry.stat?.size).sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs).slice(0, MAX_LISTED);
  const rows = await mapLimited(newest, async ({ sessionId, file, stat }) => {
    const stamp = `${stat.mtimeMs}:${stat.size}`;
    let known = described.get(file);
    if (known?.stamp !== stamp) {
      // One unreadable file must not hide the others.
      known = { stamp, about: await source.describe(file, stat.size).catch(() => null) };
      described.set(file, known);
    }
    const { about } = known;
    if (!about || about.cwd && await isOwnFolder(about.cwd)) return null;
    return { id: `${id}:${sessionId}`, source: id, sessionId, file, title: oneLine(titles?.get(sessionId) || about.title) || 'Untitled chat', cwd: about.cwd,
      automated: about.automated === true, updatedAt: Math.round(stat.mtimeMs) };
  });
  return rows.filter(Boolean);
}

export async function listImportableChats(workspacePath) {
  const lists = await Promise.all(Object.keys(SOURCES).map(id => listSource(id)));
  const imported = new Map(createChatRepository().listImportedChats()
    .filter(row => row.workspacePath && checkoutKey(row.workspacePath) === checkoutKey(workspacePath))
    .map(row => [`${row.source}:${row.sessionId}`, row.chatId]));
  return lists.flat().sort((a, b) => b.updatedAt - a.updatedAt).map(({ file: _file, sessionId: _sessionId, automated: _automated, ...row }) => ({
    ...row, inProject: Boolean(row.cwd) && isInside(row.cwd, workspacePath), ...(imported.has(row.id) ? { chatId: imported.get(row.id) } : {}) }));
}

/** The source's summary keeps standing in for what it covered, as it did there. */
export function withSummary({ messages, summary }, sourceName) {
  if (!summary) return { messages };
  const { text, after } = summary;
  const turns = messages.slice(0, after).filter(row => row.role === 'user').length;
  const state = { ...emptyCompactionState(), handover: text,
    folded: { fromRow: after ? 0 : null, throughRow: after ? after - 1 : null, turns, rows: after } };
  const checkpoint = normalizeCompactionCheckpoint({ foldThroughRow: after - 1, state, trigger: 'manual',
    summary: formatCompactionSummary(state, { budgetTokens: MAX_SUMMARY_BUDGET_TOKENS }) });
  const notice = { role: 'context', policy: 'compact', droppedTurns: turns, importedFrom: sourceName, summaryText: checkpoint.summary,
    createdAt: (messages.slice(0, after).findLast(row => row.createdAt) ?? messages.find(row => row.createdAt))?.createdAt ?? Date.now(), compaction: toPersistedCompaction(checkpoint) };
  return { messages: [...messages.slice(0, after), notice, ...messages.slice(after)], compaction: checkpoint };
}

function save(parsed, { source, sourceName, sessionId, title, workspacePath, providerId, modelId }) {
  if (!parsed.messages.length) throw new ChatImportError('This chat has no messages to import.');
  const { messages, compaction } = withSummary(parsed, sourceName);
  const id = `imported-${randomUUID()}`;
  const chat = createChatRepository().importExternalChat({
    chat: { id, name: oneLine(title || parsed.title || parsed.messages.find(row => row.role === 'user')?.content) || 'Imported chat', workspacePath, providerId, modelId },
    messages: messages.map((message, index) => ({ ...message, messageId: `imported-message-${index}` })), compaction,
    lastMessageAt: messages.findLast(row => row.createdAt)?.createdAt,
    importedFrom: { source, sessionId, name: sourceName, cwd: parsed.cwd, at: Date.now() },
  });
  return { chatId: chat.id, title: chat.name };
}

/** Each chat on its own, so one that cannot be read does not stop the rest. */
export async function importChats(ids, options) {
  const wanted = new Set(ids);
  const rows = (await Promise.all(Object.keys(SOURCES).map(id => listSource(id)))).flat().filter(row => wanted.has(row.id));
  const results = [];
  // Oldest first, so the newest chat ends up at the top of the list.
  for (const row of rows.sort((a, b) => a.updatedAt - b.updatedAt)) {
    try {
      const parsed = await SOURCES[row.source].read(row.file);
      results.push({ id: row.id, ...save(parsed, { ...options, source: row.source, sourceName: SOURCES[row.source].name, sessionId: row.sessionId, title: row.title }) });
    } catch (error) {
      console.warn('[chat-import] could not import a chat:', error?.message ?? error);
      results.push({ id: row.id, title: row.title, error: error instanceof ChatImportError ? error.message : 'This chat could not be read.' });
    }
  }
  for (const id of wanted) if (!rows.some(row => row.id === id)) results.push({ id, title: '', error: 'This chat is no longer on this computer.' });
  return results;
}

async function recognize(file) {
  let seen = 0;
  for await (const record of readRecords(file)) {
    if (chatFile.recognizes(record)) return { source: 'file', reader: chatFile };
    if (codex.recognizes(record)) return { source: 'codex', reader: codex };
    if (claudeCode.recognizes(record)) return { source: 'claude', reader: claudeCode };
    if ((seen += 1) >= 50) break;
  }
  return null;
}

export async function importChatFile(file, options) {
  const found = await recognize(file).catch(() => null);
  if (!found) throw new ChatImportError('Minnow does not recognize this file. Choose a .jsonl chat from Claude Code or Codex, or a minnow-chat.jsonl file.');
  const parsed = await found.reader.read(file);
  return save(parsed, { ...options, source: found.source, sourceName: SOURCES[found.source]?.name ?? (oneLine(parsed.source) || 'a file'), sessionId: null });
}
