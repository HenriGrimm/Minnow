import { formatGenerationErrorMessage } from '../../api/generations';
import { loadGoalEvalConfig } from '../../config/goal-eval-meta';
import { sessionState } from '../../state/sessions';
import { resolveChatToolWorkspaceRoot } from '../../state/chat-worktree';
import type { ApiMessage, Chat, GoalCheck, ToolCall } from '../../types';
import { ensureToolConfigReady } from '../../tools/config';
import { executeTool } from '../../tools/client';
import { runHeadlessToolBatch } from '../../tools/headless-tool-batch';
import type { ChatCompletionBody } from '../../api/chat';
import { extractGoalEvalCompletionText } from './completion-text';
import {
  getGoalEvalToolDefinitions,
  MAX_GOAL_EVAL_TOOL_ROUNDS,
  MAX_GOAL_EVAL_VERDICT_RETRIES,
} from './eval-tools';
import { buildGoalEvalMessages, GOAL_EVAL_VERDICT_NUDGE } from './prompt';
import { assessGoalReport, successfulVerification, type GoalDecision } from './report';
import { openAgentBrowserRuntime } from '../../tools/agent-browser-runtime';
import { extractAssistantCompletionText } from '../../api/chat';
import { extractInlineThinkingFromContent } from '../../api/inline-thinking';
import { createGoalEvalProviderPort } from './provider-port';
import { patchGoalEvalSession } from './eval-session';

export interface GoalEvalAgentResult {
  raw: string;
  tools: string[];
  decision: GoalDecision;
}

let goalEvalPortFactory: typeof createGoalEvalProviderPort = createGoalEvalProviderPort;

/** Replace evaluator port factory (unit tests). */
export function setGoalEvalPortFactoryForTests(
  factory: typeof createGoalEvalProviderPort | null,
): void {
  goalEvalPortFactory = factory ?? createGoalEvalProviderPort;
}

let goalEvalAgentImpl: typeof runGoalEvalAgentInner = runGoalEvalAgentInner;

/** Replace the full agentic evaluator (unit tests). */
export function setGoalEvalAgentImplForTests(
  impl: typeof runGoalEvalAgentInner | null,
): void {
  goalEvalAgentImpl = impl ?? runGoalEvalAgentInner;
}

