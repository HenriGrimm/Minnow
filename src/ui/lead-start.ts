/**
 * Start the workspace Lead: an ordinary chat, saved, then marked as the Lead on
 * the server (one per project). If another window already made one, open that.
 */
import { findChatById, persistSessionsBeforeDeliveryAck, sessionState, touchChat } from '../state/sessions';
import { getWorkspacePath } from '../state/workspace';
import { setStatus } from './status';
import { archiveRequestScope } from './workspace-deck';
import { openChatOnPhone } from '../mobile/chat-route';

const CHAT_WRITE_HEADERS = { 'Content-Type': 'application/json', 'X-Minnow-Chat-Protocol': '1' };

export interface LeadStatus {
  chatId: string;
  lead: { version: 1; projectId: string } | null;
  chats: Array<{ chatId: string; title: string; state: string; requests: Array<{ requestId: string; kind: string }> }>;
  budget: { wakes: number; maxWakes: number; paused: boolean; working: number; maxWorking: number };
  pendingUpdates: number;
}

export async function readLeadStatus(chatId: string, signal?: AbortSignal): Promise<LeadStatus> {
  const response = await fetch(`/api/chats/${encodeURIComponent(chatId)}/lead`, { cache: 'no-store', signal });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body?.error?.message || 'Could not read the Lead');
  return body as LeadStatus;
}

export async function setLeadSlots(chatId: string, maxWorking: number): Promise<LeadStatus> {
  const response = await fetch(`/api/chats/${encodeURIComponent(chatId)}/lead`, {
    method: 'POST', headers: CHAT_WRITE_HEADERS, body: JSON.stringify({ maxWorking }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body?.budget) throw new Error(body?.error?.message || 'Could not save chat slots');
  return body;
}

async function designateLead(chatId: string): Promise<LeadStatus & { created: boolean }> {
  const response = await fetch(`/api/chats/${encodeURIComponent(chatId)}/lead`, {
    method: 'POST', headers: CHAT_WRITE_HEADERS, body: JSON.stringify({ clientRequestId: `lead-${chatId}` }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body?.error?.message || 'Could not start the Lead');
  return body;
}

/**
 * Hand back the workspace Lead role (before archiving the Lead chat). The chat
 * and the chats it started stay as ordinary chats; Start makes a fresh Lead.
 */
export async function releaseWorkspaceLead(chatId: string): Promise<void> {
  const response = await fetch(`/api/chats/${encodeURIComponent(chatId)}/lead`, {
    ...archiveRequestScope(findChatById(chatId)), method: 'DELETE', headers: CHAT_WRITE_HEADERS,
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body?.error?.message || 'Could not release the Lead');
  const chat = findChatById(chatId);
  if (chat) delete chat.lead;
}

let starting: Promise<void> | null = null;

export function startWorkspaceLead(): Promise<void> {
  starting ??= (async () => {
    const sidebar = await import('./sidebar');
    const { findWorkspaceLead } = await import('./sidebar-lead');
    // On the phone the Lead opens as a phone thread, not in desktop Code.
    const openLead = async (chatId: string) => { if (!openChatOnPhone(chatId)) await sidebar.openSidebarChat(chatId); };
    const workspacePath = getWorkspacePath();
    const existing = sessionState ? findWorkspaceLead(sessionState.chats, workspacePath) : undefined;
    if (existing) { await openLead(existing.id); return; }
    const created = await sidebar.createChatWithMode({ modeId: 'build', forceNewChat: true });
    if (!created.ok || !created.chatId) throw new Error(created.error || 'Could not create the Lead chat');
    const chat = findChatById(created.chatId);
    if (!chat) throw new Error('The new Lead chat closed before it was saved');
    chat.name = 'Lead';
    delete chat.reasoningEffort;
    delete chat.thinkingMode;
    touchChat(chat);
    if (!await persistSessionsBeforeDeliveryAck(chat.id)) throw new Error('The Lead chat could not be saved. Try again.');
    const status = await designateLead(chat.id);
    const lead = findChatById(status.chatId);
    if (lead && status.lead) lead.lead = status.lead;
    if (status.chatId !== chat.id) {
      // Another window started this workspace's Lead first: use that one and
      // drop the empty chat made for this attempt.
      setStatus('ok', 'This workspace already has a Lead. Opening it.');
      await openLead(status.chatId);
      const { removeChatByIdAsync } = await import('../state/sessions');
      await removeChatByIdAsync(chat.id, chat.modelId ?? '').catch(() => undefined);
    } else await openLead(status.chatId);
    sidebar.renderSidebar();
  })().catch(error => {
    setStatus('err', error instanceof Error ? error.message : String(error));
  }).finally(() => { starting = null; });
  return starting;
}
