/**
 * Chats on the person's other computers, in this sidebar: one group per
 * computer, newest first. A row opens that computer's window at the chat.
 */

import { findComputer, type Computer, type ComputerChat } from '../../api/computers.ts';
import { openContextMenu } from '../context-menu.ts';
import { createIcon } from '../icon.ts';
import type { RemoteAttention } from '../sidebar-needs-you.ts';
import { computerMenu, describeConnection } from './computer-actions.ts';
import { moveChat } from './move-chat.ts';
import { makeMainLeadThere } from './shared-lead.ts';
import { openComputer } from './open-computer.ts';
import '../../styles/sidebar-computers.css';

const COLLAPSED_KEY = 'minnow.sidebar.computers.collapsed';
const SHORT_LIST = 5;
const expanded = new Set<string>();

const STATUS_TEXT: Record<ComputerChat['status'], string> = {
  running: 'Working', needs_you: 'Needs you', failed: 'Stopped with an error', finished: 'Finished', idle: '',
};

function readCollapsed(): Set<string> {
  try { return new Set(JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '[]') as string[]); } catch { return new Set(); }
}

function toggleCollapsed(id: string): void {
  const collapsed = readCollapsed();
  if (!collapsed.delete(id)) collapsed.add(id);
  try { localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...collapsed])); } catch { /* Storage-less windows keep every group open. */ }
}

function make<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

/** What still needs a look comes first, so a short list never hides it. */
export function visibleChats(computer: Computer, showAll: boolean): ComputerChat[] {
  if (showAll) return computer.chats;
  const urgent = computer.chats.filter(chat => chat.status !== 'idle');
  const rest = computer.chats.filter(chat => chat.status === 'idle');
  const chosen = new Set([...urgent, ...rest].slice(0, Math.max(SHORT_LIST, urgent.length)));
  return computer.chats.filter(chat => chosen.has(chat));
}

function chatRow(computer: Computer, chat: ComputerChat): HTMLElement {
  const item = make('li', 'sidebar-computer__item');
  const open = make('button', 'sidebar-computer__chat');
  open.type = 'button';
  open.dataset.chatId = chat.id;
  const dot = make('span', 'sidebar-computer__dot');
  // A last known "working" from an unreachable computer would be a claim about now.
  const known = computer.state === 'online' || !['running', 'needs_you'].includes(chat.status);
  dot.dataset.status = known ? chat.status : 'idle';
  const status = known ? STATUS_TEXT[chat.status] : '';
  open.append(dot, make('span', 'sidebar-computer__title', chat.title), make('span', 'sidebar-computer__project', chat.project));
  open.title = [chat.title, chat.project, status].filter(Boolean).join(' · ');
  open.setAttribute('aria-label', `${chat.title}, ${chat.project} on ${computer.name}${status ? `, ${status}` : ''}`);
  open.addEventListener('click', () => void openComputer(computer.id, { workspace: chat.workspacePath, chatId: chat.id }));
  open.addEventListener('contextmenu', (event) => {
    event.preventDefault();
    event.stopPropagation();
    openContextMenu({ label: chat.title, clientX: event.clientX, clientY: event.clientY, restoreFocus: open, items: [
      { id: 'open', label: `Open on ${computer.name}`, onSelect: () => void openComputer(computer.id, { workspace: chat.workspacePath, chatId: chat.id }) },
      { id: 'lead', label: 'Make main lead', disabled: computer.state !== 'online', onSelect: () => makeMainLeadThere(computer, chat) },
      { id: 'bring', label: 'Continue on this computer…', disabled: computer.state !== 'online', onSelect: () => moveChat(computer, 'bring', chat) },
    ] });
  });
  item.append(open);
  return item;
}

