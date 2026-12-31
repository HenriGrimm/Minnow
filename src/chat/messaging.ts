import { notify, showToast } from '../ui/toast';
import { chatReadOnlyReason } from '../state/chat-relationships';
import { isChatWorktreeSetupPending } from '../state/chat-worktree';
import type { Attachment } from '../attachments/types';
import { withComposerChatReferences } from '../attachments/chat-ref';
import {
  getAttachmentEpoch,
  clearAttachments,
  getPendingAttachments,
  replacePendingAttachments,
} from '../attachments/store';
import { attachmentsExceedImageBudget, IMAGE_BUDGET_ERROR } from '../attachments/attachment-image';
import { resolveWorkspaceReferences } from '../attachments/workspace-ref';
import { handleFollowupCommand } from './followup/command';
import { handleGoalCommand } from './goal/command';
import { handleLoopCommand } from './loop/command';
import { parseCompactSlashInput } from './context/parse-compact-command';
import { isChatTurnInProgress, isComposerTurnInProgress } from './chat-turn-guard';
import { buildHistoryUserContent, persistableUserImages } from './build-api-messages';
import { attachMentionedIssues } from './issue-mention-context';
import {
  getActiveChat,
  getActiveGoal,
  scheduleSaveSessions,
  sessionState,
  touchChat,
} from '../state/sessions';
import {
  CAVEMAN_SKILL_ID,
  formatHistoryWithSkillTag,
  isSkillEnabled,
  normalizeCavemanUserText,
  parseSkillInvocation,
  resolveTurnSkill,
} from '../skills';
import {
  clearComposerAfterSend,
  clearComposerDraftOnChat,
  beginComposerSubmissionDraft,
  flushComposerDraftSessionSave,
  type ComposerSubmissionDraft,
} from '../ui/composer-draft';
import {
  resolveComposerSurface,
  type ComposerSurface,
} from '../ui/composer-surface';
import { syncComposerFromStreamingState } from '../ui/composer-send';
import { syncComposerPinnedSkillFromActiveChat } from '../ui/composer-pinned-skill';
import { setStatus } from '../ui/status';
import type { Chat, CodeMapMessageSnapshot, IssueMessageSnapshot } from '../types';
import { dispatchPluginSlashCommand, isPluginSlashCommand } from './slash-commands/registry';
import { getWorkspacePath } from '../state/workspace';
import { isPairedDevice } from '../api/session-token';
import type { ChatSendIntent } from '../../server/chats/contracts';
import { isCavemanIntensity } from '../skills/caveman-client';
import { prepareServerChat } from './server-chat';
import { beginFirstMessageSubmission, finishFirstMessageSubmission, getFirstMessageSubmission, isFirstMessageSubmissionPending } from './first-message-submission';
import { scrollChatToBottom, startChatTurn } from '../ui/chat-scroll';
import { renderChatFromHistory, syncPendingTranscriptMessages } from '../ui/messages';
import { randomUUID } from '../lib/random-id';
import { fluidPendingRefs, fluidStagedCount, freezeFluidForSend, markFluidSent } from '../fluid/ui/hooks';

export {
  buildApiMessages,
  buildHistoryUserContent,
  buildVlmUserApiContent,
  persistableUserImages,
} from './build-api-messages';

export type { ComposerSurface } from '../ui/composer-surface';
/** Non-tool send (legacy / internal). */

// â”€â”€ Options â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

/** Send the composer text with tool calling. */
export interface ComposerSendOptions extends Partial<ComposerSurface> {
  /** Mid-turn messages steer by default; explicit queue actions wait for turn end. */
  followupDelivery?: 'steer' | 'queue';
  /** Surface-owned context injected for this turn without adding it to chat history. */
  ephemeralContext?: string;
  /** Programmatic issue seed rendered as a dedicated ticket. */
  issue?: IssueMessageSnapshot;
}

