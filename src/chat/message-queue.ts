import type { Chat, QueuedComposerMessage } from '../types';
import type { Attachment } from '../attachments/types';
import { attachmentImageDataUrl } from '../attachments/attachment-image';
import { buildHistoryUserContent, persistableUserImages } from './build-api-messages';
import { randomUUID } from '../lib/random-id';
import {
  scheduleSaveSessions,
  touchChat,
} from '../state/sessions';
import { forceCloseAskQuestionModalForChat } from '../ui/question-cards-modal';
import { isChatTurnInProgress } from './chat-turn-guard';
import { sendRemoteChatCommand, shouldRelayChat } from './remote-chat-client';
import { setStatus } from '../ui/status';
import { notify, showToast } from '../ui/toast';
import { getFirstMessageSubmission } from './first-message-submission';

type QueueChangedListener = () => void;
var queueChangedListener: QueueChangedListener | null = null;
const editing = new Set<string>();
const sendingManagedMessages = new WeakMap<Chat, QueuedComposerMessage>();

/** Hold a queued message in place while its inline editor is open. */
export function setQueuedMessageEditing(chatId: string, id: string, active: boolean): void {
  const key = `${chatId}:${id}`;
  if (active) editing.add(key);
  else editing.delete(key);
}

export function setPendingMessageQueueChangedListener(
  listener: QueueChangedListener | null,
): void {
  queueChangedListener = listener;
}

function notifyPendingMessageQueueChanged(): void {
  queueChangedListener?.();
}

/** Return the chat queue array (empty when unset). */
export function getPendingMessageQueue(chat: Chat): QueuedComposerMessage[] {
  return Array.isArray(chat.pendingMessageQueue) ? chat.pendingMessageQueue : [];
}

/** Count of queued follow-ups for UI badges. */
export function getPendingMessageQueueCount(chat: Chat): number {
  return getPendingMessageQueue(chat).filter(item => item.kind !== 'steer').length;
}

/** Accepted steering belongs in the conversation while the runner catches up. */
export function getPendingTranscriptMessages(chat: Chat): QueuedComposerMessage[] {
  const items = getPendingMessageQueue(chat).filter(item => item.kind === 'steer' && !item.hiddenFromTranscript &&
    !chat.history.some(message => message.role === 'user' && message.commandId === item.id));
  if (chat.pendingSteerMessage?.trim()) items.unshift({ id: 'legacy-steer', text: chat.pendingSteerMessage.trim(), createdAt: 0, kind: 'steer' });
  const sending = getSendingManagedMessage(chat);
  const submitted = getFirstMessageSubmission(chat);
  // The first message's local echo is that same input: until the send's receipt
  // returns it still has its local id, while a server frame may already list the
  // input under its command id. Show it once, in the bubble already painted.
  if (sending && !submitted && !items.includes(sending)) items.unshift(sending);
  if (submitted && !items.some(item => item.id === submitted.id)) items.unshift(submitted);
  return items;
}

/** The accepted human input starting an idle managed chat, presented outside its saved history. */
export function getSendingManagedMessage(chat: Chat): QueuedComposerMessage | undefined {
  if (chat.chatCommandVersion !== 1) return;
  const pending = chat.agentPendingCommand;
  const item = getPendingMessageQueue(chat)[0];
  const execution = chat.agentExecution;
  const sending = sendingManagedMessages.get(chat);
  if (sending) {
    if (chat.history.some(message => message.role === 'user' && message.commandId === sending.id)) {
      sendingManagedMessages.delete(chat);
    } else if (!pending && execution?.commandId === sending.id && ['running', 'loading_model'].includes(execution.status)) return sending;
    sendingManagedMessages.delete(chat);
  }
  if (isChatTurnInProgress(chat.id)) return;
  if (!pending || pending.held || pending.errorCode || !['accepted', 'queued'].includes(pending.state) ||
      !item || pending.commandId !== item.id || item.provenance?.actor !== 'human' || item.hiddenFromTranscript ||
      chat.history.some(message => message.role === 'user' && message.commandId === item.id) ||
      editing.has(`${chat.id}:${item.id}`) ||
      execution && !['completed', 'settled', 'failed', 'stopped', 'cancelled'].includes(execution.status)) return;
  sendingManagedMessages.set(chat, item);
  return item;
}

function normalizeQueueItem(raw: unknown): QueuedComposerMessage | null {
  if (!raw || typeof raw !== 'object') return null;
  const row = raw as Partial<QueuedComposerMessage>;
  const text = typeof row.text === 'string' ? row.text.trim() : '';
  if (!text) return null;
  const id = typeof row.id === 'string' && row.id.trim() ? row.id.trim() : randomUUID();
  const createdAt =
    typeof row.createdAt === 'number' && Number.isFinite(row.createdAt)
      ? row.createdAt
      : Date.now();
  return { id, text, createdAt, ...(row.kind === 'steer' ? { kind: 'steer' as const } : {}),
    ...(Array.isArray(row.images) ? { images: row.images.filter(image => typeof image?.name === 'string' &&
      typeof image.dataUrl === 'string' && image.dataUrl.startsWith('data:image/')) } : {}),
    ...(Array.isArray(row.fluid) ? { fluid: row.fluid.filter(ref => typeof ref?.clipId === 'string' && typeof ref.storyboard === 'string') } : {}) };
}

