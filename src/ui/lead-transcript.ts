/**
 * How the workspace Lead's chat reads.
 *
 * - The system turn that wakes the Lead ("[Updates from chats you started]" plus
 *   one JSON line per chat) renders as compact "↳ title · state" lines that
 *   open each chat, not as a wall of JSON.
 * - The Lead chat gets a strip with its chats' counts, the ones that need the
 *   person (each opens the chat's own request card, so approvals keep their
 *   usual preview and grant copy), and a notice when updates are paused.
 * - A chat the Lead started gets a small "Started by the Lead" strip with a
 *   way back.
 */
import type { Chat, UserMessage } from '../types';
import { apiMessageContentToText } from '../api/message-content';
import { chatLink } from '../state/chat-relationships';
import { findChatById, sessionState } from '../state/sessions';
import { createIcon } from './icon';
import { leadChildState, summarizeLeadChats, leadSummaryText } from './sidebar-lead';
import { readLeadStatus, type LeadStatus } from './lead-start';
import { openChatOnPhone } from '../mobile/chat-route';
import { openChatElsewhere } from './computers/shared-lead';

export const LEAD_UPDATE_PREFIX = '[Updates from chats you started]';

export interface LeadUpdateEntry {
  chatId: string;
  title: string;
  state: string;
  summary?: string;
  /** Name of the computer it runs on, when that is another one. */
  computer?: string;
  requests: Array<{ requestId: string; kind: string }>;
}

export function isLeadUpdateMessage(message: UserMessage): boolean {
  const provenance = message.provenance;
  return provenance?.version === 1 && provenance.actor === 'system' && provenance.kind === 'chat_update';
}

/** Tolerant: lines that are not this shape are skipped, never shown raw. */
export function parseLeadUpdate(text: string): LeadUpdateEntry[] {
  const entries: LeadUpdateEntry[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    let row: Record<string, unknown>;
    try { row = JSON.parse(trimmed); } catch { continue; }
    if (!row || typeof row.chat_id !== 'string' || !row.chat_id) continue;
    const requests = Array.isArray(row.requests) ? row.requests.flatMap(item => {
      const request = item as Record<string, unknown>;
      return typeof request?.request_id === 'string' ? [{ requestId: request.request_id, kind: typeof request.kind === 'string' ? request.kind : 'question' }] : [];
    }) : [];
    entries.push({
      chatId: row.chat_id,
      title: typeof row.title === 'string' && row.title.trim() ? row.title.trim() : 'Untitled chat',
      state: typeof row.state === 'string' ? row.state : 'idle',
      ...(typeof row.summary === 'string' && row.summary.trim() ? { summary: row.summary.trim() } : {}),
      ...(typeof row.computer === 'string' && row.computer ? { computer: row.computer } : {}),
      requests,
    });
  }
  return entries;
}

const STATE_LABELS: Record<string, string> = {
  needs_you: 'needs you',
  ready: 'finished',
  failed: 'failed',
  stopped: 'stopped',
  working: 'working',
  waiting: 'waiting for its computer',
  idle: 'idle',
};

export function leadStateLabel(state: string): string {
  return STATE_LABELS[state] ?? state.replace(/_/g, ' ');
}

/** Open a chat the Lead started, at its question when a request is named. */
export function openLeadChat(chatId: string, requestId?: string): void {
  void (async () => {
    if (!openChatOnPhone(chatId)) await (await import('../os/chat-launch')).launchCodeWithChat(chatId);
    if (requestId) {
      const { focusManagedChatRequest } = await import('./managed-chat-requests');
      await focusManagedChatRequest(chatId, requestId);
    }
  })();
}

type RemoteChat = LeadStatus['chats'][number] & { computer: { id: string; name: string; online: boolean } };
const isRemote = (chat: LeadStatus['chats'][number]): chat is RemoteChat => Boolean(chat.computer);