/** Options for {@link sendProgrammaticChatText}. */
export interface SendProgrammaticChatTextOptions {
  signal?: AbortSignal;
  clearComposerOnSend?: boolean;
  onUserMessageAccepted?: () => Promise<void>;
  codeMap?: CodeMapMessageSnapshot;
  goalDriven?: boolean;
  suppressUserEcho?: boolean;
  ephemeralContext?: string;
  validAttachments?: Attachment[];
  composerSurface?: Partial<ComposerSurface>;
  parseSlash?: boolean;
  /** The calling workflow depends on this skill and must not run without it. */
  requiredSkillId?: string;
  /** Reject a handoff if its turn could not run to completion. */
  requireCompletedTurn?: boolean;
  /** Text to parse for a slash skill, if different from `text`. */
  slashInput?: string;
  titleSeed?: string;
  deferTitleUntilTurnEnd?: boolean;
  ownsGlobalStreaming?: boolean;
  /** Programmatic issue seed rendered as a dedicated ticket. */
  issue?: IssueMessageSnapshot;
  /** Attach `<issue-ref>` context for issue ids the user typed (composer sends only). */
  attachIssueMentions?: boolean;
  /** Report status errors (defaults to setStatus). */
  reportStatus?: (level: 'ok' | 'err', message: string) => void;
}

// â”€â”€ Programmatic â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

/** The renderer selects identities; only the server resolves their instruction bodies. */
async function managedSendContext(chat: Chat, text: string, options: SendProgrammaticChatTextOptions) {
  const slash = options.requiredSkillId || options.parseSlash === false
    ? { skillId: options.requiredSkillId ?? null, userText: (options.slashInput ?? text).trim() }
    : await parseSkillInvocation(options.slashInput ?? text);
  if (slash.skillId && !isSkillEnabled(slash.skillId)) throw new Error(`Skill "${slash.skillId}" is disabled in Settings`);
  const turn = resolveTurnSkill({ slashSkillId: slash.skillId, userText: slash.userText, pinned: chat.pinnedSkill, isSkillEnabled });
  const userText = normalizeCavemanUserText(turn.skillId, slash.skillId, slash.userText);
  const intensity = turn.skillId === CAVEMAN_SKILL_ID ? turn.nextPinned?.intensity : undefined;
  const intent: ChatSendIntent = { version: 1,
    skill: turn.skillId ? { id: turn.skillId, source: turn.fromPin ? 'pinned' : 'slash', input: userText,
      ...(isCavemanIntensity(intensity) ? { intensity } : {}) } : null,
    ...(options.ephemeralContext !== undefined ? { context: options.ephemeralContext } : {}),
    ...(options.issue ? { issue: options.issue } : {}), ...(options.codeMap ? { codeMap: options.codeMap } : {}),
    ...(options.goalDriven !== undefined ? { goalDriven: options.goalDriven } : {}),
    ...(options.suppressUserEcho !== undefined ? { suppressUserEcho: options.suppressUserEcho } : {}),
    ...(options.titleSeed !== undefined ? { titleSeed: options.titleSeed } : {}),
    ...(options.deferTitleUntilTurnEnd !== undefined ? { deferTitleUntilTurnEnd: options.deferTitleUntilTurnEnd } : {}),
    ...(options.attachIssueMentions !== undefined ? { attachIssueMentions: options.attachIssueMentions } : {}),
  };
  const display = turn.skillId ? formatHistoryWithSkillTag(userText, turn.skillId) : userText;
  return { text: options.attachIssueMentions ? attachMentionedIssues(display, userText, chat.workspacePath) : display, intent, nextPinned: turn.nextPinned };
}

