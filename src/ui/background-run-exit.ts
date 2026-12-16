/**
 * A background command the agent started has ended on its own with a failure.
 *
 * The agent hears about it on its next turn (server `exit-notices.js`). The
 * person sees it here: the command's row says "Exited 1", and Activity gets a
 * failure entry, so a crashed dev server never looks like it is still running
 * (usability review item 2).
 */

import { pushNotification } from '../notifications/push';
import { findChatById } from '../state/sessions';

export interface BackgroundRunExit {
  runId: string;
  command: string;
  chatId: string;
  toolCallId?: string;
  exitCode: number | null;
}

/** Label for the row badge, e.g. "Exited 1". */
export function backgroundExitLabel(exitCode: number | null): string {
  return exitCode === null ? 'Exited' : `Exited ${exitCode}`;
}

/** Mark the tool row of a background command that exited with a failure. */
export function markToolRowExited(root: ParentNode, toolCallId: string, exitCode: number | null): boolean {
  const wrap = root.querySelector<HTMLElement>(`.tool-call-msg[data-tool-call-id="${CSS.escape(toolCallId)}"]`);
  const summary = wrap?.querySelector<HTMLElement>('.tool-call-summary');
  if (!wrap || !summary) return false;
  wrap.dataset.shellExit = exitCode === null ? 'unknown' : String(exitCode);
  let badge = summary.querySelector<HTMLElement>('.tool-call-exit');
  if (!badge) {
    badge = document.createElement('span');
    badge.className = 'tool-call-exit';
    const kill = summary.querySelector('.tool-call-kill');
    summary.insertBefore(badge, kill);
  }
  badge.textContent = backgroundExitLabel(exitCode);
  badge.title = 'This background command stopped with an error. The agent is told on its next turn.';
  return true;
}

export function reportBackgroundRunExit(exit: BackgroundRunExit): void {
  if (exit.exitCode === 0) return;
  if (exit.toolCallId) markToolRowExited(document, exit.toolCallId, exit.exitCode);
  const chat = findChatById(exit.chatId);
  pushNotification({
    kind: 'chat_tool_failure',
    title: chat?.name?.trim() || 'Background command',
    preview: `${exit.command} exited with code ${exit.exitCode ?? 'unknown'}`,
    chatId: exit.chatId,
    appId: 'code',
    activityStatus: 'failed',
    activityId: `bg-run:${exit.runId}`,
    workspacePath: chat?.workspacePath,
    dedupeKey: `bg-exit:${exit.runId}`,
  });
}
