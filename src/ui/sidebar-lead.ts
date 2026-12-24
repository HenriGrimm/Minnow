/**
 * The workspace Lead in the Code sidebar: one row at the top of the chat list,
 * named for the workspace, that opens the Lead chat (or starts one). Chats the
 * Lead started list in the ordinary sections with a small Lead mark; their
 * working / needs-you / ready counts roll up into this row.
 */
import type { Chat } from '../types';
import { workspacePathsEqual } from '../lib/normalize-workspace-path';
import { hasUnsettledAgentWork } from '../state/chat-relationships';
import { setAttributeIfChanged } from './dom-write';
import { createIcon } from './icon';
import { workspaceGlyph } from './workspace-icon';

export type LeadChildState = 'working' | 'needs_you' | 'ready' | 'idle';

/** The same reading the server uses for its Lead updates, from summary fields only. */
export function leadChildState(chat: Chat): LeadChildState {
  const status = chat.agentExecution?.status;
  if (chat.agentRequestSummary?.length || status === 'waiting_for_input' || status === 'waiting_for_approval' || status === 'recovery_required') return 'needs_you';
  if (hasUnsettledAgentWork(chat)) return 'working';
  if (status === 'completed' && chat.unread) return 'ready';
  return 'idle';
}

export function findWorkspaceLead(chats: readonly Chat[], workspacePath: string): Chat | undefined {
  if (!workspacePath) return undefined;
  return chats.find(chat => chat.lead?.version === 1 && Boolean(chat.workspacePath) && workspacePathsEqual(chat.workspacePath!, workspacePath));
}

/** Every chat the person talks to can lead; agents' own chats cannot. */
export function canBecomeLead(chat: Chat): boolean {
  return !chat.agentConversation && !chat.lead && !chat.automation && !chat.movedTo && !chat.archivedAt && Boolean(chat.workspacePath);
}

export interface LeadSummary { working: number; needsYou: number; ready: number }

// Reading a Lead's rollup doesn't mean the child transcripts were opened.
const readyKey = (leadId: string) => 'minnow.workspace.lead.ready.v1:' + leadId;
const readyStamp = (chat: Chat) => JSON.stringify([chat.id, chat.agentExecution?.executionId, chat.agentExecution?.updatedAt]);

function readReady(leadId: string): Set<string> {
  try { return new Set(JSON.parse(localStorage.getItem(readyKey(leadId)) ?? '[]')); }
  catch { return new Set(); }
}

export function acknowledgeLeadReady(chats: readonly Chat[], leadId: string): boolean {
  const seen = readReady(leadId);
  const ready = chats.filter(chat => chat.startedByLead === leadId && leadChildState(chat) === 'ready').map(readyStamp);
  if (!ready.some(stamp => !seen.has(stamp))) return false;
  try { localStorage.setItem(readyKey(leadId), JSON.stringify(ready)); }
  catch { return false; }
  return true;
}

/** Chats this Lead started on the person's other computers (see computers/shared-lead.ts). */
let chatsElsewhere: (leadId: string) => readonly { state: string }[] = () => [];
export function setLeadChatsElsewhere(read: typeof chatsElsewhere): void { chatsElsewhere = read; }

export function summarizeLeadChats(chats: readonly Chat[], leadId: string): LeadSummary {
  const summary: LeadSummary = { working: 0, needsYou: 0, ready: 0 };
  const seen = readReady(leadId);
  for (const chat of chats) {
    if (chat.startedByLead !== leadId) continue;
    const state = leadChildState(chat);
    if (state === 'working') summary.working++;
    else if (state === 'needs_you') summary.needsYou++;
    else if (state === 'ready' && !seen.has(readyStamp(chat))) summary.ready++;
  }
  for (const { state } of chatsElsewhere(leadId)) {
    if (state === 'needs_you') summary.needsYou++;
    else if (state === 'working' || state === 'waiting') summary.working++;
  }
  return summary;
}

/** "2 working · 1 needs you", or '' when nothing is going on. */
export function leadSummaryText(summary: LeadSummary): string {
  return [
    summary.needsYou ? `${summary.needsYou} need${summary.needsYou === 1 ? 's' : ''} you` : '',
    summary.working ? `${summary.working} working` : '',
    summary.ready ? `${summary.ready} ready` : '',
  ].filter(Boolean).join(' · ');
}

function workspaceName(path: string): string {
  const parts = path.replace(/[\\/]+$/, '').split(/[\\/]/);
  return parts.at(-1) || 'Workspace';
}

export interface LeadRowHooks {
  identity?: { id: string; name: string; iconLabel?: string };
  open: (chatId: string) => void;
  start: () => void;
  /** The project's main Lead when it is on another computer. */
  elsewhere?: { computerName: string; online: boolean; open: () => void };
  /** Right-click on an existing Lead: the chat actions (archive, delete, copy, export). */
  menu?: (chatId: string, x: number, y: number) => void;
}

/**
 * The row, reused across renders. With no Lead yet it offers to start one;
 * the same place then opens it.
 */
