/**
 * First-run setup has the user's whole attention. Non-urgent notices (update
 * counts, background provider checks) wait while boot has not yet decided
 * whether setup shows, and while the setup overlay is open.
 *
 * Holds are counted like `holdAppReveal`: boot takes one before it knows, the
 * overlay takes its own before boot lets go, so the gate never opens between.
 */

let holds = 0;
const listeners = new Set<() => void>();

/** True while first-run setup may be on screen. */
export function noticesHeldForSetup(): boolean {
  return holds > 0;
}

/** Hold non-urgent notices; call the returned function once to release. */
export function holdNoticesForSetup(): () => void {
  holds += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    holds = Math.max(0, holds - 1);
    if (holds > 0) return;
    for (const listener of [...listeners]) {
      try { listener(); } catch (error) { console.error('[onboarding] notice listener failed:', error); }
    }
  };
}

/** Runs `listener` each time the last hold is released. */
export function onSetupNoticesReleased(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Test helper — drop every hold and listener. */
export function resetSetupNoticeHoldsForTests(): void {
  holds = 0;
  listeners.clear();
}
