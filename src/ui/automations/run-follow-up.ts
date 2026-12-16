/**
 * What the run view offers once a run has ended.
 *
 * A failed run shows the same kind of card a failed chat turn does: what went
 * wrong in words, Try again, and the technical detail on request (usability
 * review item 10). Any finished run can be followed up in a new Code chat,
 * which starts with the run's last reply quoted, so the person can pick the
 * work up where the automation left it.
 */

import type { Message } from '../../types';
import type { SchedulerRun } from '../../scheduler/client';

export interface RunFailureView {
  title: string;
  body: string;
  detail: string | null;
}

/** Plain words for a failed run; the raw error stays under Technical details. */
export function runFailureView(run: Pick<SchedulerRun, 'status' | 'error' | 'exitCode' | 'output'>): RunFailureView | null {
  if (run.status !== 'failed' && run.status !== 'timeout') return null;
  const raw = (run.error || (run.status === 'timeout' ? 'The run timed out.' : '')).trim();
  const detail = [raw, run.exitCode !== undefined && run.exitCode !== null ? `Exit code ${run.exitCode}` : '', (run.output || '').trim().slice(-2_000)]
    .filter(Boolean).join('\n\n') || null;
  if (/minnow stopped before this run finished/i.test(raw)) {
    return { title: 'Minnow closed during this run', body: 'The run was cut off when Minnow stopped. Nothing after that point happened.', detail };
  }
  if (/timed out|timeout/i.test(raw)) {
    return { title: 'The run took too long', body: 'It hit the time limit before it finished. Try again, or give the automation a longer limit.', detail };
  }
  if (/\b(429|rate.?limit|quota|usage limit)\b/i.test(raw)) {
    return { title: 'The provider limited requests', body: 'The model provider refused more requests for now. Try again later.', detail };
  }
  if (/\b(5\d\d|upstream|ECONNREFUSED|ENOTFOUND|fetch failed|unreachable|not reachable)\b/i.test(raw)) {
    return { title: 'The model stopped answering', body: 'The provider returned an error or could not be reached. Try again, or switch this automation to another model.', detail };
  }
  return { title: 'This run failed', body: raw ? raw.split('\n')[0]!.slice(0, 240) : 'The run ended with an error.', detail };
}

function lastAssistantText(messages: readonly Message[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const row = messages[i] as { role?: string; content?: unknown };
    if (row?.role === 'assistant' && typeof row.content === 'string' && row.content.trim()) return row.content.trim();
  }
  return '';
}

/** Composer text for "Continue in a new chat". */
export function runFollowUpDraft(label: string, run: Pick<SchedulerRun, 'startedAt' | 'status' | 'error' | 'headline'>, messages: readonly Message[]): string {
  const when = new Date(run.startedAt);
  const stamp = Number.isNaN(when.getTime()) ? '' : ` from ${when.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })}`;
  const lines = [`Following up on the "${label}" automation run${stamp}.`];
  if ((run.status === 'failed' || run.status === 'timeout') && run.error?.trim()) lines.push('', `It failed: ${run.error.trim().split('\n')[0]}`);
  const reply = lastAssistantText(messages) || run.headline?.trim() || '';
  if (reply) {
    const quoted = reply.length > 4_000 ? `${reply.slice(0, 4_000)}…` : reply;
    lines.push('', 'Its last reply:', ...quoted.split('\n').map((line) => `> ${line}`));
  }
  lines.push('', '');
  return lines.join('\n');
}

export type RunGroup = 'running' | 'needs' | 'findings' | 'quiet';

/** Inbox order for the runs list: what needs you, then what found something, then the quiet checks. */
export function runGroup(run: Pick<SchedulerRun, 'status' | 'quiet'>): RunGroup {
  if (run.status === 'running') return 'running';
  if (run.status === 'failed' || run.status === 'timeout') return 'needs';
  if (run.quiet) return 'quiet';
  return 'findings';
}
