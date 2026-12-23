import { captureLaunchModel, issueLaunchModel, clearIssueLaunchModel, issueLaunchReasoning } from '../../models/launch-selection';
import { favoriteReasoningLevel } from '../../models/reasoning-favorite';
import { ensureBackgroundChat } from '../../state/background-chat';
import { applyChatRunTargetChoice, enableChatWorktreeOnSend, isChatWorktreeSetupPending, type ChatRunTargetChoice } from '../../state/chat-worktree';
import { appendIssueActivity, appendIssueLinks, defaultIssuePlanPath, findIssueById, requireIssueStatusForRole, updateIssue } from '../../state/issues-store';
import { formatCodeRefLabel } from '../../attachments/code-ref-format';
import type { Attachment } from '../../attachments/types';
import { ensureSessionsReady, scheduleSaveSessions, touchChat } from '../../state/sessions';
import { isChatStreaming } from '../streaming-state';
import { buildIssueContextBlock, canRunIssueWorkflow, buildIssueForegroundModeSeed, type IssueForegroundChatMode } from './workflow-seeds';
import { workspacePathsEqual } from '../../lib/normalize-workspace-path';
import { getChatRunActivity, setChatRunActivity } from '../../state/chat-run-activity';
import { issueFilePath, issueRunWorkspacePath } from '../../issues/workspace-scope';
import { randomUUID } from '../../lib/random-id';
import { workflowSkillForMode } from '../modes/types';

