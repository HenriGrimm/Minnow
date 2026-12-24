/** "Continue on…": carry a chat and its unfinished work to another computer, or bring one here. */

import {
  bringChat, cloneProjectOn, findComputer, previewMove, refreshComputers, sendChat, useMovedChatHere,
  type Computer, type MovePreview, type MoveResult,
} from '../../api/computers.ts';
import { refreshSessionsFromServer } from '../../state/sessions.ts';
import type { Chat } from '../../types.ts';
import { appAlert, appChoice, appConfirm } from '../app-dialog.ts';
import type { MenuActionItem } from '../context-menu.ts';
import { showToast } from '../toast.ts';
import { openComputer } from './open-computer.ts';

type Direction = 'send' | 'bring';
const MAX_NAMES = 6;
const moving = new Set<string>();

const report = (error: unknown): void => { showToast(error instanceof Error ? error.message : 'Something went wrong. Try again.', 'error'); };
const plural = (count: number, one: string, many = `${one}s`): string => `${count} ${count === 1 ? one : many}`;

function names(list: string[], total: number): string {
  const shown = list.slice(0, MAX_NAMES).join(', ');
  return total > MAX_NAMES ? `${shown} and ${total - MAX_NAMES} more` : shown;
}

/** What goes, what stays and what differs there, in the order a person would ask. `from` is empty for this computer. */
export function describeMovePreview(preview: MovePreview, place: string, from = ''): string {
  const where = from ? 'here' : 'there';
  const lines = [
    `The conversation and its code go to ${place}${preview.changedFiles ? `, with ${plural(preview.changedFiles, 'unfinished file')}` : ''}. They get their own worktree, so open work ${where} is not touched.`,
    `The chat ${from ? `on ${from}` : 'here'} becomes read-only. Its files stay where they are.`,
  ];
  if (preview.leftBehindCount) lines.push(`Not copied, because Git ignores them: ${names(preview.leftBehind, preview.leftBehindCount)}.`);
  lines.push('Open terminals and sub-agent details also stay.');
  if (!preview.model.available) lines.push(`${preview.model.id || 'Its model'} is not set up on ${place}. ${preview.model.replacement ? `The chat will use ${preview.model.replacement} ${where}.` : `Choose a model ${where} before you continue.`}`);
  return lines.join('\n\n');
}

async function ensureProject(computer: Computer, direction: Direction, preview: MovePreview, workspace: string): Promise<boolean> {
  if (preview.project) return true;
  if (direction === 'bring') {
    await appAlert(`This computer has not opened this project yet. Clone it here first, then bring the chat over.`, 'The project is not here');
    return false;
  }
  if (!await appConfirm(`${computer.name} has not opened this project. Minnow can clone it there with that computer’s Git access.`, {
    title: `Clone this project on ${computer.name}?`, confirmLabel: 'Clone it',
  })) return false;
  showToast(`Cloning on ${computer.name}…`);
  await cloneProjectOn(computer.id, workspace);
  return true;
}

async function stopReply(chatId: string, direction: Direction, preview: MovePreview): Promise<boolean> {
  if (!preview.busy) return true;
  if (direction === 'bring') { await appAlert(preview.busy, 'This chat is still working'); return false; }
  const choice = await appChoice({
    title: 'This chat is still working', message: preview.busy,
    buttons: [{ id: 'cancel', label: 'Keep it running' }, { id: 'stop', label: 'Stop the reply and continue', primary: true }],
    cancelId: 'cancel', defaultFocusId: 'cancel',
  });
  if (choice.id !== 'stop') return false;
  const { stopGeneration } = await import('../../chat/stop-generation.ts');
  stopGeneration(chatId);
  return true;
}

/** Stopping takes a moment to settle on the server. */
async function previewWhenIdle(computer: Computer, direction: Direction, chatId: string): Promise<MovePreview> {
  for (let attempt = 0; ; attempt += 1) {
    const preview = await previewMove(computer.id, direction, chatId);
    if (!preview.busy || attempt >= 15) return preview;
    await new Promise(resolve => setTimeout(resolve, 700));
  }
}

async function finish(computer: Computer, direction: Direction, result: MoveResult): Promise<void> {
  void refreshComputers();
  await refreshSessionsFromServer().catch(() => {});
  if (!result.marked) {
    await appAlert(`The chat was copied, but the original could not be marked as moved, so both can be used. Continue in only one of them.`, 'Check the original chat');
  }
  if (direction === 'send') { await openComputer(computer.id, { workspace: result.workspacePath, chatId: result.chatId }); return; }
  const { launchCodeWithChat } = await import('../../os/chat-launch.ts');
  await launchCodeWithChat(result.chatId);
}

export async function moveChat(computer: Computer, direction: Direction, chat: { id: string; workspacePath: string }): Promise<void> {
  if (moving.has(chat.id)) { showToast('This chat is already being moved.'); return; }
  moving.add(chat.id);
  const place = direction === 'send' ? computer.name : 'this computer';
  try {
    let preview = await previewMove(computer.id, direction, chat.id);
    const wasBusy = Boolean(preview.busy);
    if (!await stopReply(chat.id, direction, preview)) return;
    if (wasBusy) preview = await previewWhenIdle(computer, direction, chat.id);
    if (!await appConfirm(describeMovePreview(preview, place, direction === 'bring' ? computer.name : ''), {
      title: `Continue “${preview.title}” on ${place}?`, confirmLabel: direction === 'bring' ? 'Continue here' : 'Continue there',
    })) return;
    if (!await ensureProject(computer, direction, preview, chat.workspacePath)) return;
    showToast(`Copying to ${place}…`);
    await finish(computer, direction, await (direction === 'send' ? sendChat : bringChat)(computer.id, chat.id));
  } catch (error) { report(error); } finally { moving.delete(chat.id); }
}

/** Entries for a chat of this computer; none when there is nowhere to go. */
export function continueOnItems(chat: Chat, computers: readonly Computer[]): MenuActionItem[] {
  if (chat.movedTo) {
    const there = findComputer(chat.movedTo.computerId);
    return there ? [{ id: 'open-moved', label: `Open on ${there.name}`, onSelect: () => openMovedChat(chat) }] : [];
  }
  if (chat.agentConversation || chat.lead || chat.chatCommandVersion !== 1 || !(chat.messageCount ?? chat.history.length)) return [];
  return computers.filter(computer => computer.state === 'online').map(computer => ({
    id: `continue-${computer.id}`, label: `Continue on ${computer.name}…`,
    onSelect: () => moveChat(computer, 'send', { id: chat.id, workspacePath: chat.workspacePath ?? '' }),
  }));
}

export async function openMovedChat(chat: Chat): Promise<void> {
  const { movedTo } = chat;
  if (movedTo) await openComputer(movedTo.computerId, { chatId: movedTo.chatId });
}

export async function useChatHereAgain(chat: Chat): Promise<void> {
  if (!chat.movedTo || !await appConfirm(`What was said and changed on ${chat.movedTo.name} since then is not in this copy. Both chats can then be used separately.`, {
    title: 'Use this older copy again?', confirmLabel: 'Use it here',
  })) return;
  try { await useMovedChatHere(chat.id); await refreshSessionsFromServer(); } catch (error) { report(error); }
}
