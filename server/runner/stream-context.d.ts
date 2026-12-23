import type { RoundContextUsage } from './run-turn';

/** A snapshot, never a delta. Display estimates stay out of provider usage and billing. */
export function streamContextUsage(
  prompt: RoundContextUsage,
  meta: { usage?: unknown; runtime?: unknown },
): RoundContextUsage;
