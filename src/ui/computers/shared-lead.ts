/** A project's one Lead across the person's computers: where it is, and the chats it started elsewhere. */

import { findComputer, getSharedLeads, makeMainLeadOn, refreshComputers, shareLead, type LeadElsewhere, type SharedLeadChat } from '../../api/computers.ts';
import { workspacePathsEqual } from '../../lib/normalize-workspace-path.ts';
import { showToast } from '../toast.ts';
import { openComputer } from './open-computer.ts';

export function leadElsewhereFor(workspacePath: string): LeadElsewhere | undefined {
  return workspacePath ? getSharedLeads().leads.find(lead => workspacePathsEqual(lead.path, workspacePath)) : undefined;
}

export function sharedChatsOf(leadChatId: string): SharedLeadChat[] {
  return getSharedLeads().leadChats.filter(chat => chat.leadChatId === leadChatId);
}

/** Open a chat on another computer, or say where to look when this one has no way in. */
export function openChatElsewhere(computer: { id: string; name: string }, chatId: string): void {
  if (findComputer(computer.id)) void openComputer(computer.id, { chatId });
  else showToast(`This chat is on ${computer.name}. Open Minnow there to see it.`);
}

/** Links name a chat, not its computer. True when the chat turned out to be elsewhere. */
export function openIfElsewhere(chatId: string): boolean {
  const chat = getSharedLeads().leadChats.find(row => row.chatId === chatId);
  if (chat) openChatElsewhere(chat.computer, chatId);
  return Boolean(chat);
}

export function isLeadShared(computerId: string): boolean {
  return getSharedLeads().shares.some(share => share.computerId === computerId && share.on);
}

export async function setLeadShared(computer: { id: string; name: string }, on: boolean): Promise<void> {
  try {
    await shareLead(computer.id, on);
    showToast(on ? `One Lead now covers this computer and ${computer.name}` : `${computer.name} has its own Leads again`);
  } catch (error) {
    showToast(error instanceof Error ? error.message : 'Could not change this. Try again.', 'error');
  } finally { await refreshComputers(); }
}

export async function makeMainLeadThere(computer: { id: string; name: string }, chat: { id: string; title: string; workspacePath: string }): Promise<void> {
  try {
    await makeMainLeadOn(computer.id, chat.id, chat.workspacePath);
    showToast(`“${chat.title}” on ${computer.name} is now the main Lead`);
    await refreshComputers();
  } catch (error) { showToast(error instanceof Error ? error.message : 'Could not change the Lead.', 'error'); }
}