async function completeGoalEvalWithRetry(
  port: ReturnType<typeof createGoalEvalProviderPort>,
  body: ChatCompletionBody,
  signal: AbortSignal,
) {
  try {
    return await port.complete(body, signal);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const transientFetch = err instanceof TypeError && message.includes('Failed to fetch');
    if (!transientFetch) {
      throw err;
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
    return port.complete(body, signal);
  }
}

export async function runGoalEvalAgent(
  chat: Chat, conditionText: string, signal: AbortSignal, reviewChecks?: GoalCheck[],
): Promise<GoalEvalAgentResult> {
  return goalEvalAgentImpl(chat, conditionText, signal, reviewChecks);
}

async function runGoalEvalAgentInner(
  chat: Chat, conditionText: string, signal: AbortSignal, reviewChecks?: GoalCheck[],
): Promise<GoalEvalAgentResult> {
  const config = await loadGoalEvalConfig();
  const modelId = config.modelId.trim() || chat.modelId.trim();
  let prior = reviewChecks ?? chat.activeGoal?.checks ?? [];
  const messages = buildGoalEvalMessages(chat, conditionText, reviewChecks);
  const tools: string[] = [];
  const fail = (reason: string): GoalEvalAgentResult => ({
    raw: reason, tools, decision: { met: false, reason, checks: prior, failed: true },
  });
  if (!modelId) return fail('No model configured for goal evaluation.');

  await ensureToolConfigReady();
  const port = goalEvalPortFactory(config.providerId.trim() || chat.providerId?.trim() || undefined);
  const definitions = getGoalEvalToolDefinitions();
  const allowed = new Set(definitions.map(tool => tool.function.name));
  const workspaceRoot = resolveChatToolWorkspaceRoot(chat, sessionState?.groups ?? undefined) ?? undefined;
  const owner = { chatId: chat.id, runId: crypto.randomUUID(), agentId: 'goal-evaluator' };
  let browser: Awaited<ReturnType<typeof openAgentBrowserRuntime>> = null;
  let verdictRetries = 0;
  let toolRounds = 0;

  function sync(liveCurrentToolName?: string): void {
    if (signal.aborted) return;
    patchGoalEvalSession(chat.id, {
      messages: [...messages], verificationToolCalls: tools.length, liveCurrentToolName,
    });
  }

  sync();
  try {
    for (;;) {
      signal.throwIfAborted();
      const toolsAllowed = definitions.length > 0 && toolRounds < MAX_GOAL_EVAL_TOOL_ROUNDS;
      const chunk = await completeGoalEvalWithRetry(port, {
        model: modelId, messages, temperature: config.temperature, max_tokens: config.maxTokens,
        ...(toolsAllowed ? { tools: definitions, tool_choice: 'auto' as const } : {}),
      }, signal);
      signal.throwIfAborted();
      const message = chunk.choices?.[0]?.message;
      const calls = (message as { tool_calls?: ToolCall[] } | undefined)?.tool_calls;
      const toolCalls = Array.isArray(calls) ? calls : [];
      if (toolCalls.length && toolsAllowed) {
        toolRounds += 1;
        messages.push({ role: 'assistant', content: extractGoalEvalCompletionText(message) || null, tool_calls: toolCalls });
        sync(toolCalls[0].function.name);
        if (!browser && toolCalls.some(call => allowed.has(call.function.name) && call.function.name.startsWith('browser_'))) {
          browser = await openAgentBrowserRuntime(owner);
        }
        const outcomes = await runHeadlessToolBatch({
          toolCalls, signal,
          execute: async (name, args, ctx) => {
            if (!allowed.has(name)) return { content: 'Error: unavailable verification tool.' };
            const input = args as Record<string, unknown>;
            if (name.startsWith('browser_') && (!browser || input.surface === 'user')) {
              return { content: 'Error: isolated evaluator browser unavailable. Report unverified UI as blocked.' };
            }
            if (name === 'execute_command' && input.background) return { content: 'Error: use foreground commands.' };
            return executeTool(name, input, {
              ...owner, toolCallId: ctx.toolCallId, modeId: chat.modeId, workspaceRoot, signal, skipResultCache: true,
            });
          },
        });
        for (const outcome of outcomes) {
          const content = outcome.parseError ?? outcome.result?.content ?? '';
          let label = 'No usable evidence';
          if (successfulVerification(outcome) && tools.length < 256) {
            tools.push(outcome.toolCall.function.name);
            label = 'Evidence ' + tools.length;
          }
          messages.push({ role: 'tool', tool_call_id: outcome.toolCall.id, content: label + '\n' + content });
        }
        if (toolRounds >= MAX_GOAL_EVAL_TOOL_ROUNDS) messages.push({ role: 'user', content: GOAL_EVAL_VERDICT_NUDGE });
        sync();
        continue;
      }

      // Only a visible final answer can authorize completion.
      const raw = extractInlineThinkingFromContent(extractAssistantCompletionText(message)).reply.trim();
      if (!raw) return fail('Evaluator returned no visible final report.');
      messages.push({ role: 'assistant', content: raw });
      const decision = assessGoalReport(raw, conditionText, prior, tools);
      if (!decision.retry || verdictRetries >= MAX_GOAL_EVAL_VERDICT_RETRIES) {
        sync();
        return { raw, tools, decision };
      }
      prior = decision.checks;
      verdictRetries += 1;
      messages.push({ role: 'user', content: decision.reason + '\n' + GOAL_EVAL_VERDICT_NUDGE });
      sync();
    }
  } catch (err) {
    return fail('Goal evaluator failed: ' + formatGenerationErrorMessage(err instanceof Error ? err.message : String(err)));
  } finally {
    await browser?.close();
  }
}
