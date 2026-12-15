import { AGENT_CLI_AUTH_CHANGED_EVENT, checkEnabledSubscriptionAuth, hasAgentCliSignedIn, rememberAgentCliSignIn, type AgentCliKind } from '../models/agent-clis';
import { notify } from '../ui/toast';

const POLL_MS = 2 * 60_000;
const notified = new Set<AgentCliKind>();

function firstNoticeThisSession(kind: AgentCliKind): boolean {
  if (notified.has(kind)) return false;
  notified.add(kind);
  try {
    const key = `minnow.subscription.signOutNotified.v1:${kind}`;
    if (window.sessionStorage.getItem(key) === '1') return false;
    window.sessionStorage.setItem(key, '1');
  } catch { /* In-memory dedupe still works when storage is unavailable. */ }
  return true;
}

/**
 * A chat already told the user this subscription is signed out: the poll's toast
 * would repeat it. Open Subscriptions panels re-read the row.
 */
export function noteSubscriptionSignOutShown(kind: AgentCliKind): void {
  firstNoticeThisSession(kind);
  window.dispatchEvent(new CustomEvent(AGENT_CLI_AUTH_CHANGED_EVENT, { detail: { kind } }));
}

/** Start the check from the primary local shell, without blocking startup. */
export function startSubscriptionSignOutPoll(): () => void {
  const lifetime = new AbortController();
  let checking = false;
  let nextCheckAt = 0;
  let timer = window.setTimeout(wake, 2_000);
  async function check() {
    if (checking || document.hidden || lifetime.signal.aborted || Date.now() < nextCheckAt) return;
    window.clearTimeout(timer);
    checking = true;
    nextCheckAt = Date.now() + POLL_MS;
    try {
      const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(15_000)]);
      const subscriptions = await checkEnabledSubscriptionAuth(signal);
      if (signal.aborted) return;
      for (const { kind, label, authStatus } of subscriptions) {
        if (authStatus === 'signed-in') rememberAgentCliSignIn(kind);
        if (authStatus !== 'signed-out' || !hasAgentCliSignedIn(kind) || !firstNoticeThisSession(kind)) continue;
        notify({
          tone: 'attention',
          title: `You’re signed out of ${label}`,
          message: 'Sign back in to keep using this subscription in Minnow.',
          actions: [{
            label: 'Open Subscriptions',
            run: async () => (await import('../ui/models-page')).openModels('clis'),
          }],
        });
      }
    } catch { /* An unavailable host or probe is not evidence of sign-out. */ }
    finally {
      checking = false;
      if (!lifetime.signal.aborted) timer = window.setTimeout(wake, POLL_MS);
    }
  }

  function wake() { void check(); }
  window.addEventListener('focus', wake);
  document.addEventListener('visibilitychange', wake);
  return () => {
    lifetime.abort();
    window.clearTimeout(timer);
    window.removeEventListener('focus', wake);
    document.removeEventListener('visibilitychange', wake);
  };
}