export async function sendProgrammaticChatText(
  chat: Chat,
  text: string,
  options: SendProgrammaticChatTextOptions = {},
): Promise<void> {
  const readOnly = chatReadOnlyReason(chat);
  if (readOnly) throw new Error(readOnly);
  if (options.requiredSkillId && !isSkillEnabled(options.requiredSkillId)) {
    throw new Error(`Skill "${options.requiredSkillId}" is disabled in Settings`);
  }
  const draftBeforeAdmission = chat.composerDraft;
  const composerInput = options.clearComposerOnSend !== false && sessionState?.activeId === chat.id
    ? resolveComposerSurface(options.composerSurface).inputEl : null;
  const inputBeforeAdmission = composerInput?.value;
  if (text.trim() || options.validAttachments?.length || options.slashInput?.trim()) {
    await prepareServerChat(chat);
  }
  options.signal?.throwIfAborted();
  const previousPin = chat.pinnedSkill;
  const context = await managedSendContext(chat, text, options);
  const { sendManagedChatAction, waitForManagedCommand } = await import('./managed-chat-client');
  const attachments = await resolveWorkspaceReferences(options.validAttachments ?? [], chat);
  if (attachments.some(attachment => attachment.pendingRead || attachment.kind === 'error')) throw new Error('Could not read attached files. Fix or remove them before sending.');
  if (!context.text.trim() && !attachments.length) {
    if (options.requireCompletedTurn) throw new Error('Follow-up message is empty');
    return;
  }
  const pendingDraft = composerInput && sessionState?.activeId === chat.id && composerInput.value === inputBeforeAdmission &&
    chat.composerDraft === draftBeforeAdmission ? beginComposerSubmissionDraft(chat, composerInput) : undefined;
  let receipt;
  try {
    receipt = await sendManagedChatAction(chat.id, 'send', { text: context.text, intent: context.intent, attachments });
    pendingDraft?.accept();
  } finally { pendingDraft?.restore(); }
  if (chat.pinnedSkill === previousPin && context.nextPinned !== (previousPin ?? null)) {
    chat.pinnedSkill = context.nextPinned;
    syncComposerPinnedSkillFromActiveChat();
  }
  if (!pendingDraft && options.clearComposerOnSend !== false && chat.composerDraft === draftBeforeAdmission) {
    if (sessionState?.activeId === chat.id && composerInput && composerInput.value === inputBeforeAdmission) {
      clearComposerAfterSend(chat, composerInput);
    } else if (sessionState?.activeId !== chat.id || !composerInput) {
      clearComposerDraftOnChat(chat);
    }
  }
  touchChat(chat); scheduleSaveSessions();
  await options.onUserMessageAccepted?.();
  if (options.requireCompletedTurn) {
    if (!receipt?.commandId) throw new Error('The conversation did not return an admission receipt.');
    await waitForManagedCommand(receipt, options.signal);
  }
}

// â”€â”€ Tools â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

export async function sendMessageWithTools(
  composer?: ComposerSendOptions,
): Promise<void> {
  const { inputEl: input } = resolveComposerSurface(composer);
  if (!input) { setStatus('err', 'Composer is not available'); return; }
  const chat = getActiveChat();
  if (isFirstMessageSubmissionPending(chat)) return;
  const text = input?.value.trim() ?? '';
  const attachments = getPendingAttachments();
  if (attachmentsExceedImageBudget(attachments)) {
    showToast(IMAGE_BUDGET_ERROR);
    return;
  }
  const failedImage = attachments.find(attachment =>
    attachment.kind === 'error' && !attachment.pendingRead && attachment.mimeType.startsWith('image/'));
  if (failedImage) {
    showToast(failedImage.error ?? 'Remove or replace the image before sending.');
    return;
  }
  const fluidCount = fluidStagedCount(chat.id);
  const firstSend = Boolean((text || attachments.length || fluidCount) && !chat.history.length && chat.historyLoaded !== false &&
    !getFirstMessageSubmission(chat) && !chat.agentPendingCommand &&
    !chatReadOnlyReason(chat) && !isComposerTurnInProgress(chat) && !isChatWorktreeSetupPending(chat.id) &&
    !attachments.some(attachment => attachment.pendingRead || attachment.kind === 'error') && !isPluginSlashCommand(text) &&
    !/^\/(?:goal|loop|followup|compact|clear)(?:\s|$)/i.test(text));
  const submissionId = firstSend ? randomUUID() : undefined;
  const draftSubmission = firstSend ? beginComposerSubmissionDraft(chat, input) : undefined;
  if (firstSend) {
    const fluid = fluidCount ? fluidPendingRefs(chat.id) : [];
    beginFirstMessageSubmission(chat, { id: submissionId!, text: buildHistoryUserContent(text, attachments),
      createdAt: Date.now(), images: persistableUserImages(attachments), ...(composer?.issue ? { issue: composer.issue } : {}),
      ...(fluid.length ? { fluid } : {}) });
  }
  try {
    if (firstSend) {
      renderChatFromHistory(chat);
      syncComposerFromStreamingState();
    }
    await sendComposerMessage(composer, draftSubmission);
  } finally {
    draftSubmission?.restore();
    if (firstSend) {
      finishFirstMessageSubmission(chat, submissionId);
      if (sessionState?.activeId === chat.id) {
        if (!chat.history.length && !getFirstMessageSubmission(chat)) renderChatFromHistory(chat);
        else syncPendingTranscriptMessages(chat);
        syncComposerFromStreamingState();
      }
    }
  }
}

