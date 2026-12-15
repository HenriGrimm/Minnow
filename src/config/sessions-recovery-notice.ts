/**
 * Tell the user when the server rebuilt a damaged chat history store.
 *
 * The card stays until dismissed (no timeout, not a modal). Show file opens
 * the quarantine folder that holds the damaged store; Dismiss (or closing the
 * card) acknowledges the recovery so it is not shown again, and lets the
 * server prune older acknowledged quarantines.
 */

import { notify } from '../ui/toast';
import { isMinnowElectronShell } from '../tools/minnow-shell';

export interface SessionsRecoveryStatus {
  recoveredAt: string;
  source: 'snapshot' | 'legacy-json' | 'empty' | string;
  snapshotTakenAt: string | null;
  quarantinePath: string | null;
  message: string;
}

async function acknowledge(): Promise<void> {
  try {
    await fetch('/api/config/sessions/recovery/ack', { method: 'POST' });
  } catch {
    /* shown again next launch */
  }
}

async function revealDamagedFile(): Promise<void> {
  const hostShell = isMinnowElectronShell() && typeof window.minnow?.shell?.revealInExplorer === 'function';
  const res = await fetch('/api/config/sessions/recovery/reveal', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(hostShell ? { openViaHostShell: true } : {}),
  });
  const data = (await res.json().catch(() => null)) as { ok?: boolean; path?: string; kind?: 'file' | 'dir'; error?: string } | null;
  if (!res.ok || !data?.ok) throw new Error(data?.error || `Could not show the file (${res.status})`);
  if (hostShell && data.path && (data.kind === 'file' || data.kind === 'dir')) {
    const shown = await window.minnow!.shell!.revealInExplorer(data.path, data.kind);
    if (!shown.ok) throw new Error(shown.error || 'Could not show the file');
  }
}

/** @returns whether a notice was shown */
export function showSessionsRecoveryNotice(recovery: SessionsRecoveryStatus | null | undefined): boolean {
  if (!recovery?.message) return false;
  const handle = notify({
    tone: 'attention',
    icon: 'warning',
    source: 'Chat history',
    title: 'Chat history was repaired',
    message: recovery.message,
    durationMs: null,
    dedupeKey: 'sessions-recovery',
    actions: [
      ...(recovery.quarantinePath
        ? [{ label: 'Show file', keepOpen: { doneLabel: 'Show file' }, run: () => revealDamagedFile() }]
        : []),
      { label: 'Dismiss', variant: 'primary' as const, run: () => { void acknowledge(); } },
    ],
    onDismiss: () => { void acknowledge(); },
  });
  return handle !== null;
}

/** Boot hook: read the store status and show the notice when a recovery is pending. */
export async function showSessionsRecoveryNoticeIfNeeded(): Promise<boolean> {
  try {
    const res = await fetch('/api/config/status', { cache: 'no-store' });
    if (!res.ok) return false;
    const status = (await res.json()) as { sessionsRecovery?: SessionsRecoveryStatus | null };
    return showSessionsRecoveryNotice(status.sessionsRecovery);
  } catch {
    return false;
  }
}
