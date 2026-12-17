/**
 * The one notice that stays up while issue edits exist only in this window.
 *
 * A failed save used to flash "Could not save issues" in the status line and
 * then wait for the next edit to try again, so a user who stopped typing had
 * no idea their work was not on disk. This card says why, keeps Retry in
 * reach, and goes away by itself once a save lands.
 */

import { notify, type NotifyHandle, type NotifyOptions } from './toast';

let handle: NotifyHandle | null = null;

export interface IssuesSaveFailureNotice {
  reason: string;
  detail?: string;
  onRetry: () => void;
}

export function issuesSaveFailureMessage(reason: string): string {
  return `Issues couldn't be saved (${reason}). Your changes are still in this window.`;
}

export function showIssuesSaveFailure(input: IssuesSaveFailureNotice): void {
  const options: NotifyOptions = {
    tone: 'error',
    source: 'Issues',
    message: issuesSaveFailureMessage(input.reason),
    ...(input.detail ? { detail: input.detail } : {}),
    durationMs: null,
    actions: [{ label: 'Try again', variant: 'primary', run: () => { input.onRetry(); } }],
    onDismiss: () => { handle = null; },
  };
  if (handle?.isOpen && handle.element.isConnected) handle.replace(options);
  else handle = notify(options);
}

export function clearIssuesSaveFailure(): void {
  const open = handle;
  handle = null;
  open?.dismiss();
}