function group(computer: Computer, collapsed: boolean, rerender: () => void): HTMLElement {
  const section = make('section', 'sidebar-computer');
  section.dataset.computerId = computer.id;
  section.dataset.state = computer.state;
  section.setAttribute('aria-label', `Chats on ${computer.name}`);
  const head = make('div', 'sidebar-automations__head');
  const toggle = make('button', 'sidebar-automations__toggle');
  toggle.type = 'button';
  toggle.setAttribute('aria-expanded', String(!collapsed));
  toggle.append(createIcon('deviceDesktop', { size: 13 }), make('span', 'sidebar-computer__name', computer.name));
  const waiting = computer.state === 'online' ? computer.chats.filter(chat => chat.status === 'needs_you').length : 0;
  if (waiting) {
    const badge = make('span', 'sidebar-computer__badge', String(waiting));
    badge.setAttribute('aria-label', `${waiting} waiting for you`);
    toggle.append(badge);
  }
  toggle.title = describeConnection(computer);
  toggle.addEventListener('click', () => { toggleCollapsed(computer.id); rerender(); });
  const more = make('button', 'sidebar-automations__hide');
  more.type = 'button';
  more.setAttribute('aria-label', `Actions for ${computer.name}`);
  more.setAttribute('aria-haspopup', 'menu');
  more.append(createIcon('more', { size: 13 }));
  const showMenu = (at: { clientX?: number; clientY?: number; anchor?: HTMLElement }) => {
    openContextMenu({ items: computerMenu(findComputer(computer.id) ?? computer), label: computer.name, restoreFocus: more, ...at });
  };
  more.addEventListener('click', () => showMenu({ anchor: more }));
  head.addEventListener('contextmenu', (event) => { event.preventDefault(); showMenu({ clientX: event.clientX, clientY: event.clientY }); });
  head.append(toggle, more);
  section.append(head);
  if (collapsed) return section;

  if (computer.state !== 'online') {
    const note = make('p', 'sidebar-computer__note', describeConnection(computer));
    note.setAttribute('role', 'status');
    section.append(note);
  }
  const chats = visibleChats(computer, expanded.has(computer.id));
  if (chats.length) {
    const list = make('ul', 'sidebar-computer__chats');
    list.append(...chats.map(chat => chatRow(computer, chat)));
    section.append(list);
  } else if (computer.state === 'online') section.append(make('p', 'sidebar-computer__note', 'No chats yet'));
  if (computer.chats.length > chats.length || expanded.has(computer.id) && computer.chats.length > SHORT_LIST) {
    const all = expanded.has(computer.id);
    const button = make('button', 'sidebar-computer__more', all ? 'Show fewer' : `Show all ${computer.chats.length}`);
    button.type = 'button';
    button.addEventListener('click', () => {
      if (!expanded.delete(computer.id)) expanded.add(computer.id);
      rerender();
    });
    section.append(button);
  }
  return section;
}

const signatures = new WeakMap<HTMLElement, string>();

/** Reused across renders; the sidebar repaints often, so rebuild only what changed. */
export function takeComputersSection(list: HTMLElement, computers: readonly Computer[], rerender: () => void): HTMLElement {
  let section = list.querySelector<HTMLElement>(':scope > #sidebarComputers');
  if (!section) {
    section = make('div', 'sidebar-computers');
    section.id = 'sidebarComputers';
  }
  if (section.hidden !== !computers.length) section.hidden = !computers.length;
  const collapsed = readCollapsed();
  const old = new Map([...section.children].map(node => [(node as HTMLElement).dataset.computerId, node as HTMLElement]));
  const next = computers.map(computer => {
    const signature = JSON.stringify([computer.name, describeConnection(computer), computer.state, computer.chats, collapsed.has(computer.id), expanded.has(computer.id)]);
    const existing = old.get(computer.id);
    if (existing && signatures.get(existing) === signature) return existing;
    const built = group(computer, collapsed.has(computer.id), rerender);
    signatures.set(built, signature);
    const focused = existing?.contains(document.activeElement) ? document.activeElement : null;
    if (focused) {
      const chatId = (focused as HTMLElement).dataset.chatId, className = focused.className;
      queueMicrotask(() => (chatId ? built.querySelector<HTMLElement>(`[data-chat-id="${CSS.escape(chatId)}"]`)
        : built.getElementsByClassName(className)[0] as HTMLElement | undefined)?.focus({ preventScroll: true }));
    }
    return built;
  });
  if (next.length !== section.children.length || next.some((node, index) => section.children[index] !== node)) section.replaceChildren(...next);
  return section;
}

/** Chats on reachable computers that wait for an answer, for "Needs you". */
export function computersNeedingYou(computers: readonly Computer[]): RemoteAttention[] {
  return computers.filter(computer => computer.state === 'online').flatMap(computer => computer.chats
    .filter(chat => chat.status === 'needs_you')
    .map(chat => ({
      key: `${computer.id}:${chat.id}`, title: chat.title, place: `${chat.project} on ${computer.name}`,
      open: () => void openComputer(computer.id, { workspace: chat.workspacePath, chatId: chat.id }),
    })));
}
