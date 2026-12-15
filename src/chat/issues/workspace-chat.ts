import { captureLaunchModel, issueLaunchModel, clearIssueLaunchModel, issueLaunchReasoning } from '../../models/launch-selection';
import { favoriteReasoningLevel } from '../../models/reasoning-favorite';
import { ensureBackgroundChat } from '../../state/background-chat';
import { applyChatRunTargetChoice, enableChatWorktreeOnSend, isChatWorktreeSetupPending, type ChatRunTargetChoice } from '../../state/chat-worktree';
import { appendIssueActivity, appendIssueLinks, defaultIssuePlanPath, findIssueById, requireIssueStatusForRole, updateIssue } from '../../state/issues-store';
import { formatCodeRefLabel } from '../../attachments/code-ref-format';
import type { Attachment } from '../../attachments/types';
import { ensureSessionsReady, scheduleSaveSessions, touchChat } from '../../state/sessions';
import { isChatStreaming } from '../streaming-state';
import { canRunIssueWorkflow, buildIssueForegroundModeSeed, type IssueForegroundChatMode } from './workflow-seeds';
import { getChatRunActivity, setChatRunActivity } from '../../state/chat-run-activity';
import { issueFilePath, issueRunWorkspacePath } from '../../issues/workspace-scope';
import { randomUUID } from '../../lib/random-id';
import { workflowSkillForMode } from '../modes/types';

/** Issue-owned chats run on the shared engine without changing the foreground app. */
export async function runIssueWorkspaceChat(
  issueId: string,
  modeId: IssueForegroundChatMode,
  runTarget?: ChatRunTargetChoice,
  selectedModel?: { modelId: string; providerId?: string },
  instruction?: string,
): Promise<{ ok: boolean; chatId?: string; error?: string; planPath?: string }> {
  try {
    const issue = findIssueById(issueId);
    if (!issue || !canRunIssueWorkflow(issue)) return { ok: false, error: 'Issue is unavailable or closed' };
    const binding = selectedModel ?? await captureLaunchModel(issueLaunchModel(`${issue.workspacePath}\0${issueId}`));
    // An explicit launch choice wins; otherwise the model's favorite, then its default.
    const reasoningEffort = issueLaunchReasoning(`${issue.workspacePath}\0${issueId}`)
      ?? favoriteReasoningLevel(binding.providerId, binding.modelId);
    await ensureSessionsReady();
    const key = runTarget?.kind === 'automatic'
      ? `issue-chat-setup:${issue.workspacePath}:${issue.id}:${modeId}`
      : `issue-chat:${issue.id}:${randomUUID()}`;
    const chat = ensureBackgroundChat({ key, name: `${issue.id}: ${issue.title}`, workspacePath: issueRunWorkspacePath(issue), modeId, ...binding });
    if (!chat) return { ok: false, error: 'Chats are not ready yet' };
    if (isChatWorktreeSetupPending(chat.id)) return { ok: false, error: 'Worktree setup is already running', chatId: chat.id };
    if (isChatStreaming(chat.id) || getChatRunActivity(chat.id, chat) === 'running') return { ok: false, error: 'This issue chat is already running', chatId: chat.id };
    if (reasoningEffort) chat.reasoningEffort = reasoningEffort;
    if (runTarget?.kind === 'automatic' && !chat.worktreeSetupRequired) {
      // Like the composer, defer checkout creation and dependency installs to
      // the first turn so launching returns at once and setup shows in the chat.
      enableChatWorktreeOnSend(chat);
      touchChat(chat);
      scheduleSaveSessions();
    } else if (runTarget) {
      const setup = applyChatRunTargetChoice(chat, runTarget);
      touchChat(chat);
      scheduleSaveSessions();
      const result = await setup;
      if (!result.ok) return { ok: false, error: result.error || 'Could not set run target', chatId: chat.id };
    }
    appendIssueLinks(issue.id, { chatId: chat.id });
    chat.backgroundKey = `issue-chat:${issue.id}:${randomUUID()}`;
    if (modeId === 'build' || modeId === 'debug') updateIssue(issue.id, { status: requireIssueStatusForRole('in_progress') });
    if (modeId === 'plan') updateIssue(issue.id, { planPath: issue.planPath || defaultIssuePlanPath(issue.id), status: requireIssueStatusForRole('planned') });
    touchChat(chat);
    scheduleSaveSessions();
    appendIssueActivity(issue.id, { kind: 'chat-started', actorKind: 'user', data: { chatId: chat.id, modeId, worktreePath: chat.worktreeRoot || issueRunWorkspacePath(issue) } });
    const seed = [buildIssueForegroundModeSeed(issue, modeId), ...(instruction?.trim() ? [
      '', 'Instructions for this thread:', instruction.trim(),
    ] : []), ...(modeId === 'build' || modeId === 'debug' ? [
      '',
      'Work in this chat\'s assigned checkout. Run relevant verification and summarize the changes, results, and remaining concerns.',
      'Keep the issue In progress while working. Minnow hands successful turns back for Review; do not mark the issue Done. Leave merging and worktree cleanup to the Issues delivery controls.',
    ] : [])].join('\n');
    const snapshot = { id: issue.id, title: issue.title, type: issue.type, description: issue.description, status: issue.status, priority: issue.priority, labels: [...issue.labels], workspacePath: issue.workspacePath };
    const attachments: Attachment[] = (issue.codeRefs ?? []).map((ref, index) => ({
      id: `issue-ref-${chat.id}-${index}`, name: formatCodeRefLabel(issueFilePath(issue, ref.path), ref.startLine ?? 1, ref.endLine ?? ref.startLine ?? 1), kind: 'codeRef', mimeType: 'text/plain', size: ref.snippet?.length || 0,
      text: ref.snippet || `(code reference: ${issueFilePath(issue, ref.path)})`, workspacePath: issueFilePath(issue, ref.path), lineStart: ref.startLine ?? 1, lineEnd: ref.endLine ?? ref.startLine ?? 1,
    }));
    const { sendProgrammaticChatText } = await import('../messaging');
    void sendProgrammaticChatText(chat, seed, { issue: snapshot, validAttachments: attachments, parseSlash: false, requiredSkillId: workflowSkillForMode(modeId), ownsGlobalStreaming: false, requireCompletedTurn: true }).catch(async (error: unknown) => {
      const { isConversationStoppedError } = await import('../managed-chat-client');
      const { showToast } = await import('../../ui/toast');
      // Stop is the user's choice, not a failure: the issue reads "Stopped" and no error toast shows.
      if (isConversationStoppedError(error)) {
        const current = getChatRunActivity(chat.id, chat);
        if (!current || current === 'failed') setChatRunActivity(chat.id, 'stopped');
        appendIssueActivity(issue.id, { kind: 'chat-stopped', actorKind: 'user', data: { chatId: chat.id } });
        return;
      }
      if (!getChatRunActivity(chat.id, chat)) setChatRunActivity(chat.id, 'failed');
      appendIssueActivity(issue.id, { kind: 'chat-failed', actorKind: 'system', data: { chatId: chat.id, error: error instanceof Error ? error.message : String(error) } });
      showToast(error instanceof Error ? error.message : String(error), 'error');
    });
    clearIssueLaunchModel(`${issue.workspacePath}\0${issueId}`);
    return { ok: true, chatId: chat.id, planPath: modeId === 'plan' ? findIssueById(issue.id)?.planPath : undefined };
  } catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
}
