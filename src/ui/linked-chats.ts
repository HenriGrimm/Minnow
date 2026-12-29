/**
 * Chats that also live in Claude Code or Codex (server/chat-import/linked.js):
 * keeps them current while a window is open, marks them in the chat list, and
 * says above the message box when the other app has one in use.
 */
import '../styles/linked-chats.css';
import { refreshLinkedChats, type LinkedChatState } from '../api/chat-import';
import { isPairedDevice } from '../api/session-token';
import { findChatById, getActiveChat, refreshSessionsFromServer, sessionState } from '../state/sessions';
import type { Chat } from '../types';
import { setTooltip } from './components/tooltip';
import { createProviderLogoGlyph } from './provider-logo';

const EVERY_MS = 4000;
/** While the other app has the open chat in use, what the notice says changes quickly. */
const IN_USE_MS = 1500;
const LOGOS = { claude: 'claude', codex: 'openai' } as const;

let states: Record<string, LinkedChatState> = {};
let timer: ReturnType<typeof setTimeout> | undefined;
let running = false;

/** What to know before replying, or nothing when the reply simply goes along. */
export function linkedChatNotice(app: string, status: LinkedChatState | undefined): string {
  if (status?.held) return `${app} is still working in this chat. Your message is sent when it is done.`;
  if (status?.state === 'working') return `${app} is working in this chat. A message you send now waits until it is done.`;
  if (status?.state !== 'open') return '';
  // Codex keeps a chat for a minute after its window is closed.
  if (status.waiting && app === 'Codex') return 'Your replies are not in Codex yet. They are added about a minute after you close the chat there.';
  return status.waiting ? `Your replies are not in ${app} yet. Close the chat there to add them.`
    : `This chat is open in ${app}. Close it there before you reply, so both have the whole chat.`;
}

export function syncLinkedChatMark(row: HTMLElement, chat: Chat): void {
  const app = chat.linked;
  let mark = row.querySelector<HTMLElement>('.chat-item-linked');
  if (!app) { mark?.remove(); return; }
  if (mark?.dataset.source === app.source) return;
  mark?.remove();
  mark = document.createElement('span');
  mark.className = 'chat-item-linked';
  mark.dataset.source = app.source;
  mark.setAttribute('role', 'img');
  mark.setAttribute('aria-label', `Also in ${app.name}`);
  mark.append(createProviderLogoGlyph(LOGOS[app.source], 'chat-item-linked__logo'));
  setTooltip(mark, `Also in ${app.name}`);
  row.querySelector('.chat-item-name')?.after(mark);
}

export function syncLinkedChatNotice(): void {
  const chat = sessionState ? getActiveChat() : undefined;
  const text = chat?.linked ? linkedChatNotice(chat.linked.name, states[chat.id]) : '';
  let notice = document.getElementById('linkedChatNotice');
  if (!text) { notice?.remove(); return; }
  const place = document.querySelector('.main-column > .chat-viewport > .composer-notices');
  if (!place) return;
  if (!notice) {
    notice = document.createElement('div');
    notice.id = 'linkedChatNotice';
    notice.className = 'linked-chat-notice';
    notice.setAttribute('role', 'status');
  }
  if (notice.textContent !== text) notice.textContent = text;
  if (notice.parentElement !== place) place.append(notice);
}

async function update(): Promise<void> {
  if (running || document.visibilityState === 'hidden' || !sessionState) return;
  running = true;
  try {
    const { chats } = await refreshLinkedChats();
    states = chats;
    if (Object.keys(chats).some(id => !findChatById(id))) {
      await refreshSessionsFromServer();
      (await import('./sidebar')).renderSidebar();
    }
    syncLinkedChatNotice();
  } catch { /* The next look follows. */ }
  finally { running = false; }
}

function schedule(): void {
  clearTimeout(timer);
  const active = sessionState && states[getActiveChat().id];
  timer = setTimeout(() => void update().finally(schedule), active && active.state !== 'closed' ? IN_USE_MS : EVERY_MS);
}

/** Only on the computer the chats are on. Safe to call again, for example after the setting changed. */
export function startLinkedChats(): void {
  if (isPairedDevice()) return;
  if (timer === undefined) window.addEventListener('focus', () => void update());
  void update().finally(schedule);
}
