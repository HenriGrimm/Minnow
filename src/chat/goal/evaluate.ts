import {
  ensureChatHistoryLoaded,
  findChatById,
  getActiveGoal,
  hasActiveLoops,
  isGoalLoopActive,
  recordChatMessage,
  requireHistory,
  scheduleSaveSessions,
  touchChat,
} from '../../state/sessions';
import type { Chat, GoalCheck, GoalReview } from '../../types';
import { resumeParentChatWithMessage } from '../run-turn-chat';
import { isStreamDomVisible } from '../streaming-state';
import { appendBubble } from '../../ui/messages';
import { scrollChatIfPinned } from '../../ui/chat-scroll';
import { markMessageGoalAchieved } from '../../ui/goal-affordance';
import { syncGoalActiveHint } from '../../ui/goal-active-hint';
import { renderSidebar } from '../../ui/sidebar';
import { runGoalEvalAgent, setGoalEvalAgentImplForTests, setGoalEvalPortFactoryForTests } from './eval-agent';
import { goalContext } from './prompt';
import { GOAL_REVIEW_LIMIT } from '../../state/session-schema.mjs';
import { syncGoalEvalUi } from '../../ui/goal-eval-status';
import { beginGoalEvaluation, cancelGoalEvaluation, endGoalEvaluation, isGoalEvaluating } from './evaluating-state';
import { finishGoalEvalSession, patchGoalEvalSession, startGoalEvalSession } from './eval-session';
import { isChatTurnInProgress } from '../chat-turn-guard';

export { setGoalEvalAgentImplForTests, setGoalEvalPortFactoryForTests };

export interface GoalEvaluationResult {
  met: boolean;
  reason: string;
  failed?: boolean;
  reviews: GoalReview[];
  raw: string;
}

export async function evaluateGoal(chat: Chat, signal = new AbortController().signal): Promise<GoalEvaluationResult> {
  const goal = getActiveGoal(chat);
  const reviews: GoalReview[] = [];
  if (!goal) return { met: false, reason: 'No active goal.', reviews, raw: '' };

  const { conditionText, turnCount } = goal;
  async function assess(stage: GoalReview['stage'], requirements?: GoalCheck[]): Promise<GoalEvaluationResult> {
    signal.throwIfAborted();
    const { raw, tools, decision } = await runGoalEvalAgent(chat, conditionText, signal, requirements);
    const outcome = decision.met ? (stage === 'review' ? 'achieved' : 'candidate')
      : decision.failed ? 'paused' : 'continue';
    reviews.push({
      round: turnCount, stage, outcome, tools,
      reason: decision.reason.slice(0, 2000), checks: decision.checks,
    });
    return { met: decision.met, reason: decision.reason, failed: decision.failed, raw, reviews };
  }

  const initial = await assess('evaluation');
  if (!initial.met) return initial;
  signal.throwIfAborted();
  patchGoalEvalSession(chat.id, { finalReview: true, messages: [], liveCurrentToolName: undefined });
  return assess('review', reviews[0].checks);
}

export function shouldEvaluateGoalAfterTurn(chat: Chat, _goalDriven: boolean): boolean {
  return isGoalLoopActive(chat) && !chat.activeGoal?.paused;
}

export function buildGoalContinuationMessage(
  conditionText: string, evaluatorReason: string, checks: GoalCheck[] = [], scope = '',
): string {
  return [
    'Continue working toward the active goal.',
    '',
    'Goal: ' + conditionText,
    '',
    'Evaluator feedback: ' + evaluatorReason,
    '',
    'Next steps:',
    ...checks.filter(item => item.status !== 'verified').map(item => '- ' + item.requirement + ': ' + item.detail),
    ...scope.split('\n').filter(line => line.startsWith('Possible related plan: ')),
    'Work through the remaining requirements in the original scope and applicable plan. Keep going across increments.',
    'Verify changed behavior with relevant tests and live interaction for UI work. Report evidence, outstanding work and concrete blockers.',
  ].join('\n');
}

/** Persist and optionally render the achieved marker row. */
export async function recordGoalAchieved(chat: Chat, reason: string): Promise<void> {
  const content = `Goal achieved: ${reason}`;
  await ensureChatHistoryLoaded(chat.id);
  const history = requireHistory(chat);
  history.push({ role: 'user', content, goalAchieved: true });
  recordChatMessage(chat);
  touchChat(chat);
  scheduleSaveSessions();

  if (!isStreamDomVisible(chat.id)) return;

  const historyIndex = history.length - 1;
  const { wrap } = appendBubble('user', content, {
    historyIndex,
    turnKind: 'user',
    chatId: chat.id,
  });
  markMessageGoalAchieved(wrap);
  scrollChatIfPinned();
}

