/**
 * Chats of Claude Code and Codex that show up in Minnow by themselves and stay
 * one conversation: what is said there appears here, and what is said here is
 * added to the chat there.
 *
 * Neither app reads its file again while a chat is open, so nothing is written
 * into an open chat. Minnow keeps the turns and adds them once it is closed.
 */
import { createHash } from 'node:crypto';
import { checkoutKey } from '../chats/checkout-identity.js';
import { LINKED_ROW_PREFIX } from '../chats/repository.js';
import { readConfigJson } from '../config/store.js';
import { SOURCES, isInside, listSource, oneLine, withSummary } from './index.js';
import { statFile } from './lines.js';

/** Claude Code deletes chats after 30 days itself. Older ones can still be imported. */
const RECENT_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_SHOWN = 50;
const DISCOVER_EVERY_MS = 15_000;
/** How long a chat that stops in the middle of a turn still counts as working. */
const UNFINISHED_MS = 2 * 60_000;
const RECHECK_MS = 1500;
/** `lsof` and the session folders are asked at most this often. */
const OPEN_CACHE_MS = 1000;
const FINISHED = new Set(['completed', 'failed', 'stopped', 'settled', 'cancelled']);
const NO_RESULT = 'No result was saved.';

const digest = messages => createHash('sha256').update(JSON.stringify(messages.map(row => [row.role, row.content, row.tool_calls, row.tool_call_id]))).digest('hex');
const pause = () => new Promise(resolve => setImmediate(resolve));

export async function linkedChatsEnabled() {
  return (await readConfigJson('config.json').catch(() => null))?.showOtherAppChats !== false;
}

/** While a turn is running its last reply still grows. Take what is final. */
function settled(parsed, working) {
  if (!working) return parsed.messages;
  const last = parsed.messages.findLastIndex(row => row.role === 'assistant');
  const later = parsed.messages.findLastIndex(row => row.role === 'user');
  return last < 0 || later > last ? parsed.messages : parsed.messages.slice(0, last);
}

/** Minnow's rows as turns another app can hold: what the person said, and what was answered. */
export function toTurns(rows) {
  const turns = [], calls = new Map();
  for (const message of rows) {
    if (message.role === 'tool') { const call = calls.get(message.tool_call_id); if (call) call.result = textOf(message.content) || '(no output)'; continue; }
    if (message.hiddenFromTranscript || !['user', 'assistant'].includes(message.role)) continue;
    const text = textOf(message.content).trim(), at = message.createdAt ?? Date.now();
    if (message.role === 'user') {
      const images = [...(message.images ?? []).map(image => image?.dataUrl),
        ...(Array.isArray(message.content) ? message.content : []).map(part => part?.type === 'image_url' ? part.image_url?.url ?? part.image_url : null)]
        .filter(url => typeof url === 'string' && url.startsWith('data:image/'));
      if (text || images.length) turns.push({ role: 'user', text, images, at });
      continue;
    }
    const made = (message.tool_calls ?? []).map(call => {
      let args = {};
      try { const value = JSON.parse(call.function?.arguments || '{}'); if (value && typeof value === 'object' && !Array.isArray(value)) args = value; } catch { /* Saved as it was asked. */ }
      const entry = { id: String(call.id).replace(/[^A-Za-z0-9_-]/g, '_'), name: call.function?.name ?? 'tool', args, result: NO_RESULT };
      calls.set(call.id, entry);
      return entry;
    });
    if (text || made.length) turns.push({ role: 'assistant', text, calls: made, at });
  }
  return turns;
}

function textOf(content) {
  if (typeof content === 'string') return content;
  return (Array.isArray(content) ? content : []).map(part => part?.type === 'text' ? part.text : '').filter(Boolean).join('\n');
}

