/** Live context is a display snapshot, not an increment to billable usage. */
export function streamContextUsage<T extends { used: number }>(
  prompt: T,
  event: { usage?: unknown; runtime?: unknown },
): Omit<T, 'used' | 'isEstimate'> & { used: number; isEstimate: boolean; limit?: number };