/** Validate persisted queue rows on session load. */
export function ensurePendingMessageQueue(
  raw: unknown,
): QueuedComposerMessage[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const items = raw.map(normalizeQueueItem).filter(Boolean) as QueuedComposerMessage[];
  return items.length ? items : undefined;
}

/** Append a follow-up to the queue while the chat is streaming. */
export function enqueueComposerMessage(chat: Chat, text: string, attachments: Attachment[] = []): boolean {
  const trimmed = buildHistoryUserContent(text, attachments).trim();
  if (!trimmed) return false;
  const images = persistableUserImages(attachments);
  if (images.length !== attachments.filter(attachment => Boolean(attachmentImageDataUrl(attachment))).length) {
    showToast('Attached images exceed this conversation\'s saved image limit. Remove an image and retry.');
    return false;
  }
  forceCloseAskQuestionModalForChat(chat.id);
  const queue = getPendingMessageQueue(chat);
  if (!Array.isArray(chat.pendingMessageQueue)) {
    chat.pendingMessageQueue = queue;
  }
  chat.pendingMessageQueue!.push({
    id: randomUUID(),
    text: trimmed,
    createdAt: Date.now(),
    ...(images.length ? { images } : {}),
  });
  touchChat(chat);
  scheduleSaveSessions();
  notifyPendingMessageQueueChanged();
  return true;
}

/** Remove one queued follow-up by id. */
export function removeQueuedMessage(chat: Chat, id: string): boolean {
  if (shouldRelayChat(chat.id)) {
    void sendRemoteChatCommand(chat.id, 'remove', { itemId: id }).catch(error => setStatus('err', String(error?.message || error)));
    return true;
  }
  const queue = getPendingMessageQueue(chat);
  const index = queue.findIndex((item) => item.id === id);
  if (index < 0) return false;
  queue.splice(index, 1);
  editing.delete(`${chat.id}:${id}`);
  chat.pendingMessageQueue = queue.length > 0 ? queue : undefined;
  touchChat(chat);
  scheduleSaveSessions();
  notifyPendingMessageQueueChanged();
  return true;
}

/** Update queued message text (edit in place). */
export function updateQueuedMessage(chat: Chat, id: string, text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (shouldRelayChat(chat.id)) {
    void sendRemoteChatCommand(chat.id, 'edit', { itemId: id, text: trimmed }).catch(error => setStatus('err', String(error?.message || error)));
    return true;
  }
  const queue = getPendingMessageQueue(chat);
  const item = queue.find((entry) => entry.id === id);
  if (!item) return false;
  item.text = trimmed;
  chat.pendingMessageQueue = queue;
  touchChat(chat);
  scheduleSaveSessions();
  notifyPendingMessageQueueChanged();
  return true;
}

/** Keep unapplied corrections available after Stop, failure, or a boundary-free reply. */
export function preservePendingSteer(chat: Chat): void {
  const text = chat.pendingSteerMessage?.trim();
  if (!text) return;
  chat.pendingSteerMessage = undefined;
  chat.pendingMessageQueue = [{ id: randomUUID(), text, createdAt: Date.now(), kind: 'steer' }, ...getPendingMessageQueue(chat)];
  touchChat(chat);
  scheduleSaveSessions();
  notifyPendingMessageQueueChanged();
}

export type PushQueuedMessageNowResult = 'sent' | 'deferred' | false;

/** Promote a queued item to steer while streaming, or send immediately when idle. */
export function pushQueuedMessageNow(chat: Chat, id: string): PushQueuedMessageNowResult {
  // Only a server chat has a live queue; a retired-engine chat is read-only.
  if (!shouldRelayChat(chat.id)) return false;
  const revision = getPendingMessageQueue(chat).find(item => item.id === id)?.commandRevision;
  const push = () => sendRemoteChatCommand(chat.id, 'push', { itemId: id });
  void push().catch(error => {
    const message = String(error?.message || error);
    if (!chat.lead) { setStatus('err', message); return; }
    notify({ tone: 'error', title: 'Could not confirm delivery', message, durationMs: null, dedupeKey: `push:${id}:${revision}`,
      actions: [{ label: 'Retry', run: () => {
        if (!getPendingMessageQueue(chat).some(item => item.id === id && item.kind !== 'steer' && item.commandRevision === revision)) {
          throw new Error('This queued message changed or was already sent.');
        }
        return push();
      } }] });
  });
  return 'sent';
}

/** Drop all queued follow-ups (e.g. chat delete). */
export function clearPendingMessageQueue(chat: Chat): void {
  if (!chat.pendingMessageQueue?.length) return;
  for (const item of chat.pendingMessageQueue) editing.delete(`${chat.id}:${item.id}`);
  chat.pendingMessageQueue = undefined;
  touchChat(chat);
  scheduleSaveSessions();
  notifyPendingMessageQueueChanged();
}

/** @internal Test hook — append a queue row with a fixed id. */
export function enqueueComposerMessageForTests(
  chat: Chat,
  item: QueuedComposerMessage,
): void {
  if (!Array.isArray(chat.pendingMessageQueue)) {
    chat.pendingMessageQueue = [];
  }
  chat.pendingMessageQueue.push(item);
  touchChat(chat);
  scheduleSaveSessions();
  notifyPendingMessageQueueChanged();
}
