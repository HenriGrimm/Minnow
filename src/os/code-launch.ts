/**
 * Apply concierge / router launch options when foregrounding the Code app.
 */

import { DEFAULT_MODE_ID, workflowSkillForMode } from '../chat/modes/types';
import { sendMessageWithTools, sendProgrammaticChatText } from '../chat/messaging';
import { formatCodeRefLabel } from '../attachments/code-ref-format';
import type { Attachment } from '../attachments/types';
import { normalizeWorkspacePath } from '../lib/normalize-workspace-path';
import { isGraphiteSideChat } from '../lib/graphite-side-chat.mjs';
import { applyChatRunTargetChoice, parseChatRunTargetChoice } from '../state/chat-worktree';
import { findChatById, scheduleSaveSessions, touchChat } from '../state/sessions';
import { getWorkspacePath, isCurrentWindowWorkspace } from '../state/workspace';
import { clearForegroundSeed } from './instances';
import type { LaunchOptions } from './types';
import { executeWorkspaceSwitch } from '../ui/workspace-switch-guard';
import { createChatWithMode } from '../ui/sidebar';
import { syncComposerFromStreamingState } from '../ui/composer-send';
import { hasCurrentChatSurface } from '../ui/chat-surface-state';

/** Repoint file tree / git panel to the Code project workspace. */
async function syncCodeFileTreeChrome(resetBrowse = true): Promise<void> {
  const { clearPanelCwdUserOverride, syncPanelFromActiveChat } = await import('../ui/git-panel');
  if (resetBrowse) clearPanelCwdUserOverride();
  syncPanelFromActiveChat({ forceFileTree: resetBrowse });
}

/** Restore stale transcripts; app-to-app navigation retains an unchanged mounted view. */
async function refreshCodeChatSurface(): Promise<void> {
  const { ensureSessionsReady, ensureChatHistoryLoaded, getActiveChat } = await import(
    '../state/sessions'
  );
  await ensureSessionsReady();
  const chat = getActiveChat();
  await ensureChatHistoryLoaded(chat.id);
  const { renderChatFromHistory, renderStatsForChat } = await import('../ui/messages');
  const { renderSidebar } = await import('../ui/sidebar');
  const { syncModeSelectorFromActiveChat } = await import('../ui/mode-selector');
  const { syncComposerReasoningEffortFromActiveChat } = await import('../ui/composer-reasoning-effort');
  const { refreshChatJumpChipVisibility } = await import('../ui/chat-scroll');

  // A sidebar selection can finish while the old history or UI modules load.
  if (getActiveChat() !== chat) return;
  const area = document.getElementById('chatArea');
  const preserved = area != null && hasCurrentChatSurface(area, chat);
  if (!preserved) renderChatFromHistory(chat);
  renderStatsForChat(chat);
  syncModeSelectorFromActiveChat();
  syncComposerReasoningEffortFromActiveChat();
  syncComposerFromStreamingState();
  renderSidebar();
  refreshChatJumpChipVisibility();
  await syncCodeFileTreeChrome(!preserved);
  const { refreshContextUsageRing } = await import('../ui/context-usage-ring');
  refreshContextUsageRing();
  void import('../tools/stream-chat-dom').then((m) => m.remountStreamDomForChat(chat.id));
}

/**
 * Foreground Code with the project workspace chat — not the desktop assistant thread.
 * Desktop chat renders into `#desktopChatCol`; this restores `#chatArea` on Code open.
 */
export async function restoreCodeSessionOnForeground(): Promise<void> {
  const { getChatsWorkspacePath, isChatsWorkspacePath } = await import('../lib/chats-workspace');
  const {
    ensureSessionsReady,
    getActiveChat,
    resolveActiveChatIdForWorkspace,
    sessionState,
  } = await import('../state/sessions');

  await ensureSessionsReady();
  if (!sessionState) return;

  await getChatsWorkspacePath();

  const workspacePath = getWorkspacePath();
  const active = getActiveChat();
  const activeIsAssistant = isChatsWorkspacePath(active.workspacePath ?? '');
  const workspaceKey = normalizeWorkspacePath(workspacePath);
  const activeInCurrentWorkspace =
    !activeIsAssistant &&
    !isGraphiteSideChat(active) &&
    normalizeWorkspacePath(active.workspacePath ?? '') === workspaceKey;

  if (activeInCurrentWorkspace) {
    await refreshCodeChatSurface();
    return;
  }

  const targetId = resolveActiveChatIdForWorkspace(
    workspacePath,
    sessionState,
    active,
  );

  const { switchChat } = await import('../ui/sidebar');
  // Someone opened another chat while this was loading: restoring the old one
  // would take their next message to the wrong conversation.
  if (sessionState.activeId !== active.id) {
    await refreshCodeChatSurface();
    return;
  }

  if (targetId !== sessionState.activeId) {
    await switchChat(targetId);
    await syncCodeFileTreeChrome();
    return;
  }

  if (activeIsAssistant) {
    await switchChat(targetId);
    await syncCodeFileTreeChrome();
    return;
  }

  await refreshCodeChatSurface();
}

