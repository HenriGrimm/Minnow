/**
 * Code app launch helper — switch workspace chat from OS deep-links.
 */

import { isMinnowSandboxWorkspacePath } from '../lib/workspace-sandbox';
import { isGraphiteSideChat } from '../lib/graphite-side-chat.mjs';
import { sessionState } from '../state/sessions';
import { isCurrentWindowWorkspace } from '../state/workspace';
import { getCurrentRoute, launchApp } from './router';
import { getForegroundAppId } from './instances';

// The route host and notification caller can activate the same launch together.
// Share only that launch, never cache access across later clicks.
const pendingChatLaunches = new Map<string, Promise<void>>();

async function verifyLinkedChat(chatId: string): Promise<boolean> {
  const { isServerStorageMode } = await import('../config/storage-mode');
  if (!isServerStorageMode()) return true;
  const capability = await import('../config/agent-conversations-enabled');
  if (capability.getConversationStorageCapabilitySync() === null) {
    await capability.loadAgentConversationsCapability();
  }
  if (capability.getConversationStorageCapabilitySync() === 'json') return true;
  try {
    const response = await fetch(`/api/chats/${encodeURIComponent(chatId)}?view=navigation`, { cache: 'no-store', signal: AbortSignal.timeout(5000) });
    if (response.ok) return true;
    const { showToast } = await import('../ui/toast');
    showToast(response.status === 404 ? 'This conversation is unavailable. It may have been deleted.' : 'This conversation is unavailable in the current workspace.', 'error');
  } catch {
    const { showToast } = await import('../ui/toast');
    showToast('Could not load this conversation. Reconnect and open its link again.', 'error');
  }
  return false;
}

/** A stale/deleted link never chooses an unrelated chat or constructs history. */
async function findLinkedChat(chatId: string): Promise<boolean> {
  const { ensureSessionsReady, refreshSessionsFromServer } = await import('../state/sessions');
  await ensureSessionsReady();
  try { if (!sessionState?.chats.some(chat => chat.id === chatId)) await refreshSessionsFromServer(); }
  catch {
    const { showToast } = await import('../ui/toast');
    showToast('Could not load this conversation. Reconnect and open its link again.', 'error');
    return false;
  }
  const chat = sessionState?.chats.find(row => row.id === chatId);
  if (chat && !isGraphiteSideChat(chat)) return true;
  const { showToast } = await import('../ui/toast');
  showToast(chat ? 'Open Side chat from the main conversation.' : 'This conversation is unavailable. It may have been deleted or belong to another workspace.', 'error');
  return false;
}

/** True when the chat belongs to a user project folder (not a Minnow sandbox). */
function isProjectWorkspacePath(path: string): boolean {
  const trimmed = path.trim();
  if (!trimmed) return false;
  return !isMinnowSandboxWorkspacePath(trimmed);
}

/** Switch the Code workspace when a deep-linked chat lives in another project folder. */
async function ensureWorkspaceForCodeChat(chatId: string): Promise<boolean> {
  if (!await findLinkedChat(chatId)) return false;
  const chat = sessionState?.chats.find((row) => row.id === chatId);
  const chatWorkspace = chat?.workspacePath?.trim();
  if (!chat || !chatWorkspace || !isProjectWorkspacePath(chatWorkspace)) {
    return verifyLinkedChat(chatId);
  }

  const { routeCodeWindowCommand } = await import('./code-window-command');
  try {
    if (await routeCodeWindowCommand({ kind: 'chat', workspacePath: chatWorkspace, chatId })) return false;
  } catch (error) {
    const { showToast } = await import('../ui/toast');
    showToast(error instanceof Error ? error.message : 'Could not open this conversation.', 'error');
    return false;
  }

  if (isCurrentWindowWorkspace(chatWorkspace)) {
    return verifyLinkedChat(chatId);
  }

  const { executeWorkspaceSwitch } = await import('../ui/workspace-switch-guard');
  const info = await executeWorkspaceSwitch(chatWorkspace);
  return info !== null && await verifyLinkedChat(chatId);
}

/** Foreground Code and activate the given chat session. */
export async function launchCodeWithChat(chatId: string): Promise<void> {
  const trimmed = chatId.trim();
  if (!trimmed) {
    launchApp('code');
    return;
  }

  // A chat the Lead started on another computer opens there.
  if (!sessionState?.chats.some(row => row.id === trimmed) && (await import('../ui/computers/shared-lead')).openIfElsewhere(trimmed)) return;

  // An automation run's chat lives in the Automations hub.
  const automation = sessionState?.chats.find((row) => row.id === trimmed)?.automation;
  if (automation) {
    const { openAutomationRun } = await import('../ui/scheduler-page');
    await openAutomationRun(automation.jobId, automation.runId);
    return;
  }

  const originHash = window.location.hash;
  const originApp = getForegroundAppId();
  const allowed = await ensureWorkspaceForCodeChat(trimmed);
  if (!allowed || window.location.hash !== originHash || getForegroundAppId() !== originApp) return;

  await launchVerifiedChat(trimmed);
}

