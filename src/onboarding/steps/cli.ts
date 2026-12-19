import '../../styles/onboarding-cli.css';
import type { AgentCliStatus } from '../../models/agent-clis';
import { enableCliFromHost, mountCliPanel, teardownCliPanel } from '../../ui/models/cli-panel';
import type { OnboardingStep } from '../types';
import { recordStepProgress } from '../state-core';
import { createChoiceCard, el, renderStepHeader } from '../ui-helpers';

export function isOnboardingCliReady(status: AgentCliStatus): boolean {
  return status.installed && status.enabled
    && (status.authStatus === 'signed-in' || status.authStatus === 'token');
}

/** Signed in (or holding a token), whether or not it is turned on yet. */
function isOnboardingCliSignedIn(status: AgentCliStatus): boolean {
  return status.installed && (status.authStatus === 'signed-in' || status.authStatus === 'token');
}

export const providerCliStep: OnboardingStep = {
  id: 'provider-cli',
  title: 'Subscriptions',
  canSkip: true,
  isApplicable: (ctx) => ctx.providerPath === 'cli',
  render(container, ctx, actions) {
    container.replaceChildren();
    container.className = 'mn-onboarding-step';
    renderStepHeader(container, providerCliStep, actions.stepIndex, actions.totalSteps);
    container.appendChild(el('p', 'mn-onboarding-step-desc',
      'Sign in with Claude Code, Codex, Cursor or Antigravity, then turn on the one you want to use.'));
    const panel = el('div', 'mn-onboarding-cli-panel');
    const choice = el('section', 'mn-onboarding-cli-choice');
    const choiceTitle = el('h3', 'mn-onboarding-subtitle', 'Use for new chats');
    choiceTitle.id = 'mn-onboarding-cli-choice-title';
    choice.setAttribute('aria-labelledby', choiceTitle.id);
    const choices = el('div', 'mn-onboarding-cli-choice__list');
    choice.append(choiceTitle, choices);
    container.append(panel, choice);
    actions.setPrimaryLabel('Continue');
    actions.setPrimaryEnabled(false);

    let disposed = false;
    let latest: readonly AgentCliStatus[] = [];
    let turningOn: AgentCliStatus['kind'] | null = null;

    const choose = (providerId: string | null): void => {
      if (ctx.providerId !== providerId) actions.patchContext({ providerId, modelId: null });
    };
    const paint = (): void => {
      const signedIn = latest.filter(isOnboardingCliSignedIn);
      choices.replaceChildren();
      if (!signedIn.length) {
        choices.append(el('p', 'mn-onboarding-muted', 'Sign in to one of these agents to continue.'));
      }
      for (const status of signedIn) {
        const selected = ctx.providerId === status.providerId && isOnboardingCliReady(status);
        const card = createChoiceCard({
          title: turningOn === status.kind ? `Turning on ${status.label}…` : `Use ${status.label}`,
          description: status.accountEmail || (status.authStatus === 'token' ? 'Signed in with a token' : 'Signed in'),
          selected,
          onSelect: () => void use(status),
        });
        card.classList.add('mn-onboarding-cli-use');
        card.disabled = turningOn !== null;
        // The accessible name is the action; the account stays a description.
        card.setAttribute('aria-label', card.querySelector('.mn-onboarding-choice__title')?.textContent ?? '');
        choices.append(card);
      }
      const chosen = latest.find((status) => status.providerId === ctx.providerId);
      actions.setPrimaryEnabled(Boolean(chosen && isOnboardingCliReady(chosen)));
    };
    const use = async (status: AgentCliStatus): Promise<void> => {
      if (turningOn) return;
      if (!status.enabled) {
        turningOn = status.kind;
        paint();
        const on = await enableCliFromHost(status.kind);
        turningOn = null;
        if (disposed) return;
        if (!on) { paint(); return; }
      }
      choose(status.providerId);
      paint();
    };

    void mountCliPanel({
      container: panel,
      showCommandInstructions: true,
      heading: false,
      variant: 'setup',
      onStatusChange(statuses) {
        if (disposed) return;
        latest = statuses;
        // Keep the saved agent while it stays ready; otherwise take the first ready one.
        if (statuses.length && !turningOn) {
          const ready = statuses.filter(isOnboardingCliReady);
          choose(ready.find((status) => status.providerId === ctx.providerId)?.providerId
            ?? ready[0]?.providerId ?? null);
        }
        paint();
      },
    });
    return () => {
      disposed = true;
      teardownCliPanel();
    };
  },
  commit(ctx) {
    ctx.state = recordStepProgress(ctx.state, 'provider-cli', {
      done: Boolean(ctx.providerId),
      data: { path: 'cli', providerId: ctx.providerId },
    });
  },
};