/**
 * Switch workspace, create a mode-scoped chat, and auto-send the seed message.
 * Returns the created chat id when a seeded send was attempted.
 */
export async function applyCodeLaunchOptions(
  options: LaunchOptions,
  onChatCreated?: (chatId: string) => void,
): Promise<{ chatId?: string; error?: string }> {
  const seed = options.seed?.trim();
  const shouldSend = options.autoRun === true && Boolean(seed);

  if (!shouldSend && !options.modeId && !options.workspacePath?.trim() && !seed) return {};

  const welcome = await import('../ui/welcome-page');
  if (welcome.isWelcomePageOpen()) {
    welcome.closeWelcome({ skipHash: true });
  }

  const targetPath = options.workspacePath?.trim();
  // Issue cards store a normalized path; the live window path is OS-native.
  // A raw !== here retargeted (destroyed + recreated) the current window.
  if (targetPath && !isCurrentWindowWorkspace(targetPath)) {
    try {
      await executeWorkspaceSwitch(targetPath);
    } catch (error) { return { error: String(error) }; }
    if (!isCurrentWindowWorkspace(targetPath)) return { error: 'Open this request in its workspace.' };
  }

  if (!shouldSend) {
    if (seed) {
      const input = document.getElementById('msgInput') as HTMLTextAreaElement | null;
      if (input && !input.value.trim()) {
        input.value = seed;
        input.dispatchEvent(new window.Event('input', { bubbles: true }));
        syncComposerFromStreamingState();
      }
    }
    return {};
  }

  const modeId = options.modeId ?? DEFAULT_MODE_ID;
  const created = await createChatWithMode({ modeId });
  if (!created.ok || !seed) return {};
  if (created.chatId) onChatCreated?.(created.chatId);

  // Keep editable seeds visible during worktree setup. Issue handoffs bypass
  // the composer so their internal prompt never flashes as an unsent draft.
  const input = document.getElementById('msgInput') as HTMLTextAreaElement | null;
  if (input && !options.issue) {
    input.value = seed;
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    syncComposerFromStreamingState();
  }

  const runTarget = parseChatRunTargetChoice(options.runTarget);
  if (runTarget && created.chatId) {
    const chat = findChatById(created.chatId);
    if (chat) {
      const setup = applyChatRunTargetChoice(chat, runTarget);
      touchChat(chat);
      scheduleSaveSessions();
      const applied = await setup;
      if (!applied.ok) {
        return { chatId: created.chatId, error: applied.error ?? 'Could not set run target' };
      }
      touchChat(chat);
      scheduleSaveSessions();
      try {
        const { syncComposerRunTargetFromActiveChat } = await import('../ui/composer-run-target');
        syncComposerRunTargetFromActiveChat();
        await syncCodeFileTreeChrome();
      } catch {
      }
    }
  }

  const { addCodeReferenceToComposer } = await import('../attachments/code-ref');
  const issueAttachments: Attachment[] = [];
  for (const ref of options.codeRefs ?? []) {
    const path = ref.path?.trim().replace(/\\/g, '/');
    if (!path) continue;
    const startLine = Math.max(1, ref.startLine ?? 1);
    const endLine = Math.max(startLine, ref.endLine ?? startLine);
    const text = ref.text?.trim() || `(code reference: ${path})`;
    if (options.issue) {
      const duplicate = issueAttachments.some((item) =>
        item.workspacePath === path && item.lineStart === startLine && item.lineEnd === endLine,
      );
      if (duplicate) continue;
      issueAttachments.push({
        id: `issue-ref-${created.chatId}-${issueAttachments.length}`,
        name: formatCodeRefLabel(path, startLine, endLine),
        kind: 'codeRef',
        mimeType: 'text/plain',
        size: text.length,
        text,
        workspacePath: path,
        lineStart: startLine,
        lineEnd: endLine,
      });
      continue;
    }
    addCodeReferenceToComposer({
      workspacePath: path,
      startLine,
      endLine,
      text,
    });
  }

  if (!input && !options.issue) return { chatId: created.chatId };

  try {
    if (options.issue && created.chatId) {
      // Issue handoffs are already submitted, not editable composer drafts.
      // Bind the send to this chat even if setup outlives the active selection.
      const chat = findChatById(created.chatId);
      if (chat) {
        await sendProgrammaticChatText(chat, seed, {
          issue: options.issue,
          validAttachments: issueAttachments,
          parseSlash: false,
          requiredSkillId: workflowSkillForMode(modeId),
        });
      }
    } else {
      await sendMessageWithTools();
    }
    clearForegroundSeed();
  } catch (error) {
    return { chatId: created.chatId, error: error instanceof Error ? error.message : String(error) };
  } finally {
    syncComposerFromStreamingState();
  }

  return { chatId: created.chatId };
}
