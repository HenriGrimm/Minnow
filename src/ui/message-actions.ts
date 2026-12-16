import { showToast } from './toast';
import { isActiveChatStreaming } from '../chat/streaming-state';
import { forkFromUserIndex } from '../chat/fork-from-run';
import { formatComposerTextFromHistory, parseSkillTagFromHistory } from '../skills/history-content';
import { stripIssueRefBlocks } from '../chat/issue-mentions';
import { findChatById, getActiveChat } from '../state/sessions';
import { appConfirm } from './app-dialog';
import { setStatus } from './status';
import { CANONICAL_HISTORY_HINT, hasUnsettledAgentWork, supportsManagedHistoryMutation } from '../state/chat-relationships';
import type { Chat } from '../types';
import type { ManagedHistoryAction } from '../chat/managed-chat-client';
import { splitHistoryUserContentForEdit } from '../chat/user-message-parts';
import { formatHistoryWithSkillTag } from '../skills/parse-slash';

export type MessageTurnKind = 'user' | 'assistant' | 'assistant-tools';

export interface MessageActionTarget {
  chatId: string;
  historyIndex: number;
  turnKind: MessageTurnKind;
}

let openMenu: HTMLElement | null = null;
let closeMenuListeners: (() => void) | undefined;
/** Close any open message actions dropdown. */
export function closeMessageActionsMenu(): void {
  if (!openMenu) return;
  openMenu.remove();
  openMenu = null;
  closeMenuListeners?.();
  closeMenuListeners = undefined;
}

function guardStreaming(): boolean {
  if (!isActiveChatStreaming()) return false;
  showToast('Finish or stop the current reply first');
  return true;
}

function getCopyText(wrap: HTMLElement): string {
  const bubble = wrap.querySelector('.msg-bubble') as HTMLElement | null;
  const stored = bubble?.dataset.historyContent;
  if (stored) return stripIssueRefBlocks(formatComposerTextFromHistory(stored));
  if (bubble) return (bubble.textContent ?? '').trim();
  return (wrap.textContent ?? '').trim();
}

/** Copy a message row's text; shared by the ⋮ menu and the reply footer. */
export function copyMessageRow(wrap: HTMLElement): void {
  copyMessageRows([wrap]);
}

/** Copy all visible parts of a reply separated by bookkeeping calls. */
export function copyMessageRows(rows: readonly HTMLElement[]): void {
  const text = rows.map(getCopyText).filter(Boolean).join('\n\n');
  void navigator.clipboard.writeText(text).then(
    () => showToast('Copied'),
    () => setStatus('err', 'Could not copy'),
  );
}

/** Resend the user turn that produced this assistant row. */
export function remakeAssistantRow(chatId: string, historyIndex: number): void {
  if (guardStreaming()) return;
  const chat = findChatById(chatId);
  if (!chat) return;
  if (supportsManagedHistoryMutation(chat)) {
    const userIndex = managedReplayIndex(chat, historyIndex - 1);
    if (userIndex >= 0) void runManagedHistoryAction(chat, userIndex, 'replay');
    return;
  }
  showToast(CANONICAL_HISTORY_HINT);
}

function canReplayManagedMessage(chat: Chat, index: number): boolean {
  const row = chat.history[index];
  return row?.role === 'user' && typeof row.content === 'string' && !row.steer && !row.hiddenFromTranscript &&
    (!row.provenance || row.provenance.actor === 'human');
}

function managedReplayIndex(chat: Chat, from: number): number {
  for (let index = from; index >= 0; index--) {
    if (canReplayManagedMessage(chat, index)) return index;
  }
  return -1;
}

async function runManagedHistoryAction(chat: Chat, index: number, action: ManagedHistoryAction['action']): Promise<void> {
  if (chat.agentExecution?.status === 'recovery_required') {
    showToast('Resolve the interrupted execution before changing this chat’s history');
    return;
  }
  if (guardStreaming()) return;
  if (hasUnsettledAgentWork(chat) || chat.agentTaskAttention?.pendingCount) {
    showToast('Finish or stop the current work before changing this chat’s history');
    return;
  }
  const digest = chat.historyDigest;
  if (!digest) { setStatus('err', 'The saved messages are still loading. Try again after the chat refreshes.'); return; }
  const row = chat.history[index];
  if (!row) return;
  let change: ManagedHistoryAction;
  const hasLaterMessages = index < chat.history.length - 1;
  if (action === 'edit' && row.role === 'user') {
    const draft = splitHistoryUserContentForEdit(row.content);
    const { skillId, displayText } = parseSkillTagFromHistory(stripIssueRefBlocks(draft.text));
    const input = document.createElement('textarea');
    input.className = 'app-dialog-panel__input';
    input.rows = 5;
    input.setAttribute('aria-label', 'Message text');
    input.value = displayText;
    const details = [hasLaterMessages ? 'Saving replaces the messages after this one.' : 'Saving sends this message again.'];
    if (draft.attachments.length || row.images?.length) details.push('Attachments are kept.');
    const ok = await appConfirm(details.join(' '), { title: 'Edit message', confirmLabel: 'Save and replay', body: input, initialFocus: input });
    if (!ok) return;
    const { attachMentionedIssues } = await import('../chat/issue-mention-context');
    const userText = input.value.trim();
    const display = skillId ? formatHistoryWithSkillTag(userText, skillId) : userText;
    const message = [attachMentionedIssues(display, userText, chat.workspacePath), ...draft.attachments].filter(Boolean).join('\n\n');
    if (!message.trim()) { setStatus('err', 'Enter a message before replaying'); return; }
    change = { action, message, text: userText };
  } else if (action === 'delete') {
    if (!await appConfirm(hasLaterMessages ? 'Delete this message and all messages after it?' : 'Delete this message?', { confirmLabel: 'Delete', danger: true })) return;
    change = { action };
  } else if (action === 'replay') {
    if (hasLaterMessages && !await appConfirm('Try again from this message? The messages after it are replaced.', { confirmLabel: 'Try again' })) return;
    change = { action };
  } else return;
  try {
    const { rewriteManagedChatHistory } = await import('../chat/managed-chat-client');
    await rewriteManagedChatHistory(chat.id, index, digest, change);
  } catch (error) { setStatus('err', error instanceof Error ? error.message : String(error)); }
}