/** @param {{ repository: any, onChange: (chatId: string) => void, kick: (chatId: string) => unknown, sources?: typeof SOURCES }} input */
export function createLinkedChats({ repository, onChange, kick, sources = SOURCES }) {
  /** chatId → the source file as it was last read. */
  const files = new Map();
  /** chatId → work on that chat, one at a time. */
  const queues = new Map();
  /** Chats whose next message waits for the other app. */
  const held = new Set();
  const discovered = new Map();
  let openAt = 0, open = null, timer = null, disposed = false;

  function serialized(chatId, work) {
    const next = (queues.get(chatId) ?? Promise.resolve()).catch(() => {}).then(work);
    queues.set(chatId, next);
    void next.catch(() => {}).finally(() => { if (queues.get(chatId) === next) queues.delete(chatId); });
    return next;
  }

  async function openIn(source, { fresh = false } = {}) {
    if (!open || fresh || Date.now() - openAt > OPEN_CACHE_MS) {
      openAt = Date.now();
      open = Promise.all(Object.entries(sources).map(async ([id, app]) => [id, await app.openSessions().catch(() => new Map())])).then(entries => new Map(entries));
    }
    return (await open).get(source);
  }

  const linkOf = chatId => {
    try { const chat = repository.getChat(chatId); return chat.linked && !chat.lead && !chat.movedTo ? chat.linked : null; }
    catch { return null; }
  };

  /** Where the chat stands in the other app, and the file it was read from. */
  async function look(link, chatId, options) {
    const stat = await statFile(link.file);
    if (!stat) return null;
    const window = (await openIn(link.source, options))?.get(link.sessionId);
    const stamp = `${stat.mtimeMs}:${stat.size}`;
    let known = files.get(chatId);
    // A link that is already up to date needs its file read only when something changes.
    if (known?.stamp !== stamp) files.set(chatId, known = { stamp, parsed: link.stamp === stamp ? null : await sources[link.source].read(link.file), pending: false });
    if (known.parsed) known.pending = known.parsed.pending === true;
    const working = window?.working ?? (known.pending && (Boolean(window) || Date.now() - stat.mtimeMs < UNFINISHED_MS));
    return { stat, stamp, known, open: Boolean(window), working };
  }

  /** Brings in what is new there. Returns what `look` found. */
  async function pull(chatId, options) {
    const link = linkOf(chatId);
    if (!link) return null;
    const now = await look(link, chatId, options);
    if (!now) return null;
    const { parsed } = now.known;
    if (!parsed) return now;
    const messages = settled(parsed, now.working);
    const summary = parsed.summary ? digest([{ role: 'summary', content: parsed.summary.text }]) : '';
    const extends_ = messages.length >= link.count && digest(messages.slice(0, link.count)) === link.digest && summary === link.summary;
    const change = { link: { count: messages.length, digest: digest(messages), summary, ...(now.working ? {} : { stamp: now.stamp }) } };
    if (extends_) {
      change.append = named(messages.slice(link.count), link.count);
      if (!change.append.length && (now.working || link.stamp === now.stamp)) return now;
    } else {
      // A shorter read of a running turn is not a rewind: wait for it to finish.
      if (now.working && messages.length < link.count) return now;
      const { messages: all, compaction } = withSummary({ messages, summary: parsed.summary }, sources[link.source].name);
      Object.assign(change, { replace: named(all, 0), compaction });
    }
    const title = oneLine(parsed.title);
    if (title && title !== link.title) {
      change.link.title = title;
      // A name given here stays.
      if (repository.getChat(chatId).name === link.title) change.name = title;
    }
    const updated = repository.updateLinkedChat({ chatId, ...change, lastMessageAt: messages.findLast(row => row.createdAt)?.createdAt });
    if (!updated) return now;
    if (!now.working) now.known.parsed = null;
    if (change.append?.length || change.replace || change.name) onChange(chatId);
    return now;
  }

  /** Adds what was said here to the chat there, once nothing is using it. */
  async function push(chatId, now) {
    const link = linkOf(chatId);
    if (!link || !now || now.open || now.working || isPacked(link.file)) return false;
    if (repository.getLease(chatId)?.state === 'active') return false;
    const rows = repository.readUnsharedRows(chatId);
    const turns = toTurns(rows.map(row => row.message));
    // A message nobody answered yet goes along with its answer.
    if (!turns.some(turn => turn.role === 'assistant')) return false;
    const current = linkOf(chatId);
    if (current.stamp !== now.stamp) return false;
    const chat = repository.getChat(chatId), app = sources[link.source];
    await app.appendTurns(link.file, link.sessionId, turns, { size: now.stat.size, model: chat.modelId });
    const [stat, parsed] = await Promise.all([statFile(link.file), app.read(link.file)]);
    const stamp = `${stat.mtimeMs}:${stat.size}`;
    repository.updateLinkedChat({ chatId, link: { count: parsed.messages.length, digest: digest(parsed.messages), stamp, throughSeq: rows.at(-1).seq } });
    files.set(chatId, { stamp, parsed: null, pending: parsed.pending === true });
    return true;
  }

  const sync = (chatId, options) => serialized(chatId, async () => {
    const now = await pull(chatId, options);
    if (now && await push(chatId, now)) return { ...now, shared: true };
    return now;
  });

  /** Before a turn starts here: true when the chat is up to date and free. */
  async function beforeTurn(chatId) {
    if (!linkOf(chatId)) return true;
    let now = null;
    try { now = await serialized(chatId, () => pull(chatId, { fresh: true })); }
    catch (error) { console.warn('[linked-chats] could not read a chat:', error?.message ?? error); }
    if (!now?.working) { if (held.delete(chatId)) onChange(chatId); return true; }
    if (!held.has(chatId)) { held.add(chatId); onChange(chatId); }
    watch();
    return false;
  }

  /** Held messages and replies that still have to be added need another look, whether or not a window is open. */
  function watch() {
    if (timer || disposed) return;
    timer = setTimeout(async () => {
      timer = null;
      for (const chatId of [...held]) void kick(chatId);
      if (held.size) watch();
    }, RECHECK_MS);
    timer.unref?.();
  }

  function onServiceEvent(event) {
    if (!FINISHED.has(event.status) || !linkOf(event.chatId)) return;
    // The turn releases its hold on the chat right after this event.
    setTimeout(() => { if (!disposed) void sync(event.chatId, { fresh: true }).catch(error => console.warn('[linked-chats] could not add a reply to a chat:', error?.message ?? error)); }, 50).unref?.();
  }

  async function modelFor(source, model) {
    const { getAgentCliProviderConfig } = await import('../providers/store.js');
    const provider = await getAgentCliProviderConfig(source).catch(() => null);
    if (model && provider?.profile && provider.profile.enabled !== false) return { providerId: provider.profile.id, modelId: model };
    const saved = await readConfigJson('default-model.json').catch(() => null);
    const [providerId = '', modelId = ''] = String(saved?.value ?? '').split('\u001f');
    return { providerId, modelId };
  }

  async function add(row, workspacePath) {
    const app = sources[row.source];
    const stat = await statFile(row.file), parsed = await app.read(row.file);
    const window = (await openIn(row.source))?.get(row.sessionId);
    const working = window?.working ?? (parsed.pending && Date.now() - stat.mtimeMs < UNFINISHED_MS);
    const messages = settled(parsed, working);
    if (!messages.length) return;
    const { messages: all, compaction } = withSummary({ messages, summary: parsed.summary }, app.name);
    const title = oneLine(row.title || parsed.title);
    const id = `linked-${row.source}-${row.sessionId}-${Date.now().toString(36)}`;
    repository.importExternalChat({
      chat: { id, name: title, workspacePath, ...await modelFor(row.source, parsed.model) },
      messages: named(all, 0), compaction, lastMessageAt: messages.findLast(message => message.createdAt)?.createdAt,
      importedFrom: { source: row.source, sessionId: row.sessionId, name: app.name, cwd: parsed.cwd, at: Date.now() },
      linked: { source: row.source, sessionId: row.sessionId, name: app.name, file: row.file, title, count: messages.length, digest: digest(messages),
        summary: parsed.summary ? digest([{ role: 'summary', content: parsed.summary.text }]) : '',
        stamp: working ? '' : `${stat.mtimeMs}:${stat.size}` },
    });
  }

  /** Shows the project's recent chats that are not here yet. */
  async function discover(workspacePath) {
    const lists = await Promise.all(Object.keys(sources).map(id => listSource(id, sources[id])));
    const since = Date.now() - RECENT_MS;
    const recent = lists.flat().filter(row => !row.automated && row.updatedAt >= since && row.cwd && isInside(row.cwd, workspacePath))
      .sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_SHOWN);
    const here = checkoutKey(workspacePath);
    const known = new Set([...repository.listLinkRecords(),
      ...repository.listImportedChats().filter(row => row.workspacePath && checkoutKey(row.workspacePath) === here)].map(row => `${row.source}:${row.sessionId}`));
    for (const row of recent.reverse()) {
      if (known.has(row.id)) {
        // Codex moves a chat it archives.
        const link = repository.listLinkedChats().find(entry => entry.linked.source === row.source && entry.linked.sessionId === row.sessionId);
        if (link && link.linked.file !== row.file) repository.updateLinkedChat({ chatId: link.chatId, link: { file: row.file } });
        continue;
      }
      try { await add(row, workspacePath); }
      catch (error) { console.warn('[linked-chats] could not show a chat:', error?.message ?? error); }
      await pause();
    }
  }

  /** What an open window asks every few seconds: look for new chats, bring in what is new, and say where each chat stands. */
  async function refresh(workspacePath) {
    if (!await linkedChatsEnabled()) return { enabled: false, chats: {} };
    const here = checkoutKey(workspacePath);
    let search = discovered.get(here);
    if (!search || !search.running && Date.now() - search.at > DISCOVER_EVERY_MS) {
      search = { at: Date.now(), running: true };
      discovered.set(here, search);
      search.done = discover(workspacePath).finally(() => { search.running = false; });
    }
    if (search.running) await search.done;
    const chats = {};
    for (const row of repository.listLinkedChats()) {
      if (!row.workspacePath || checkoutKey(row.workspacePath) !== here || !linkOf(row.chatId)) continue;
      try {
        const now = await sync(row.chatId);
        const waiting = toTurns(repository.readUnsharedRows(row.chatId).map(entry => entry.message)).some(turn => turn.role === 'assistant');
        chats[row.chatId] = { state: !now ? 'gone' : now.working ? 'working' : now.open ? 'open' : 'closed', held: held.has(row.chatId), waiting };
      } catch (error) { console.warn('[linked-chats] could not update a chat:', error?.message ?? error); }
    }
    return { enabled: true, chats };
  }

  /** Turned off: chats that were only shown here go away. Those continued here stay, as copies. */
  function removeAll() {
    const removed = [];
    for (const { chatId } of repository.listLinkedChats()) {
      if (repository.getLatestExecution(chatId) || repository.getChat(chatId).lead) repository.unlinkChat(chatId);
      else { removed.push(chatId); repository.forgetLink(chatId); }
      files.delete(chatId);
    }
    discovered.clear();
    return removed;
  }

  return { refresh, sync, beforeTurn, onServiceEvent, removeAll,
    dispose() { disposed = true; clearTimeout(timer); } };
}

const isPacked = file => file.endsWith('.zst');
const named = (messages, from) => messages.map((message, index) => ({ ...message, messageId: `${LINKED_ROW_PREFIX}${from + index}` }));
