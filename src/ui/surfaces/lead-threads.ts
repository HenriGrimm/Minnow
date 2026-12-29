/**
 * Threads: the Lead's side panel page (#1572). Every chat the Lead started, on this
 * computer or another, grouped by who has to act next: waiting on the person, working,
 * then idle. Picking a row opens the chat, at its question when it has one.
 */
import '../../styles/lead-threads.css';
import { openExternalUrl } from '../../api/remote-admin';
import { PLACEHOLDER_CHAT_NAME } from '../../constants';
import { chatPreview } from '../../mobile/chat-preview';
import { shortTime } from '../../mobile/dom';
import { getChatSummaryPreview, sessionState } from '../../state/sessions';
import { getWorkspacePath } from '../../state/workspace';
import type { Chat } from '../../types';
import { openChatElsewhere } from '../computers/shared-lead';
import { createIcon, type IconName } from '../icon';
import { cachedLeadStatus, openLeadChat } from '../lead-transcript';
import type { LeadStatus } from '../lead-start';
import { subscribeSidebarRender } from '../sidebar';
import { chatGitState, type ChatGitStage } from '../sidebar-git-state';
import { leadChildState } from '../sidebar-lead';

export type LeadThreadGroup = 'waiting' | 'working' | 'idle';

export interface LeadThread {
  id: string;
  group: LeadThreadGroup;
  title: string;
  detail: string;
  at?: number;
  unread: boolean;
  failed: boolean;
  requestId?: string;
  pr?: { number: number; url?: string; stage?: ChatGitStage | null };
  computer?: { id: string; name: string; online: boolean };
}

const GROUPS: ReadonlyArray<{ id: LeadThreadGroup; label: string }> = [
  { id: 'waiting', label: 'Waiting on you' },
  { id: 'working', label: 'Working' },
  { id: 'idle', label: 'Idle' },
];
const GROUP_ICON: Record<LeadThreadGroup, IconName> = { waiting: 'statusPending', working: 'statusRunning', idle: 'statusPass' };
const FOLDED_KEY = 'minnow.lead.threads.folded.v1';
/** A long-lived Lead has hundreds of finished chats; the rest are one press away. */
const IDLE_LIMIT = 40;

function localThread(chat: Chat): LeadThread {
  const state = leadChildState(chat);
  const name = chat.name?.trim();
  const request = chat.agentRequestSummary?.[0];
  const summary = getChatSummaryPreview(chat.id);
  // Without either, chatPreview can only count messages, which says nothing here.
  const preview = chat.historyLoaded === false && !summary ? '' : chatPreview(chat, summary);
  const git = chatGitState(chat, chat.worktreeRoot ?? chat.workspacePath ?? getWorkspacePath());
  const stored = chat.codeChangePullRequest;
  const number = git.prNumber ?? stored?.number;
  return {
    id: chat.id,
    group: state === 'needs_you' ? 'waiting' : state === 'working' ? 'working' : 'idle',
    title: name && name !== PLACEHOLDER_CHAT_NAME ? name : 'Untitled chat',
    detail: request ? `${request.kind === 'approval' ? 'Needs your approval' : 'Needs your answer'}${preview ? ` · ${preview}` : ''}` : preview,
    at: chat.lastMessageAt ?? chat.updatedAt,
    // A working chat is unread at every step; its icon already says it moves.
    unread: Boolean(chat.unread) && state !== 'working',
    failed: chat.agentExecution?.status === 'failed',
    ...(request ? { requestId: request.requestId } : {}),
    ...(number ? { pr: { number, stage: git.stage, ...(stored?.number === number ? { url: stored.url } : {}) } } : {}),
  };
}

function remoteThread(row: LeadStatus['chats'][number]): LeadThread {
  const place = `On ${row.computer!.name}${row.computer!.online ? '' : ', which is offline'}`;
  const ask = row.state !== 'needs_you' ? '' : row.requests[0]?.kind === 'approval' ? 'Needs your approval · ' : 'Needs your answer · ';
  return {
    id: row.chatId,
    group: row.state === 'needs_you' ? 'waiting' : row.state === 'working' || row.state === 'waiting' ? 'working' : 'idle',
    title: row.title || 'Untitled chat',
    detail: ask ? ask + place.replace('On ', 'on ') : place,
    unread: row.state === 'ready',
    failed: row.state === 'failed',
    computer: row.computer!,
  };
}

/** The Lead's chats, newest first; a finished chat not read yet leads the idle ones. */
export function listLeadThreads(chats: readonly Chat[], leadId: string, status?: Pick<LeadStatus, 'chats'>): LeadThread[] {
  const threads = [
    ...chats.filter(chat => chat.startedByLead === leadId && !chat.archivedAt).map(localThread),
    ...(status?.chats ?? []).filter(row => row.computer).map(remoteThread),
  ];
  const lift = (thread: LeadThread) => thread.group === 'idle' && thread.unread;
  return threads.sort((a, b) => Number(lift(b)) - Number(lift(a)) || (b.at ?? 0) - (a.at ?? 0));
}

export function filterLeadThreads(threads: readonly LeadThread[], query: string): LeadThread[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return threads.filter(({ title, detail, pr }) => {
    const text = `${title} ${detail} ${pr ? `#${pr.number}` : ''}`.toLowerCase();
    return words.every(word => text.includes(word));
  });
}

