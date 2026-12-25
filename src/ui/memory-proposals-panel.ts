import { runSettingsAction } from './settings-controls';
import {
  acceptSkillProposal,
  fetchSkillProposals,
  fetchSynthesisStatus,
  rejectSkillProposal,
  type SkillProposal,
} from '../synthesis/client';

type StatusFn = (kind: 'ok' | 'err' | 'spin', message: string) => void;

let panelBound = false;

function formatConfidence(value: number): string {
  return `${Math.round(value * 100)}%`;
}

function renderSkillProposalCard(
  proposal: SkillProposal,
  onChange: () => void,
  setStatus: StatusFn,
): HTMLElement {
  const card = document.createElement('article');
  card.className = 'settings-proposal-card';
  card.dataset.proposalKind = 'skill';
  card.dataset.proposalId = proposal.id;

  const head = document.createElement('header');
  head.className = 'settings-proposal-card-head';
  const title = document.createElement('h4');
  title.className = 'settings-proposal-title';
  title.textContent = `Skill · ${proposal.title}`;
  const meta = document.createElement('p');
  meta.className = 'settings-field-hint';
  meta.textContent = `confidence ${formatConfidence(proposal.confidence)}`;
  head.append(title, meta);

  const draftInput = document.createElement('textarea');
  draftInput.className = 'settings-input settings-proposal-body';
  draftInput.rows = 12;
  draftInput.value = proposal.skillMdDraft;
  draftInput.setAttribute('aria-label', 'SKILL.md draft');

  const rationale = document.createElement('p');
  rationale.className = 'settings-field-hint';
  rationale.textContent = proposal.rationale || 'No rationale provided.';

  const actions = document.createElement('div');
  actions.className = 'settings-proposal-actions';
  const acceptBtn = document.createElement('button');
  acceptBtn.type = 'button';
  acceptBtn.className = 'settings-action-btn';
  acceptBtn.textContent = 'Accept skill';
  const rejectBtn = document.createElement('button');
  rejectBtn.type = 'button';
  rejectBtn.className = 'settings-inline-btn';
  rejectBtn.textContent = 'Reject';

  acceptBtn.addEventListener('click', () => {
    void runSettingsAction(acceptBtn, 'Saving skill…', async () => {
      const ok = await acceptSkillProposal(proposal.id, {
        skillMdDraft: draftInput.value,
      });
      if (!ok) {
        setStatus('err', 'Could not accept skill proposal');
        return;
      }
      setStatus('ok', 'Skill saved');
      onChange();
    });
  });

  rejectBtn.addEventListener('click', () => {
    void (async () => {
      const ok = await rejectSkillProposal(proposal.id);
      if (!ok) {
        setStatus('err', 'Could not reject proposal');
        return;
      }
      setStatus('ok', 'Proposal rejected');
      onChange();
    })();
  });

  actions.append(acceptBtn, rejectBtn);
  card.append(head, rationale, draftInput, actions);
  return card;
}

async function refreshProposalBadge(): Promise<void> {
  const badge = document.getElementById('settingsMemoryProposalsBadge');
  if (!badge) return;
  const status = await fetchSynthesisStatus();
  // Memory proposals are retired; only skill proposals await review.
  const count = status?.skillPending ?? 0;
  badge.textContent = count > 0 ? String(count) : '';
  badge.classList.toggle('hidden', count === 0);
}

export type ProposalsPanelSelectors = {
  list: string;
  offline: string;
  count: string;
};

const DEFAULT_PROPOSAL_SELECTORS: ProposalsPanelSelectors = {
  list: '#settingsMemoryProposalsList',
  offline: '#settingsMemoryProposalsOffline',
  count: '#settingsMemoryProposalsCount',
};

/** Mount and refresh skill proposals; stored legacy memory proposals are untouched. */
export async function mountMemoryProposalsPanel(
  container: HTMLElement,
  setStatus: StatusFn,
  hooks?: {
    onMemoryAccepted?: () => void | Promise<void>;
    renderEmpty?: (mount: HTMLElement) => void;
    onCount?: (total: number) => void;
  },
  selectors: ProposalsPanelSelectors = DEFAULT_PROPOSAL_SELECTORS,
): Promise<void> {
  if (!panelBound) {
    panelBound = true;
  }

  const listEl = container.querySelector(selectors.list);
  const offlineEl = container.querySelector(selectors.offline);
  const countEl = container.querySelector(selectors.count);
  if (!(listEl instanceof HTMLElement)) return;

  const rerender = (): void => {
    void mountMemoryProposalsPanel(container, setStatus, hooks, selectors);
  };

  listEl.replaceChildren();
  const skillRows = await fetchSkillProposals('pending');

  const online = skillRows !== null;
  offlineEl?.classList.toggle('hidden', online);
  await refreshProposalBadge();

  if (!online) {
    if (countEl) countEl.textContent = 'Pending: —';
    const note = document.createElement('p');
    note.className = 'settings-section-note';
    note.textContent = 'Open Minnow to review synthesis proposals.';
    listEl.append(note);
    return;
  }

  const total = skillRows?.length ?? 0;
  // Nothing to count or clear: the empty state already says so.
  hooks?.onCount?.(total);
  if (countEl) {
    countEl.textContent = total === 1 ? '1 proposal to review' : `${total} proposals to review`;
  }

  if (total > 0) {
    const hint = document.createElement('p');
    hint.className = 'settings-field-hint';
    hint.textContent =
      'Review AI-suggested skills before they are saved. Source excerpts are private conversation data.';
    listEl.append(hint);
  }

  if (!total) {
    if (hooks?.renderEmpty) {
      hooks.renderEmpty(listEl);
    } else {
      const empty = document.createElement('p');
      empty.className = 'settings-section-note';
      empty.textContent = 'No pending proposals.';
      listEl.append(empty);
    }
    return;
  }

  for (const row of skillRows ?? []) {
    listEl.append(renderSkillProposalCard(row, rerender, setStatus));
  }
}

export { refreshProposalBadge };