async function sendComposerMessage(composer?: ComposerSendOptions, draftSubmission?: ComposerSubmissionDraft): Promise<void> {
  const { inputEl: input } = resolveComposerSurface(composer);
  if (!input) {
    setStatus('err', 'Composer is not available');
    return;
  }
  // A selected file is already visible but is not usable until extraction finishes.
  // Keep both the text and the queue intact so a send cannot clear and cancel the read.
  if (getPendingAttachments().some((attachment) => attachment.pendingRead)) {
    showToast('Still reading attached files. Wait for them to finish or remove them.');
    return;
  }
  const rawTextEarly = (draftSubmission?.text ?? input.value).trim();
  const attachmentsAtSend = draftSubmission?.attachments ?? getPendingAttachments();
  const attachmentEpochAtSend = getAttachmentEpoch();
  const chat = getActiveChat();
  const readOnly = chatReadOnlyReason(chat);
  if (readOnly) { showToast(readOnly); return; }
  // Clips staged when Send was pressed; one recorded during delivery waits for the next send.
  const fluidAtSend = fluidStagedCount(chat.id);
  if (rawTextEarly || attachmentsAtSend.length || fluidAtSend) {
    if (chat.chatCommandVersion !== 1) flushComposerDraftSessionSave();
    try { await prepareServerChat(chat); }
    catch (error) { setStatus('err', error instanceof Error ? error.message : String(error)); return; }
    // Server admission belongs to the captured conversation, not its mounted
    // composer. Navigating while it saved must not silently abandon Send.
    if (!sessionState?.chats.includes(chat)) return;
  }
  if (!isPairedDevice() && isPluginSlashCommand(rawTextEarly)) {
    try {
      await dispatchPluginSlashCommand(rawTextEarly, { chatId: chat.id, workspacePath: chat.workspacePath ?? getWorkspacePath() });
      if (getActiveChat().id === chat.id && input.value.trim() === rawTextEarly) clearComposerAfterSend(chat, input);
      showToast('Plugin command complete');
    } catch (error) { setStatus('err', error instanceof Error ? error.message : String(error)); }
    return;
  }
  // Local controls must never accidentally become model slash skills.
  const followup = handleFollowupCommand(chat, rawTextEarly, setStatus);
  const loop = !followup ? handleLoopCommand(chat, rawTextEarly, setStatus) : null;
  const goal = !followup && !loop ? handleGoalCommand(chat, rawTextEarly, setStatus) : null;
  if (followup || loop || goal === 'handled') { clearComposerAfterSend(chat, input); return; }
  if (parseCompactSlashInput(rawTextEarly)) {
    setStatus('err', 'Long chats are compacted automatically when they near the context limit. Your draft is kept.');
    return;
  }
  const managedGoal = goal === 'set';
  const managedText = managedGoal ? getActiveGoal(chat)?.conditionText ?? rawTextEarly : rawTextEarly;
  const attachments = await resolveWorkspaceReferences(attachmentsAtSend, chat);
  if (!rawTextEarly && !attachments.length && !fluidAtSend) return;
  let pendingDraft = draftSubmission;
  let steeringLead = false;
  let undoTurnStart: ((shown: boolean) => void) | undefined;
  try {
    if (attachments.some(attachment => attachment.pendingRead || attachment.kind === 'error')) throw new Error('Could not read attached files. Fix or remove them before sending.');
    const previousPin = chat.pinnedSkill;
    const context = await managedSendContext(chat, managedText, {
      ephemeralContext: composer?.ephemeralContext, issue: composer?.issue, goalDriven: managedGoal,
      parseSlash: !managedGoal, attachIssueMentions: !composer?.issue,
    });
    const hasTurnContext = context.intent.skill || context.intent.context || context.intent.issue || context.intent.goalDriven;
    const action = isComposerTurnInProgress(chat) && composer?.followupDelivery !== 'queue' && !hasTurnContext ? 'steer' : 'send';
    steeringLead = action === 'steer' && Boolean(chat.lead);
    if (!pendingDraft && getActiveChat().id === chat.id && input.value.trim() === rawTextEarly) pendingDraft = beginComposerSubmissionDraft(chat, input);
    // Render and upload each clip's frames; a failure keeps the clip and the draft.
    const fluid = fluidAtSend ? (await freezeFluidForSend(chat.id)).slice(0, fluidAtSend) : [];
    const { sendManagedChatAction } = await import('./managed-chat-client');
    // Whoever sends from further up wants to see their message and the reply.
    if (getActiveChat().id === chat.id && !isChatTurnInProgress(chat.id)) {
      scrollChatToBottom(true);
      if (action === 'send' && !isComposerTurnInProgress(chat)) undoTurnStart = startChatTurn(chat.id, chat.history.length);
    }
    await sendManagedChatAction(chat.id, action, { text: withComposerChatReferences(context.text, attachments),
      recoverLeadSteer: !hasTurnContext && composer?.followupDelivery !== 'queue',
      ...(action === 'send' ? { composerSubmissionId: getFirstMessageSubmission(chat)?.id, intent: context.intent } : {}),
      ...(action === 'send' && composer?.followupDelivery === 'queue' ? { mode: 'queue' } : {}),
      ...(fluid.length ? { fluid } : {}),
      attachments: attachments.filter(attachment => attachment.kind !== 'error' && attachment.kind !== 'chatRef') });
    markFluidSent(chat.id, fluid.map(ref => ref.clipId));
    if (action === 'send' && chat.pinnedSkill === previousPin && context.nextPinned !== (previousPin ?? null)) {
      chat.pinnedSkill = context.nextPinned;
      touchChat(chat);
      scheduleSaveSessions();
      if (sessionState?.activeId === chat.id) syncComposerPinnedSkillFromActiveChat();
    }
    // Remove only the sent files; anything added during delivery is a new draft.
    if (pendingDraft && getActiveChat().id === chat.id && getAttachmentEpoch() === attachmentEpochAtSend) {
      const sentIds = new Set(attachmentsAtSend.map(attachment => attachment.id));
      replacePendingAttachments(getPendingAttachments().filter(attachment => !sentIds.has(attachment.id)));
    } else if (!pendingDraft && getActiveChat().id === chat.id && input.value.trim() === rawTextEarly) {
      clearComposerAfterSend(chat, input);
      if (getAttachmentEpoch() === attachmentEpochAtSend) clearAttachments();
    }
    pendingDraft?.accept();
    if (!pendingDraft && sessionState?.activeId !== chat.id &&
        chat.composerDraft === withComposerChatReferences(rawTextEarly, attachmentsAtSend)) {
      clearComposerDraftOnChat(chat);
      scheduleSaveSessions({ chatId: chat.id });
    }
  } catch (error) {
    undoTurnStart?.(sessionState?.activeId === chat.id);
    const message = error instanceof Error ? error.message : String(error);
    if (!steeringLead) { setStatus('err', message); return; }
    pendingDraft?.restore();
    const epoch = getAttachmentEpoch();
    notify({ tone: 'error', title: 'Could not confirm steering', message, durationMs: null, dedupeKey: randomUUID(),
      actions: [{ label: 'Retry', run: handle => {
        if (sessionState?.activeId !== chat.id || input.value.trim() !== rawTextEarly ||
            epoch !== getAttachmentEpoch() || fluidAtSend !== fluidStagedCount(chat.id)) {
          throw new Error('The draft changed. Check the composer before sending.');
        }
        handle.dismiss();
        return sendMessageWithTools(composer);
      } }] });
  }
  finally { pendingDraft?.restore(); }
}

// â”€â”€ Send â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€â”€

/** Send with optional composer surface override (defaults to foreground app). */
export async function sendMessage(
  composer?: ComposerSendOptions,
): Promise<void> {
  return sendMessageWithTools(composer);
}