/** Issue-owned chats run on the shared engine without changing the foreground app. */
export async function runIssueWorkspaceChat(
  target: string | readonly string[],
  modeId: IssueForegroundChatMode,
  runTarget?: ChatRunTargetChoice,
  selectedModel?: { modelId: string; providerId?: string },
  instruction?: string,
): Promise<{ ok: boolean; chatId?: string; error?: string; planPath?: string }> {
  try {
    const ids = typeof target === 'string' ? [target] : [...new Set(target)];
    if (!ids.length) return { ok: false, error: 'Select at least one issue' };
    const batch = ids.length > 1;
    if (batch && modeId !== 'build') return { ok: false, error: 'Select one issue for this action' };
    const issues = ids.map(id => {
      const card = findIssueById(id);
      if (!card || !canRunIssueWorkflow(card)) throw new Error(`${id} is unavailable or closed. Check your selection.`);
      return card;
    });
    const issue = issues[0];
    const workspacePath = issueRunWorkspacePath(issue);
    if (batch && issues.some(card => !workspacePathsEqual(issueRunWorkspacePath(card), workspacePath))) {
      return { ok: false, error: 'Select issues from one workspace to work on them together.' };
    }
    // A batch uses the shared model, not a pending override belonging to one card.
    const modelKey = batch ? undefined : `${issue.workspacePath}\0${issue.id}`;
    const binding = selectedModel ?? await captureLaunchModel(modelKey && issueLaunchModel(modelKey));
    // An explicit launch choice wins; otherwise the model's favorite, then its default.
    const reasoningEffort = (modelKey ? issueLaunchReasoning(modelKey) : undefined)
      ?? favoriteReasoningLevel(binding.providerId, binding.modelId);
    await ensureSessionsReady();
    const key = runTarget?.kind === 'automatic'
      ? `issue-chat-setup:${issue.workspacePath}:${ids.join(',')}:${modeId}`
      : `issue-chat:${issue.id}:${randomUUID()}`;
    const name = batch ? `Work on ${ids.length} issues: ${ids.join(', ')}` : `${issue.id}: ${issue.title}`;
    const chat = ensureBackgroundChat({ key, name, workspacePath, modeId, ...binding });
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
    // Setup can yield to store refreshes. Do not link or send just the surviving subset.
    for (const id of ids) {
      const current = findIssueById(id);
      if (!current || !canRunIssueWorkflow(current)) return { ok: false, error: `${id} is unavailable or closed. Check your selection.` };
    }
    const workStatus = modeId === 'build' || modeId === 'debug' ? requireIssueStatusForRole('in_progress') : undefined;
    for (const id of ids) {
      appendIssueLinks(id, { chatId: chat.id });
      if (workStatus) updateIssue(id, { status: workStatus });
      appendIssueActivity(id, { kind: 'chat-started', actorKind: 'user', data: { chatId: chat.id, modeId, worktreePath: chat.worktreeRoot || workspacePath } });
    }
    chat.backgroundKey = `issue-chat:${issue.id}:${randomUUID()}`;
    if (modeId === 'plan') updateIssue(issue.id, { planPath: issue.planPath || defaultIssuePlanPath(issue.id), status: requireIssueStatusForRole('planned') });
    touchChat(chat);
    scheduleSaveSessions();
    const task = batch
      ? [`Fix all ${issues.length} issues together in this chat. Report verification for each issue.`, ...issues.map(buildIssueContextBlock)].join('\n\n')
      : buildIssueForegroundModeSeed(issue, modeId);
    const seed = [task, ...(instruction?.trim() ? [
      '', 'Instructions for this chat:', instruction.trim(),
    ] : []), ...(workStatus ? [
      '',
      'Work in this chat\'s assigned checkout. Run relevant verification and summarize the changes, results, and remaining concerns.',
      'Keep each issue In progress while working. Minnow hands successful turns back for Review; do not mark issues Done. Leave merging and worktree cleanup to the Issues delivery controls.',
    ] : [])].join('\n');
    // The single-ticket renderer would hide the rest of the combined message.
    const snapshot = batch ? undefined : { id: issue.id, title: issue.title, type: issue.type, description: issue.description, status: issue.status, priority: issue.priority, labels: [...issue.labels], workspacePath: issue.workspacePath };
    const attachments = issues.flatMap(issue => (issue.codeRefs ?? []).map((ref, index): Attachment => ({
      id: `issue-ref-${chat.id}-${issue.id}-${index}`, name: formatCodeRefLabel(issueFilePath(issue, ref.path), ref.startLine ?? 1, ref.endLine ?? ref.startLine ?? 1), kind: 'codeRef', mimeType: 'text/plain', size: ref.snippet?.length || 0,
      text: ref.snippet || `(code reference: ${issueFilePath(issue, ref.path)})`, workspacePath: issueFilePath(issue, ref.path), lineStart: ref.startLine ?? 1, lineEnd: ref.endLine ?? ref.startLine ?? 1,
    })));
    const { sendProgrammaticChatText } = await import('../messaging');
    void sendProgrammaticChatText(chat, seed, { issue: snapshot, validAttachments: attachments, parseSlash: false, requiredSkillId: workflowSkillForMode(modeId), ownsGlobalStreaming: false, requireCompletedTurn: true }).catch(async (error: unknown) => {
      const { isConversationStoppedError } = await import('../managed-chat-client');
      const { showToast } = await import('../../ui/toast');
      // Stop is the user's choice, not a failure: the issue reads "Stopped" and no error toast shows.
      if (isConversationStoppedError(error)) {
        const current = getChatRunActivity(chat.id, chat);
        if (!current || current === 'failed') setChatRunActivity(chat.id, 'stopped');
        for (const id of ids) appendIssueActivity(id, { kind: 'chat-stopped', actorKind: 'user', data: { chatId: chat.id } });
        return;
      }
      if (!getChatRunActivity(chat.id, chat)) setChatRunActivity(chat.id, 'failed');
      for (const id of ids) appendIssueActivity(id, { kind: 'chat-failed', actorKind: 'system', data: { chatId: chat.id, error: error instanceof Error ? error.message : String(error) } });
      showToast(error instanceof Error ? error.message : String(error), 'error');
    });
    if (modelKey) clearIssueLaunchModel(modelKey);
    return { ok: true, chatId: chat.id, planPath: modeId === 'plan' ? findIssueById(issue.id)?.planPath : undefined };
  } catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
}