const MANAGED_SETTLED_STATUSES = new Set(['completed', 'failed', 'stopped', 'cancelled', 'recovery_required']);

/** A turn is running or queued, so evaluating now would race the agent. */
export function isGoalTurnBusy(chat: Chat): boolean {
  if (isChatTurnInProgress(chat.id)) return true;
  if (chat.chatCommandVersion !== 1) return false;
  const status = chat.agentExecution?.status;
  return Boolean(chat.agentPendingCommand) || Boolean(status && !MANAGED_SETTLED_STATUSES.has(status));
}

async function defaultContinueGoalTurn(chat: Chat, directive: string): Promise<void> {
  const goal = getActiveGoal(chat);
  const requiredSkillId = goal?.skillId;
  if (requiredSkillId || chat.chatCommandVersion === 1) {
    // A goal-owned skill needs its instructions on each new turn.
    const { sendProgrammaticChatText } = await import('../messaging');
    if (getActiveGoal(chat) !== goal || !shouldEvaluateGoalAfterTurn(chat, true) || isGoalTurnBusy(chat)) return;
    await sendProgrammaticChatText(chat, directive, { requiredSkillId, goalDriven: true, parseSlash: false, clearComposerOnSend: false });
    return;
  }
  const completed = await resumeParentChatWithMessage(chat, directive, { goalDriven: true });
  if (!completed) throw new Error('The continuation did not complete.');
}

let continueGoalTurnImpl: (chat: Chat, directive: string) => Promise<void> = defaultContinueGoalTurn;

/** Replace the continuation send (unit tests). */
export function setGoalContinuationForTests(impl: ((chat: Chat, directive: string) => Promise<void>) | null): void {
  continueGoalTurnImpl = impl ?? defaultContinueGoalTurn;
}

function settleGoalUi(): void {
  syncGoalActiveHint();
  renderSidebar();
}

/** A newer turn can finish while the previous verifier is still unwinding. */
const pendingEvaluation = new Set<string>();

export async function resumeGoal(chat: Chat): Promise<void> {
  const goal = getActiveGoal(chat);
  if (!goal || isGoalEvaluating(chat.id) || isGoalTurnBusy(chat)) return;
  if (hasActiveLoops(chat) || chat.followupChain?.remaining) throw new Error('Finish the active loop or follow-up first.');
  if (goal.achieved && !goal.reviews?.length && goal.lastReason) {
    goal.reviews = [{
      round: goal.turnCount, stage: 'evaluation', outcome: 'achieved',
      reason: goal.lastReason.slice(0, 2000), checks: [], tools: [],
    }];
  }
  delete goal.achieved;
  delete goal.paused;
  saveGoal(chat);
  await maybeContinueGoalAfterTurn(chat);
}

function saveGoal(chat: Chat): void {
  touchChat(chat);
  scheduleSaveSessions();
  settleGoalUi();
}