export function takeLeadRow(list: HTMLElement, chats: readonly Chat[], workspacePath: string, highlightChatId: string | null, hooks: LeadRowHooks): HTMLElement {
  const id = hooks.identity?.id ?? 'sidebarLead';
  let section = list.querySelector<HTMLElement>(':scope > #' + id);
  if (!section) {
    section = document.createElement('section');
    section.id = id;
    section.className = 'sidebar-lead';
    section.setAttribute('aria-label', 'Workspace Lead');
  }
  if (section.hidden !== !workspacePath) section.hidden = !workspacePath;
  if (section.hidden) { section.replaceChildren(); return section; }
  const lead = findWorkspaceLead(chats, workspacePath);
  const name = hooks.identity?.name || workspaceName(workspacePath);
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'sidebar-lead__row';
  button.dataset.leadState = lead ? 'ready' : 'none';
  if (lead) button.dataset.chatId = lead.id;
  const icon = workspaceGlyph(workspacePath, hooks.identity?.iconLabel ?? name);
  icon.classList.add('sidebar-lead__icon');
  const label = document.createElement('span');
  label.className = 'sidebar-lead__label';
  const title = document.createElement('span');
  title.className = 'sidebar-lead__name';
  title.textContent = name;
  const role = document.createElement('span');
  role.className = 'sidebar-lead__role';
  role.textContent = 'Lead';
  label.append(title, role);
  const status = document.createElement('span');
  status.className = 'sidebar-lead__status';
  button.append(icon, label, status);
  if (!lead && hooks.elsewhere) {
    const { computerName, online, open } = hooks.elsewhere;
    button.dataset.leadState = 'elsewhere';
    status.textContent = online ? `on ${computerName}` : `on ${computerName}, offline`;
    button.title = `The Lead for ${name} is on ${computerName} and works on both computers. Right-click any chat to move it here.`;
    button.setAttribute('aria-label', `${name} Lead, on ${computerName}${online ? '' : ', offline'}`);
    button.addEventListener('click', open);
  } else if (!lead) {
    status.textContent = 'Start';
    button.title = `Start a Lead for ${name} to manage issues, review changes and assign work to chats.`;
    button.setAttribute('aria-label', `Start a Lead for ${name}`);
    button.addEventListener('click', () => hooks.start());
  } else {
    const summary = summarizeLeadChats(chats, lead.id);
    const text = leadSummaryText(summary);
    status.textContent = text;
    if (summary.needsYou) {
      const badge = document.createElement('span');
      badge.className = 'sidebar-lead__badge';
      badge.textContent = String(summary.needsYou);
      badge.setAttribute('aria-hidden', 'true');
      status.replaceChildren(badge);
      status.title = text;
    }
    const busy = hasUnsettledAgentWork(lead);
    if (busy) button.dataset.leadBusy = 'true';
    if (lead.unread && !busy) {
      const dot = document.createElement('span');
      dot.className = 'sidebar-lead__dot';
      dot.setAttribute('aria-hidden', 'true');
      button.append(dot);
    }
    button.classList.toggle('active', highlightChatId === lead.id);
    if (highlightChatId === lead.id) button.setAttribute('aria-current', 'page');
    button.title = `${name} Lead${text ? `\n${text}` : ''}`;
    button.setAttribute('aria-label', [`${name} Lead`, busy ? 'working' : '', text, lead.unread ? 'new reply' : ''].filter(Boolean).join(', '));
    button.addEventListener('click', () => hooks.open(lead.id));
    if (hooks.menu) {
      const menu = hooks.menu;
      button.addEventListener('contextmenu', (event) => { event.preventDefault(); menu(lead.id, event.clientX, event.clientY); });
    }
  }
  // The sidebar repaints several times a second while chats run. Keep the painted row when it
  // reads the same: its listeners call the same hooks for the same Lead.
  const current = section.firstElementChild as HTMLButtonElement | null;
  if (section.childElementCount === 1 && current?.isEqualNode(button)) return section;
  // A child's status changes the rollup, not the busy Lead's pulse.
  if (current?.dataset.leadBusy && button.dataset.leadBusy && current.dataset.chatId === lead?.id &&
      current.firstElementChild?.isEqualNode(icon)) {
    for (const attr of ['class', 'title', 'aria-label', 'aria-current']) {
      setAttributeIfChanged(current, attr, button.getAttribute(attr));
    }
    for (const child of [label, status]) {
      const previous = current.querySelector('.' + child.className);
      if (previous && !previous.isEqualNode(child)) previous.replaceWith(child);
    }
    return section;
  }
  section.replaceChildren(button);
  return section;
}

/** A small mark on a chat the Lead started; its status already shows in the row's dot. */
export function syncChatItemLeadMark(row: HTMLElement, chat: Chat): void {
  const titleRow = row.querySelector('.chat-item-title-row');
  if (!titleRow) return;
  let mark = titleRow.querySelector<HTMLElement>('.chat-item-lead-mark');
  const elsewhere = chat.leadElsewhere?.name;
  if (!chat.startedByLead && !elsewhere) { mark?.remove(); return; }
  if (!mark) {
    mark = createIcon('lead', { size: 11, className: 'chat-item-lead-mark' });
    mark.removeAttribute('aria-hidden');
    mark.setAttribute('role', 'img');
    titleRow.querySelector('.chat-item-name')?.after(mark);
  }
  const label = elsewhere ? `Started by the Lead on ${elsewhere}` : 'Started by the Lead';
  setAttributeIfChanged(mark, 'aria-label', label);
  setAttributeIfChanged(mark, 'title', `${label}. It hears when this chat finishes or needs you.`);
}
