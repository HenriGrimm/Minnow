/**
 * The workspace Lead on the phone. The Chats list opens with a Lead card (the
 * same row the desktop sidebar pins at the top): it starts the Lead, opens it,
 * and rolls up the chats it started. Inside the Lead's thread, a sheet lists
 * those chats by state so the person can jump to the one that needs them.
 */

import { hasUnsettledAgentWork } from '../state/chat-relationships';
import { getChatSummaryPreview } from '../state/sessions';
import { PLACEHOLDER_CHAT_NAME } from '../constants';
import { findWorkspaceLead, leadChildState, leadSummaryText, summarizeLeadChats, type LeadChildState } from '../ui/sidebar-lead';
import { leadElsewhereFor, openChatElsewhere } from '../ui/computers/shared-lead';
import { readLeadStatus } from '../ui/lead-start';
import type { Chat } from '../types';
import { chatPreview } from './chat-preview';
import { el, icon, shortTime } from './dom';
import { pickFromSheet } from './sheet';

export const LEAD_GLYPH = 'fi-rr-chart-network';

const IDLE_COPY = 'Tell it what you want done. It starts chats for the work and reports back.';
const START_COPY = 'One chat that hands work to other chats and tells you when they need you.';

export function isWorkspaceLead(chat: Chat | undefined): boolean {
  return chat?.lead?.version === 1;
}

function titleOf(chat: Chat): string {
  const name = chat.name?.trim();
  return name && name !== PLACEHOLDER_CHAT_NAME ? name : 'Untitled chat';
}

/** The chats a Lead started, most urgent first, then newest. */
export function leadChildren(chats: readonly Chat[], leadId: string): Chat[] {
  const rank: Record<LeadChildState, number> = { needs_you: 0, working: 1, ready: 2, idle: 3 };
  return chats
    .filter(chat => chat.startedByLead === leadId)
    .sort((a, b) => rank[leadChildState(a)] - rank[leadChildState(b)]
      || (b.lastMessageAt ?? b.updatedAt ?? 0) - (a.lastMessageAt ?? a.updatedAt ?? 0));
}

