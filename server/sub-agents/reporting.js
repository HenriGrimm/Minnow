export const SUB_AGENT_COMPLETION_GUIDANCE = 'Submit your final report with a summary and the string array required for your outcome. Use "pass" with evidence for completed work, "fail" with blockers for an unsuccessful assessment, or "blocked" with needs for missing prerequisites. Include negative findings, failed checks, and validation limitations. A valid final report completes this agent run regardless of its assessment. Only execution errors, timeouts, or cancellation determine whether the run failed or stopped. Do not repeat a completed review merely because it found defects or an earlier tool call failed.';

/** A delivered assessment is a completed run, even when the assessment is negative. */
export function subAgentCompletionResult(result) {
  if (!['fail', 'blocked'].includes(result?.outcome) || typeof result.summary !== 'string' || result.failure) return result;
  return { ...result, outcome: 'pass', reportedOutcome: result.outcome,
    evidence: [...(result.evidence ?? []), `Reported assessment: ${result.outcome}.`, ...(result.blockers ?? []), ...(result.needs ?? [])],
  };
}