function readFolded(): Set<string> {
  try { return new Set(JSON.parse(localStorage.getItem(FOLDED_KEY) ?? '[]')); }
  catch { return new Set(); }
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function openThread(thread: LeadThread): void {
  if (thread.computer) openChatElsewhere(thread.computer, thread.id);
  else openLeadChat(thread.id, thread.requestId);
}

function threadRow(thread: LeadThread): HTMLElement {
  const row = el('li', 'lead-thread');
  row.dataset.threadId = thread.id;
  row.dataset.state = thread.failed ? 'failed' : thread.group;
  const button = el('button', 'lead-thread__open');
  button.type = 'button';
  button.dataset.focusKey = `open:${thread.id}`;
  const icon = createIcon(thread.failed ? 'statusFail' : GROUP_ICON[thread.group], { size: 14, className: 'lead-thread__icon' });
  const time = el('time', 'lead-thread__time', shortTime(thread.at));
  if (thread.at) time.dateTime = new Date(thread.at).toISOString();
  const aside = el('span', 'lead-thread__aside');
  aside.append(time);
  if (thread.unread) {
    const dot = el('span', 'lead-thread__unread');
    dot.setAttribute('aria-hidden', 'true');
    aside.append(dot);
  }
  button.append(icon, el('span', 'lead-thread__title', thread.title), aside);
  if (thread.detail) button.append(el('span', 'lead-thread__detail', thread.detail));
  const state = thread.failed ? 'failed' : GROUPS.find(group => group.id === thread.group)!.label.toLowerCase();
  button.setAttribute('aria-label', [thread.title, state, thread.detail, thread.unread ? 'new reply' : ''].filter(Boolean).join(', '));
  button.addEventListener('click', () => openThread(thread));
  row.append(button);
  if (thread.pr) {
    const { number, url, stage } = thread.pr;
    const chip = el('button', 'lead-thread__pr');
    chip.type = 'button';
    chip.dataset.focusKey = `pr:${thread.id}`;
    if (stage === 'merged' || stage === 'closed') chip.dataset.stage = stage;
    const label = `Open pull request #${number}${chip.dataset.stage ? `, ${chip.dataset.stage}` : ''}`;
    chip.title = label;
    chip.setAttribute('aria-label', label);
    chip.append(createIcon('pullRequest', { size: 12 }), `#${number}`);
    chip.addEventListener('click', () => { if (url) void openExternalUrl(url); else openThread(thread); });
    row.append(chip);
  }
  return row;
}

export function createLeadThreads(chat: Chat): { root: HTMLElement; dispose: () => void; setVisible: (visible: boolean) => void } {
  const root = el('div', 'lead-threads');
  root.setAttribute('role', 'region');
  root.setAttribute('aria-label', 'Chats the Lead started');
  const searchWrap = el('label', 'lead-threads__search');
  const search = el('input', '');
  search.type = 'search';
  search.placeholder = 'Search threads';
  search.setAttribute('aria-label', search.placeholder);
  searchWrap.append(createIcon('search', { size: 14 }), search);
  const body = el('div', 'lead-threads__body');
  root.append(searchWrap, body);
  let visible = false;
  let showAllIdle = false;
  let key = '';
  let ticker: ReturnType<typeof setInterval> | undefined;

  function draw(): void {
    const all = listLeadThreads(sessionState?.chats ?? [], chat.id, cachedLeadStatus(chat.id, () => { if (visible) draw(); }));
    const query = search.value.trim();
    const threads = filterLeadThreads(all, query);
    const folded = readFolded();
    // The sidebar repaints several times a second while chats run; touch the page only for a change.
    const next = JSON.stringify([threads, threads.map(thread => shortTime(thread.at)), [...folded], query, showAllIdle, all.length]);
    if (next === key) return;
    key = next;
    const focused = body.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset.focusKey : undefined;
    searchWrap.hidden = !all.length;
    const sections: HTMLElement[] = [];
    for (const { id, label } of GROUPS) {
      const rows = threads.filter(thread => thread.group === id);
      if (!rows.length) continue;
      // A search looks inside folded groups too.
      const open = Boolean(query) || !folded.has(id);
      const section = el('section', 'lead-threads__group');
      section.dataset.group = id;
      const heading = el('button', 'lead-threads__heading');
      heading.type = 'button';
      heading.dataset.focusKey = `group:${id}`;
      heading.setAttribute('aria-expanded', String(open));
      heading.append(`${label} · ${rows.length}`, createIcon('chevronDown', { size: 12 }));
      heading.addEventListener('click', () => {
        const saved = readFolded();
        if (!saved.delete(id)) saved.add(id);
        try { localStorage.setItem(FOLDED_KEY, JSON.stringify([...saved])); } catch { /* The fold lasts for this view only. */ }
        draw();
      });
      section.append(heading);
      if (open) {
        const list = el('ul', 'lead-threads__list');
        const limit = id === 'idle' && !showAllIdle && !query ? IDLE_LIMIT : rows.length;
        list.append(...rows.slice(0, limit).map(threadRow));
        section.append(list);
        if (rows.length > limit) {
          const more = el('button', 'lead-threads__more', `Show ${rows.length - limit} more`);
          more.type = 'button';
          more.addEventListener('click', () => { showAllIdle = true; draw(); });
          section.append(more);
        }
      }
      sections.push(section);
    }
    if (!sections.length) sections.push(el('p', 'lead-threads__empty', all.length ? 'No threads match your search.' : 'No threads yet. Ask the Lead for something and the chats it starts show here.'));
    body.replaceChildren(...sections);
    if (focused) [...body.querySelectorAll<HTMLElement>('[data-focus-key]')].find(node => node.dataset.focusKey === focused)?.focus({ preventScroll: true });
  }

  search.addEventListener('input', draw);
  const unsubscribe = subscribeSidebarRender(() => { if (visible) draw(); });
  draw();
  function setVisible(next: boolean): void {
    if (visible === next) return;
    visible = next;
    clearInterval(ticker);
    if (!visible) return;
    draw();
    ticker = setInterval(draw, 60_000);
  }
  return { root, setVisible, dispose: () => { setVisible(false); unsubscribe(); } };
}
