/** Default wall-clock ceiling for one sub-agent attempt, in milliseconds. */
export const ATTEMPT_WALL_CLOCK_MS: number;

/** Smallest non-zero attempt wall clock Settings accepts. */
export const ATTEMPT_WALL_CLOCK_MIN_MS: number;

/** Largest attempt wall clock Settings accepts. */
export const ATTEMPT_WALL_CLOCK_MAX_MS: number;

/** Normalize a stored attempt wall clock (`0` = no cap). */
export function clampAttemptWallClockMs(value: unknown): number;

/** How long an attempt waits out an unreachable model server, in milliseconds. */
export const ATTEMPT_PROVIDER_WAIT_MS: number;

/** Identical call+result repeats that end an unattended attempt. */
export const ATTEMPT_MAX_REPEATED_TOOL_CALLS: number;

/** Merge overrides onto the production defaults. No default wall clock or `maxTurns`. */
export function attemptLimits(overrides?: {
  maxTurns?: number;
  wallClockMs?: number;
  providerWaitMs?: number;
  maxRepeatedToolCalls?: number;
}): { maxTurns?: number; wallClockMs?: number; providerWaitMs: number; maxRepeatedToolCalls: number };