export async function maybeContinueGoalAfterTurn(chat: Chat): Promise<void> {
  const goal = getActiveGoal(chat);
  if (!goal || !shouldEvaluateGoalAfterTurn(chat, true) || isGoalTurnBusy(chat)) return;
  if (isGoalEvaluating(chat.id)) {
    pendingEvaluation.add(chat.id);
    return;
  }

  const signal = beginGoalEvaluation(chat.id);
  const execution = chat.agentExecution?.executionId;
  const current = () => !signal.aborted && findChatById(chat.id) === chat && chat.activeGoal === goal
    && !goal.paused && !goal.achieved && !isGoalTurnBusy(chat) && chat.agentExecution?.executionId === execution;
  startGoalEvalSession(chat.id, goal.conditionText);
  syncGoalEvalUi(chat.id);
  let directive: string | undefined;
  let stale = false;
  try {
    await ensureChatHistoryLoaded(chat.id);
    if (!current()) {
      stale = true;
      return;
    }
    const length = chat.history.length;
    const revision = chat.historyRewriteRevision;
    const lastMessageAt = chat.lastMessageAt;
    goal.scope ||= goalContext(chat).scope;
    goal.turnCount += 1;
    touchChat(chat);
    scheduleSaveSessions();
    const result = await evaluateGoal(chat, signal);
    if (!current() || chat.history.length !== length || chat.historyRewriteRevision !== revision
      || chat.lastMessageAt !== lastMessageAt) {
      stale = true;
      return;
    }

    const latest = result.reviews.at(-1)!;
    const previous = goal.reviews ?? [];
    const repeated = latest.outcome === 'continue' && previous.length >= 2
      && previous.slice(-2).every(row => row.outcome === 'continue' && row.reason === latest.reason
        && JSON.stringify(row.checks) === JSON.stringify(latest.checks));
    if (repeated) {
      latest.outcome = 'paused';
      latest.reason = 'Three evaluations reported the same remaining work. ' + latest.reason;
    }
    goal.checks = latest.checks;
    goal.reviews = [...previous, ...result.reviews].slice(-GOAL_REVIEW_LIMIT);
    goal.lastReason = latest.reason;
    if (result.met) {
      goal.achieved = true;
    } else if (result.failed || repeated) {
      goal.paused = true;
      goal.lastReason = 'Paused: ' + latest.reason;
    } else {
      directive = buildGoalContinuationMessage(goal.conditionText, result.reason, goal.checks, goal.scope);
    }
    finishGoalEvalSession(chat.id, {
      met: result.met, reason: goal.lastReason, rawVerdict: result.raw, verificationToolCalls: latest.tools.length,
    });
    if (goal.paused) patchGoalEvalSession(chat.id, { status: 'failed' });
    saveGoal(chat);
    if (result.met && chat.chatCommandVersion !== 1) await recordGoalAchieved(chat, result.reason);
  } catch (error) {
    if (!current()) {
      stale = true;
      return;
    }
    goal.paused = true;
    goal.lastReason = 'Paused: ' + (error instanceof Error ? error.message : String(error));
    goal.reviews = [...(goal.reviews ?? []), {
      round: goal.turnCount, stage: 'evaluation' as const, outcome: 'paused' as const,
      reason: goal.lastReason.slice(0, 2000), checks: [], tools: [],
    }].slice(-GOAL_REVIEW_LIMIT);
    patchGoalEvalSession(chat.id, {
      status: 'failed', endedAt: Date.now(), met: false, reason: goal.lastReason, liveCurrentToolName: undefined,
    });
    saveGoal(chat);
  } finally {
    endGoalEvaluation(chat.id);
    if (stale && chat.activeGoal === goal) patchGoalEvalSession(chat.id, {
      status: 'failed', endedAt: Date.now(), reason: 'Superseded by newer work.', liveCurrentToolName: undefined,
    });
    syncGoalEvalUi(chat.id);
    const pending = pendingEvaluation.delete(chat.id);
    if (stale && pending) void maybeContinueGoalAfterTurn(chat);
  }
  if (!directive || !current()) return;
  const round = goal.turnCount;
  try {
    await continueGoalTurnImpl(chat, directive);
  } catch (error) {
    if (getActiveGoal(chat) !== goal || goal.turnCount !== round || goal.achieved) return;
    goal.paused = true;
    goal.lastReason = 'Paused: could not continue the goal: ' + (error instanceof Error ? error.message : String(error));
    saveGoal(chat);
  }
}

const MANAGED_STOPPED_STATUSES = new Set(['failed', 'stopped', 'stopping', 'cancelled', 'recovery_required']);
/** Server executions observed while a goal was active, keyed by chat id. */
const managedGoalExecutions = new Map<string, string>();

/** Forget observed executions (unit tests). */
export function resetManagedGoalExecutionsForTests(): void {
  managedGoalExecutions.clear();
}

/**
 * Server-run chats settle outside the renderer turn loop. Continue the goal once
 * per execution that this window saw running and then complete; an execution
 * that was already complete when first observed (reload, reconnect) never
 * starts an evaluation on its own.
 */
export function noteManagedGoalExecution(
  chat: Chat,
  execution: { executionId: string; status: string } | undefined = chat.agentExecution,
  continueGoal: (chat: Chat) => Promise<void> = maybeContinueGoalAfterTurn,
): void {
  if (chat.chatCommandVersion !== 1 || !execution?.executionId) return;
  if (!isGoalLoopActive(chat) || chat.activeGoal?.paused || MANAGED_STOPPED_STATUSES.has(execution.status)) {
    managedGoalExecutions.delete(chat.id);
    return;
  }
  if (execution.status !== 'completed') {
    cancelGoalEvaluation(chat.id);
    managedGoalExecutions.set(chat.id, execution.executionId);
    return;
  }
  if (managedGoalExecutions.get(chat.id) !== execution.executionId) return;
  managedGoalExecutions.delete(chat.id);
  void continueGoal(chat).catch(() => {});
}