/** Lead card at the top of the Chats list. Start when the workspace has none. */
export function leadCard(chats: readonly Chat[], workspacePath: string, hooks: {
  open(chatId: string): void;
  start(): void;
  starting: boolean;
}): HTMLElement | null {
  if (!workspacePath) return null;
  const lead = findWorkspaceLead(chats, workspacePath);
  const elsewhere = lead ? undefined : leadElsewhereFor(workspacePath);
  if (elsewhere) {
    return el('button', {
      className: 'm-lead-card',
      attrs: { type: 'button', 'aria-label': `Lead, on ${elsewhere.computerName}` },
      dataset: { state: 'elsewhere' },
      on: { click: () => openChatElsewhere({ id: elsewhere.computerId, name: elsewhere.computerName }, elsewhere.chatId) },
    },
    el('span', { className: 'm-lead-card__icon' }, icon(LEAD_GLYPH, 16)),
    el('span', { className: 'm-lead-card__main' },
      el('span', { className: 'm-lead-card__title', text: 'Lead' }),
      el('span', { className: 'm-lead-card__body', text: `On ${elsewhere.computerName}${elsewhere.online ? '' : ', which is offline'}. It also works on this computer.` })));
  }
  if (!lead) {
    return el('button', {
      className: 'm-lead-card m-lead-card--start',
      attrs: { type: 'button', disabled: hooks.starting, 'aria-busy': hooks.starting ? 'true' : null },
      on: { click: () => hooks.start() },
    },
    el('span', { className: 'm-lead-card__icon' }, icon(LEAD_GLYPH, 16)),
    el('span', { className: 'm-lead-card__main' },
      el('span', { className: 'm-lead-card__title', text: hooks.starting ? 'Starting the Lead…' : 'Start a Lead' }),
      el('span', { className: 'm-lead-card__body', text: START_COPY })),
    el('span', { className: 'm-lead-card__go' }, icon('fi-rr-angle-small-right', 18)));
  }
  const summary = summarizeLeadChats(chats, lead.id);
  const text = leadSummaryText(summary);
  const busy = hasUnsettledAgentWork(lead);
  const state = summary.needsYou ? 'needs-you' : busy ? 'working' : lead.unread ? 'unread' : 'idle';
  const status = busy ? (text ? `Working · ${text}` : 'Working…')
    : text || chatPreview(lead, getChatSummaryPreview(lead.id)) || IDLE_COPY;
  const stats = el('span', { className: 'm-lead-card__stats' });
  for (const [count, label, kind] of [
    [summary.needsYou, summary.needsYou === 1 ? 'needs you' : 'need you', 'needs-you'],
    [summary.working, 'working', 'working'],
    [summary.ready, 'ready', 'ready'],
  ] as const) {
    if (!count) continue;
    stats.append(el('span', { className: 'm-lead-card__stat', dataset: { kind } },
      el('strong', { text: String(count) }), ` ${label}`));
  }
  return el('button', {
    className: 'm-lead-card',
    attrs: {
      type: 'button',
      'aria-label': ['Lead', busy ? 'working' : '', text, lead.unread ? 'new reply' : ''].filter(Boolean).join(', '),
    },
    dataset: { chatId: lead.id, state },
    on: { click: () => hooks.open(lead.id) },
  },
  el('span', { className: 'm-lead-card__icon' }, icon(LEAD_GLYPH, 16)),
  el('span', { className: 'm-lead-card__main' },
    el('span', { className: 'm-lead-card__top' },
      el('span', { className: 'm-lead-card__title', text: 'Lead' }),
      el('span', { className: 'm-lead-card__time', text: shortTime(lead.lastMessageAt ?? lead.updatedAt) })),
    stats.childElementCount ? stats : el('span', { className: 'm-lead-card__body', text: status })),
  summary.needsYou
    ? el('span', { className: 'm-lead-card__badge', attrs: { 'aria-hidden': 'true' }, text: String(summary.needsYou) })
    : el('span', { className: 'm-lead-card__go' }, icon('fi-rr-angle-small-right', 18)));
}

const STATE_COPY: Record<LeadChildState, { label: string; swatch: string }> = {
  needs_you: { label: 'Needs you', swatch: 'var(--mn-warning)' },
  working: { label: 'Working', swatch: 'var(--mn-accent)' },
  ready: { label: 'Finished', swatch: 'var(--mn-success)' },
  idle: { label: 'Idle', swatch: 'var(--mn-graphite-text-subtle)' },
};

/** Sheet of the chats the Lead started; picking one opens it. */
export async function openLeadChatsSheet(chats: readonly Chat[], leadId: string, openChat: (chatId: string) => void): Promise<void> {
  const children = leadChildren(chats, leadId);
  const elsewhere = await readLeadStatus(leadId, AbortSignal.timeout(4000)).then(status => status.chats.filter(chat => chat.computer), () => []);
  const count = children.length + elsewhere.length;
  const title = count ? `Chats the Lead started · ${count}` : 'Chats the Lead started';
  const picked = await pickFromSheet<string | null>(title, count ? [...children.map(chat => {
    const state = STATE_COPY[leadChildState(chat)];
    const preview = chatPreview(chat, getChatSummaryPreview(chat.id));
    return {
      value: chat.id,
      label: titleOf(chat),
      description: [state.label, preview].filter(Boolean).join(' · '),
      swatch: state.swatch,
    };
  }), ...elsewhere.map(chat => {
    // Listed so the person knows; the phone is connected to one computer and cannot open these.
    const state = STATE_COPY[chat.state === 'waiting' ? 'working' : chat.state as LeadChildState] ?? STATE_COPY.idle;
    return { value: null, label: chat.title, description: `${state.label} · on ${chat.computer!.name}`, swatch: state.swatch, disabled: true };
  })] : [{ value: null, label: 'No chats yet', description: 'Ask the Lead for something. The chats it starts show here.', glyph: LEAD_GLYPH, disabled: true }]);
  if (picked) openChat(picked);
}
