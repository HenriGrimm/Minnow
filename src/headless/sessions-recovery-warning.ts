/**
 * `minnow run` repeats the app's chat-history recovery notice on stderr until
 * the user dismisses it in the app.
 */

interface RecoveryStatus {
  sessionsRecovery?: { message?: unknown; quarantinePath?: unknown } | null;
}

export async function warnAboutSessionsRecovery(log: (line: string) => void): Promise<void> {
  try {
    const res = await fetch('/api/config/status', { cache: 'no-store' });
    if (!res.ok) return;
    const recovery = ((await res.json()) as RecoveryStatus).sessionsRecovery;
    if (!recovery || typeof recovery.message !== 'string') return;
    log(recovery.message);
    if (typeof recovery.quarantinePath === 'string') log(`Damaged file kept in: ${recovery.quarantinePath}`);
  } catch {
    /* the notice is advisory; a run never fails on it */
  }
}
