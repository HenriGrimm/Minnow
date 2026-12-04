import { getEnabledToolDefinitions } from '../../tools/client';
import type { OpenAIFunctionDefinition } from '../../tools/definitions';
import { isGoalEvalVerificationTool } from './verification-tools';
export { GOAL_EVAL_TOOL_ALLOWLIST, isGoalEvalVerificationTool, type GoalEvalToolName } from './verification-tools';

export const MAX_GOAL_EVAL_VERDICT_RETRIES = 3;
export const MAX_GOAL_EVAL_TOOL_ROUNDS = 30;

export function getGoalEvalToolDefinitions(): OpenAIFunctionDefinition[] {
  return getEnabledToolDefinitions().filter((def) => isGoalEvalVerificationTool(def.function.name));
}