function chatAnchor(chatId: string, label: string, open = () => openLeadChat(chatId)): HTMLAnchorElement {
  const link = document.createElement('a');
  link.href = chatLink(chatId);
  link.textContent = label;
  link.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); open(); });
  return link;
}

function requestButton(entry: Pick<LeadUpdateEntry, 'chatId' | 'title' | 'requests'>, open?: () => void): HTMLButtonElement | null {
  const request = entry.requests[0];
  if (!request) return null;
  const node = document.createElement('button');
  node.type = 'button';
  node.className = 'lead-update__answer';
  node.textContent = request.kind === 'approval' ? 'Review approval' : 'Answer';
  node.setAttribute('aria-label', `${node.textContent} in ${entry.title}`);
  node.addEventListener('click', event => { event.stopPropagation(); if (open) open(); else openLeadChat(entry.chatId, request.requestId); });
  return node;
}

/** The system turn that woke the Lead, as one line per chat. */
export function createLeadUpdateMessage(chat: Chat, message: UserMessage, historyIndex: number): HTMLElement {
  const entries = parseLeadUpdate(apiMessageContentToText(message.content));
  const row = document.createElement('section');
  row.className = 'msg lead-update';
  row.dataset.historyIndex = String(historyIndex);
  row.dataset.chatId = chat.id;
  row.dataset.messageId = message.messageId ?? message.commandId ?? '';
  row.setAttribute('aria-label', 'Updates from chats the Lead started');
  const list = document.createElement('ul');
  list.className = 'lead-update__list';
  for (const entry of entries) {
    const item = document.createElement('li');
    item.className = 'lead-update__item';
    item.dataset.state = entry.state;
    item.dataset.chatId = entry.chatId;
    const arrow = document.createElement('span');
    arrow.className = 'lead-update__arrow';
    arrow.textContent = '↳';
    arrow.setAttribute('aria-hidden', 'true');
    const current = findChatById(entry.chatId);
    const state = document.createElement('span');
    state.className = 'lead-update__state';
    state.textContent = leadStateLabel(entry.state) + (entry.computer ? ` · ${entry.computer}` : '');
    const remote = entry.computer ? statusCache.get(chat.id)?.status?.chats.filter(isRemote).find(row => row.chatId === entry.chatId) : undefined;
    const open = entry.computer ? () => openChatElsewhere(remote?.computer ?? { id: '', name: entry.computer! }, entry.chatId) : undefined;
    item.append(arrow, chatAnchor(entry.chatId, current?.name || entry.title, open), state);
    // A request that has since been answered no longer offers a button.
    const pending = entry.computer ? remote?.requests : current?.agentRequestSummary;
    const stillPending = !(entry.computer ? remote : current) || entry.requests.some(request => pending?.some(row => row.requestId === request.requestId));
    const answer = stillPending ? requestButton(entry, open) : null;
    if (answer) item.append(answer);
    if (entry.summary) item.title = entry.summary;
    list.append(item);
  }
  if (!entries.length) {
    const item = document.createElement('li');
    item.className = 'lead-update__item';
    item.textContent = 'Update from a chat the Lead started';
    list.append(item);
  }
  if (typeof message.createdAt === 'number' && Number.isFinite(new Date(message.createdAt).getTime())) {
    const time = document.createElement('time');
    time.className = 'lead-update__time';
    time.dateTime = new Date(message.createdAt).toISOString();
    time.textContent = new Date(message.createdAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    row.append(time);
  }
  row.prepend(list);
  return row;
}

const statusCache = new Map<string, { at: number; status?: LeadStatus; pending?: Promise<LeadStatus | undefined>; again?: ReturnType<typeof setTimeout> }>();
const STATUS_TTL_MS = 5000;

/** The Lead's status from the server, at most every few seconds; `onFresh` runs when a newer one lands. */
export function cachedLeadStatus(chatId: string, onFresh: () => void): LeadStatus | undefined {
  const entry = statusCache.get(chatId);
  if (entry && (Date.now() - entry.at < STATUS_TTL_MS || entry.pending)) {
    // Something changed since: read once more when this answer is old enough.
    if (!entry.pending && !entry.again) entry.again = setTimeout(() => { if (statusCache.get(chatId) === entry) cachedLeadStatus(chatId, onFresh); }, STATUS_TTL_MS);
    return entry.status;
  }
  const next = { at: Date.now(), status: entry?.status, pending: undefined as Promise<LeadStatus | undefined> | undefined };
  next.pending = readLeadStatus(chatId, AbortSignal.timeout(8000)).then(status => {
    next.status = status;
    return status;
  }).catch(() => undefined).finally(() => { next.pending = undefined; next.at = Date.now(); onFresh(); });
  statusCache.set(chatId, next);
  if (statusCache.size > 16) statusCache.delete(statusCache.keys().next().value!);
  return next.status;
}

function leadStrip(chat: Chat, mount: HTMLElement): HTMLElement {
  const chats = sessionState?.chats ?? [];
  const strip = document.createElement('section');
  strip.className = 'lead-context';
  strip.dataset.chatId = chat.id;
  strip.setAttribute('aria-label', 'Lead');
  const heading = document.createElement('div');
  heading.className = 'lead-context__heading';
  heading.append(createIcon('lead', { size: 13, className: 'lead-context__icon' }));
  const title = document.createElement('span');
  title.className = 'lead-context__title';
  title.textContent = 'Lead';
  const summary = document.createElement('span');
  summary.className = 'lead-context__summary';
  const counts = summarizeLeadChats(chats, chat.id);
  summary.textContent = leadSummaryText(counts) || 'Ask the Lead to manage issues, review changes or assign work to chats.';
  heading.append(title, summary);
  if (!document.documentElement.classList.contains('mn-mobile-app')) {
    const threads = document.createElement('button');
    threads.type = 'button';
    threads.className = 'lead-context__threads';
    threads.textContent = 'Threads';
    threads.title = 'Show the chats the Lead started beside this one';
    threads.addEventListener('click', () => { void import('./surfaces/surfaces-column').then(({ openSurface }) => openSurface('threads')); });
    heading.append(threads);
  }
  strip.append(heading);
  const needing = chats.filter(child => child.startedByLead === chat.id && leadChildState(child) === 'needs_you');
  if (needing.length) {
    const list = document.createElement('ul');
    list.className = 'lead-context__relay';
    for (const child of needing) {
      const item = document.createElement('li');
      const arrow = document.createElement('span');
      arrow.className = 'lead-update__arrow';
      arrow.textContent = '↳';
      arrow.setAttribute('aria-hidden', 'true');
      const request = child.agentRequestSummary?.[0];
      item.append(arrow, chatAnchor(child.id, child.name || 'Untitled chat'));
      const answer = requestButton({ chatId: child.id, title: child.name || 'Untitled chat', requests: request ? [request] : [] });
      if (answer) item.append(answer);
      else {
        const open = document.createElement('button');
        open.type = 'button';
        open.className = 'lead-update__answer';
        open.textContent = 'Open';
        open.addEventListener('click', () => openLeadChat(child.id));
        item.append(open);
      }
      list.append(item);
    }
    strip.append(list);
  }
  const status = cachedLeadStatus(chat.id, () => { if (strip.isConnected) syncLeadContext(chat, mount); });
  // The sidebar lists the Lead's chats here; the ones on other computers are listed where the person looks for them.
  const elsewhere = (status?.chats ?? []).filter(isRemote).filter(row => ['needs_you', 'working', 'waiting', 'failed'].includes(row.state))
    .sort((a, b) => Number(b.state === 'needs_you') - Number(a.state === 'needs_you'));
  if (elsewhere.length) {
    const list = document.createElement('ul');
    list.className = 'lead-context__relay';
    list.setAttribute('aria-label', 'Chats on your other computers');
    for (const row of elsewhere.slice(0, 8)) {
      const item = document.createElement('li');
      item.dataset.state = row.state;
      const arrow = document.createElement('span');
      arrow.className = 'lead-update__arrow';
      arrow.textContent = '↳';
      arrow.setAttribute('aria-hidden', 'true');
      const open = () => openChatElsewhere(row.computer, row.chatId);
      const state = document.createElement('span');
      state.className = 'lead-update__state';
      state.textContent = `${leadStateLabel(row.state)} · ${row.computer.name}${row.computer.online ? '' : ' (offline)'}`;
      item.append(arrow, chatAnchor(row.chatId, row.title || 'Untitled chat', open), state);
      const answer = row.state === 'needs_you' ? requestButton(row, open) : null;
      if (answer) item.append(answer);
      list.append(item);
    }
    strip.append(list);
  }
  if (status?.budget.paused) {
    const note = document.createElement('p');
    note.className = 'lead-context__notice';
    note.setAttribute('role', 'status');
    note.textContent = `Updates are paused after ${status.budget.maxWakes} automatic turns. Send the Lead a message to pick them up again${status.pendingUpdates ? ` (${status.pendingUpdates} waiting)` : ''}.`;
    strip.append(note);
  }
  strip.dataset.key = JSON.stringify([counts, needing.map(child => [child.id, child.name, child.agentRequestSummary]), elsewhere, status?.budget.paused, status?.pendingUpdates]);
  return strip;
}

function childStrip(chat: Chat): HTMLElement {
  const strip = document.createElement('section');
  strip.className = 'lead-context lead-context--child';
  strip.dataset.chatId = chat.id;
  strip.setAttribute('aria-label', 'Started by the Lead');
  const heading = document.createElement('div');
  heading.className = 'lead-context__heading';
  heading.append(createIcon('lead', { size: 13, className: 'lead-context__icon' }));
  const text = document.createElement('span');
  text.className = 'lead-context__summary';
  const there = chat.startedByLead ? undefined : chat.leadElsewhere;
  text.textContent = `Started by the Lead${there ? ` on ${there.name}` : ''}. It hears when this chat finishes or needs you.`;
  heading.append(text, there ? chatAnchor(there.chatId, 'Open Lead', () => openChatElsewhere({ id: there.computerId, name: there.name }, there.chatId))
    : chatAnchor(chat.startedByLead!, 'Back to Lead'));
  strip.append(heading);
  strip.dataset.key = JSON.stringify(['child', chat.startedByLead, chat.leadElsewhere]);
  return strip;
}

/** Keep the Lead strip (or the child strip) at the top of the transcript. */
export function syncLeadContext(chat: Chat, mount: HTMLElement): void {
  const prior = mount.querySelector<HTMLElement>(':scope > .lead-context');
  const isLead = chat.lead?.version === 1;
  const isChild = !isLead && Boolean(chat.startedByLead || chat.leadElsewhere);
  if (!isLead && !isChild) { prior?.remove(); return; }
  const next = isLead ? leadStrip(chat, mount) : childStrip(chat);
  if (prior && prior.dataset.chatId === next.dataset.chatId && prior.dataset.key === next.dataset.key) {
    if (mount.firstElementChild !== prior) mount.prepend(prior);
    return;
  }
  if (prior?.contains(document.activeElement)) {
    // Keep keyboard focus on the same control across a repaint.
    const label = (document.activeElement as HTMLElement).getAttribute('aria-label') ?? (document.activeElement as HTMLElement).textContent;
    prior.replaceWith(next);
    [...next.querySelectorAll<HTMLElement>('a,button')].find(node => (node.getAttribute('aria-label') ?? node.textContent) === label)?.focus({ preventScroll: true });
  } else if (prior) prior.replaceWith(next);
  else mount.prepend(next);
  if (mount.firstElementChild !== next) mount.prepend(next);
}