async function launchVerifiedChat(trimmed: string, isCurrent: () => boolean = () => true, waitForPage?: () => Promise<void>): Promise<void> {
  const existing = pendingChatLaunches.get(trimmed);
  if (existing) return existing;
  // Publish before launchApp synchronously notifies the route host.
  const opening = Promise.resolve().then(async () => {
    launchApp('code', { chatId: trimmed, codeSection: 'chat' });
    await activateLinkedChat(trimmed, () => isCurrent() && getForegroundAppId() === 'code' && getCurrentRoute().chatId === trimmed);
  });
  pendingChatLaunches.set(trimmed, opening);
  try {
    await opening;
    // Keep the checked selection available to the route host until it has
    // revealed the page, even if the chat itself finished synchronously.
    if (waitForPage) await waitForPage();
  } finally {
    if (pendingChatLaunches.get(trimmed) === opening) pendingChatLaunches.delete(trimmed);
  }
}

/** An exact chat selection in another view of this window. Keep the prior
 * draft and transcript paired until the requested history is available. */
export async function prepareWorkspaceChat(id: string, isCurrent: () => boolean): Promise<boolean> {
  if (!isCurrent() || !await findLinkedChat(id) || !isCurrent()) return false;
  if (!await verifyLinkedChat(id) || !isCurrent()) return false;
  const { ensureChatHistoryLoaded } = await import('../state/sessions');
  await ensureChatHistoryLoaded(id);
  if (!isCurrent()) return false;

  const route = getCurrentRoute();
  if (getForegroundAppId() === 'code' && route.codeSection === 'chat') {
    // The usual integrated switch needs no app launch or session restore.
    await activateLinkedChat(id, isCurrent);
  } else {
    const { waitForAppPage } = await import('./app-host');
    if (!isCurrent()) return false;
    await launchVerifiedChat(id, isCurrent, waitForAppPage);
  }
  return isCurrent() && getForegroundAppId() === 'code' && sessionState?.activeId === id;
}

/** Foreground Code chat and activate the given assistant thread (legacy desktop/chat deep-links). */
export async function launchChatWithThread(chatId: string): Promise<void> {
  const trimmed = chatId.trim();
  if (!trimmed) {
    launchApp('code', { codeSection: 'chat' });
    return;
  }

  await launchCodeWithChat(trimmed);
}

/** Activate a link already routed to this window; never forward received commands again. */
export async function switchToCodeChat(chatId: string, options: { isCurrent?: () => boolean } = {}): Promise<void> {
  const trimmed = chatId.trim();
  if (!trimmed) return;
  const opening = pendingChatLaunches.get(trimmed);
  if (opening) return opening;
  const isCurrent = options.isCurrent ?? (() => true);
  if (!isCurrent() || !await findLinkedChat(trimmed) || !isCurrent()) return;
  if (!await verifyLinkedChat(trimmed) || !isCurrent()) return;

  await activateLinkedChat(trimmed, isCurrent);
}

/** Selection after access was checked by this navigation's entry point. */
async function activateLinkedChat(trimmed: string, isCurrent: () => boolean): Promise<void> {
  const { switchChat } = await import('../ui/sidebar');
  const trySwitch = async (attempt = 0): Promise<void> => {
    if (!isCurrent()) return;
    const chatList = document.getElementById('chatList');
    if (chatList || attempt >= 20) {
      await switchChat(trimmed, isCurrent);
      return;
    }
    await new Promise<void>(resolve => window.setTimeout(resolve, 50));
    await trySwitch(attempt + 1);
  };
  await trySwitch();
}

/** Tray / native entry: foreground Code chat (sessions already restore the last thread). */
export async function launchCodeChat(): Promise<void> {
  launchApp('code', { codeSection: 'chat' });
  const { ensureSessionsReady } = await import('../state/sessions');
  await ensureSessionsReady();
}

/** Activate an assistant thread after Code chat is active (notification deep-link). */
export async function switchToDesktopChatThread(chatId: string): Promise<void> {
  await launchCodeWithChat(chatId);
}

/** @deprecated Legacy Chat app thread switch — routes to Code chat. */
export async function switchToChatAppThread(chatId: string): Promise<void> {
  await switchToDesktopChatThread(chatId);
}