function buildMenuButton(
  label: string,
  action: () => void,
  options?: { disabled?: boolean; title?: string },
): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'message-actions__item';
  btn.textContent = label;
  if (options?.title) btn.title = options.title;
  if (options?.disabled) {
    btn.disabled = true;
    btn.classList.add('message-actions__item--disabled');
    return btn;
  }
  btn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    closeMessageActionsMenu();
    action();
  });
  return btn;
}

function openMenuAt(trigger: HTMLButtonElement, items: HTMLButtonElement[]): void {
  closeMessageActionsMenu();
  const menu = document.createElement('div');
  menu.className = 'message-actions__menu';
  menu.setAttribute('role', 'menu');
  for (const item of items) {
    menu.appendChild(item);
  }
  trigger.after(menu);
  openMenu = menu;
  trigger.setAttribute('aria-expanded', 'true');

  const onDocClick = (ev: MouseEvent): void => {
    const t = ev.target as Node;
    if (menu.contains(t) || trigger.contains(t)) return;
    closeMessageActionsMenu();
  };
  const onKey = (ev: KeyboardEvent): void => {
    if (ev.key === 'Escape') {
      closeMessageActionsMenu();
      trigger.focus();
    }
  };
  document.addEventListener('click', onDocClick, true);
  document.addEventListener('keydown', onKey);
  closeMenuListeners = () => {
    trigger.setAttribute('aria-expanded', 'false');
    document.removeEventListener('click', onDocClick, true);
    document.removeEventListener('keydown', onKey);
  };
}

/** Wire ⋮ menu on a rendered message row. */
export function attachMessageActions(
  wrap: HTMLElement,
  target: MessageActionTarget,
): void {
  if (wrap.dataset.streaming === 'true') return;

  const trigger = document.createElement('button');
  trigger.type = 'button';
  trigger.className = 'message-actions__trigger';
  trigger.setAttribute('aria-label', 'Message actions');
  trigger.setAttribute('aria-haspopup', 'menu');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.textContent = '⋮';

  trigger.addEventListener('click', (ev) => {
    ev.stopPropagation();
    if (trigger.getAttribute('aria-expanded') === 'true') { closeMessageActionsMenu(); return; }
    if (guardStreaming()) return;

    const items: HTMLButtonElement[] = [];
    items.push(
      buildMenuButton('Copy', () => copyMessageRow(wrap)),
    );

    const actionChat = findChatById(target.chatId) ?? getActiveChat();
    const canRewriteManaged = supportsManagedHistoryMutation(actionChat);
    const savedUser = actionChat.history[target.historyIndex];
    if (canRewriteManaged) {
      if (target.turnKind === 'user' && canReplayManagedMessage(actionChat, target.historyIndex)) {
        items.push(buildMenuButton('Edit', () => { void runManagedHistoryAction(actionChat, target.historyIndex, 'edit'); }));
        items.push(buildMenuButton('Try again from here', () => { void runManagedHistoryAction(actionChat, target.historyIndex, 'replay'); }));
      } else if (target.turnKind !== 'user' && managedReplayIndex(actionChat, target.historyIndex - 1) >= 0) {
        items.push(buildMenuButton('Try again', () => remakeAssistantRow(target.chatId, target.historyIndex)));
      }
    }
    if (actionChat.chatCommandVersion === 1 && !actionChat.agentConversation && target.turnKind === 'user' &&
        savedUser?.role === 'user' && savedUser.messageId && savedUser.commandId) {
      items.push(buildMenuButton('Try again in a new chat', () => {
        void forkFromUserIndex(target.chatId, target.historyIndex);
      }, { title: 'Start a new saved branch; keep this conversation and its completed tool results unchanged' }));
    }
    if (canRewriteManaged) items.push(buildMenuButton('Delete message', () => { void runManagedHistoryAction(actionChat, target.historyIndex, 'delete'); }));
    openMenuAt(trigger, items);
  });

  wrap.classList.add('msg--has-actions');
  wrap.appendChild(trigger);
}
