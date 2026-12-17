import type { Chat, Message } from '../types';
import { chatMutationVersion } from '../state/chat-mutation-version';

interface MountedChat {
  chat: Chat;
  history: Message[];
  length: number;
  updatedAt: number;
  revision: number;
  mode: Chat['modeId'];
  last: Message | undefined;
  content: unknown;
  anchor: Element;
  transcript?: { start: number; messages: Message[] };
}

const mounted = new WeakMap<HTMLElement, MountedChat>();
const contentOf = (row: Message | undefined): unknown => row && 'content' in row ? row.content : undefined;
// Fields settled after a row is first shown: the turn's outcome and duration on its
// opening input (read only by the work summary, which the append path re-syncs), and
// a round's stats and usage on its assistant row (updated in place).
const SETTLED_LATER: Partial<Record<Message['role'], readonly string[]>> = {
  user: ['workStatus', 'workDurationMs'], assistant: ['stats', 'usage'],
};
const withoutSettled = (row: Message | undefined): unknown => {
  const keys = row && SETTLED_LATER[row.role];
  if (!keys) return row;
  const rest: Record<string, unknown> = { ...row };
  for (const key of keys) delete rest[key];
  return rest;
};
const sameMessage = (prior: Message | undefined, next: Message | undefined): boolean => prior === next ||
  JSON.stringify(withoutSettled(prior)) === JSON.stringify(withoutSettled(next));

/** Track only the currently mounted view; no detached transcript DOM is retained. */
export function rememberChatSurface(area: HTMLElement, chat: Chat): void {
  const anchor = area.querySelector(':scope > [data-history-index]') ?? area.firstElementChild;
  if (!anchor) { mounted.delete(area); return; }
  const start = Number(area.dataset.historyStart);
  const transcript = chat.chatCommandVersion === 1 && Number.isSafeInteger(start) && start >= 0 &&
    !area.classList.contains('chat-area--hub') && (chat.history.length > 0 || area.querySelector('.msg--sending'))
    ? { start, messages: chat.history.slice(start) } : undefined;
  mounted.set(area, { chat, history: chat.history, length: chat.history.length,
    updatedAt: chat.updatedAt, revision: chatMutationVersion(chat), mode: chat.modeId, last: chat.history.at(-1),
    content: contentOf(chat.history.at(-1)), anchor, transcript });
}

/** Append-only server frames keep mounted messages, disclosures and the history pager alive. */
export function chatHistoryAppendStart(area: HTMLElement, chat: Chat): number | undefined {
  const state = mounted.get(area);
  if (!state?.transcript || state.chat !== chat || state.mode !== chat.modeId ||
      state.length > chat.history.length || !area.contains(state.anchor)) return;
  const { start, messages } = state.transcript;
  if (Number(area.dataset.historyStart) !== start) return;
  for (let i = start; i < state.length; i++) {
    const prior = messages[i - start];
    // Only the transmitted tail normally changes identity. Avoid duplicating
    // the entire loaded transcript as JSON on every cold mount.
    if (!sameMessage(prior, chat.history[i])) return;
  }
  if (chat.history.slice(state.length).some(message => message.role === 'context' || message.role === 'injection')) return;
  return state.length;
}

/** Mounted assistant rows whose stats or usage settled after they were painted. */
export function settledMetricRows(area: HTMLElement, chat: Chat): number[] {
  const state = mounted.get(area);
  if (!state?.transcript || state.chat !== chat) return [];
  const { start, messages } = state.transcript;
  const rows: number[] = [];
  for (let i = start; i < Math.min(state.length, chat.history.length); i++) {
    const prior = messages[i - start], next = chat.history[i];
    if (prior === next || next?.role !== 'assistant' || prior?.role !== 'assistant') continue;
    if (JSON.stringify(prior.stats) !== JSON.stringify(next.stats) || JSON.stringify(prior.usage) !== JSON.stringify(next.usage)) rows.push(i);
  }
  return rows;
}

export function forgetChatSurface(area: HTMLElement): void {
  mounted.delete(area);
}

/** A repaint of the same conversation keeps pages the reader already requested. */
export function retainedChatHistoryStart(area: HTMLElement, chat: Chat): number | undefined {
  const state = mounted.get(area);
  if (state?.chat !== chat || !area.contains(state.anchor)) return undefined;
  const start = Number(area.dataset.historyStart);
  return Number.isSafeInteger(start) && start >= 0 ? start : undefined;
}

/** Session mutations call touchChat; reference checks also fence replacement and append paths. */
export function hasCurrentChatSurface(area: HTMLElement, chat: Chat): boolean {
  const state = mounted.get(area);
  return Boolean(state && state.chat === chat && state.history === chat.history &&
    state.length === chat.history.length && state.updatedAt === chat.updatedAt &&
    state.revision === chatMutationVersion(chat) &&
    state.mode === chat.modeId && state.last === chat.history.at(-1) &&
    state.content === contentOf(chat.history.at(-1)) && area.contains(state.anchor));
}
