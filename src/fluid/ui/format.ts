/** Wording shared by the strip, the card and the history bubble. */

import type { FluidPlan } from '../../lib/fluid-storyboard.mjs';
import { fluidTextTokens } from '../../lib/fluid-tokens.mjs';

/** "≈ 840 tokens", "≈ 2.4k tokens". */
export function formatFluidTokens(tokens: number): string {
  const n = Math.max(0, Math.round(tokens));
  if (n === 0) return '0 tokens';
  if (n < 1000) return `≈ ${Math.max(10, Math.round(n / 10) * 10)} tokens`;
  return `≈ ${(n / 1000).toFixed(1).replace(/\.0$/, '')}k tokens`;
}

/** "m:ss" for headers and timers (no tenths). */
export function formatClipDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/** "0:04.2": the precise label on a tile. */
export function formatClipTime(ms: number): string {
  const tenths = Math.max(0, Math.round(ms / 100));
  const seconds = Math.floor(tenths / 10);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}.${tenths % 10}`;
}

const REASON_WORDS: Record<string, string> = {
  start: 'start',
  end: 'end',
  click: 'click',
  settle: 'change',
  change: 'change',
  scene: 'change',
  speech: 'speech',
  interval: 'settled',
  crop: 'detail',
};

/** "click, speech": why a keyframe was picked. */
export function fluidReasonText(reasons: readonly string[]): string {
  const words: string[] = [];
  for (const reason of reasons) {
    const word = REASON_WORDS[reason];
    if (word && !words.includes(word)) words.push(word);
  }
  return words.join(', ');
}

/** The dot kind on a tile: click (accent), edge, scene, speech, interval. */
export function fluidReasonKind(reasons: readonly string[]): string {
  if (reasons.includes('click')) return 'click';
  if (reasons.includes('start') || reasons.includes('end')) return 'edge';
  if (reasons.some((reason) => reason === 'settle' || reason === 'change' || reason === 'scene')) return 'scene';
  if (reasons.includes('speech')) return 'speech';
  return 'interval';
}

export function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

/** Rows of the estimate tooltip, in the order the card shows them. */
export function estimateRows(plan: FluidPlan): { label: string; value: string }[] {
  const rows: { label: string; value: string }[] = [];
  const first = plan.keyframes[0];
  if (plan.keyframes.length) {
    rows.push({ label: `${plural(plan.keyframes.length, 'keyframe')}${first ? `, ${first.w}×${first.h}` : ''}`, value: formatFluidTokens(plan.estimate.keyframes) });
  }
  if (plan.motion.length) {
    const frames = plan.motion.reduce((sum, span) => sum + span.frames.length, 0);
    rows.push({ label: `Motion, ${plural(frames, 'frame')} in ${plural(plan.motion.length, 'sheet')}`, value: formatFluidTokens(plan.estimate.motion) });
  }
  const speech = plan.lines.filter((line) => line.type === 'speech');
  const events = plan.lines.filter((line) => line.type === 'event');
  const words = speech.reduce((sum, line) => sum + line.text.split(/\s+/).filter(Boolean).length, 0);
  rows.push({ label: `Your words (${words})`, value: formatFluidTokens(fluidTextTokens(speech.map((line) => line.text).join(' '))) });
  rows.push({ label: `Events (${events.length})`, value: formatFluidTokens(fluidTextTokens(events.map((line) => line.text).join('\n'))) });
  return rows;
}
