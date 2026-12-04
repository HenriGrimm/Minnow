import {
  getGoalEvalSession,
  subscribeGoalEvalSessions,
  type GoalEvalSession,
} from '../chat/goal/eval-session';
import { findChatById } from '../state/sessions';
import { resolveSubAgentOverlayMount } from './chat-mount';
import { humanizeToolName } from './tool-messages';
import { renderTranscriptView } from './transcript-view.ts';
import { createIcon } from './icon';
import { markPreviewOccluder } from './preview-occlusion';

type StatusTone = 'working' | 'done' | 'failed';

interface OverlayState {
  root: HTMLElement;
  sheet: HTMLElement;
  chatId: string;
  returnFocus: HTMLElement | null;
  onKey: (e: KeyboardEvent) => void;
  status: HTMLElement;
  startedEl: HTMLElement;
  endedEl: HTMLElement;
  promptText: HTMLElement;
  summaryRoot: HTMLElement;
  scroll: HTMLElement;
  transcriptDetails: HTMLDetailsElement;
  transcriptBody: HTMLElement;
  footer: HTMLElement;
}

let overlay: OverlayState | null = null;
let subscriptionBound = false;

function statusMeta(session: GoalEvalSession): { label: string; tone: StatusTone } {
  if (session.status === 'failed') return { label: 'Failed', tone: 'failed' };
  if (session.status === 'completed') {
    return session.met ? { label: 'Passed', tone: 'done' } : { label: 'Not yet', tone: 'working' };
  }
  return { label: session.finalReview ? 'Final review' : 'Evaluating', tone: 'working' };
}

function formatTimestamp(ms: number | undefined): string | null {
  if (ms == null || !Number.isFinite(ms)) return null;
  return new Date(ms).toLocaleString();
}

function liveStatusLine(session: GoalEvalSession): string {
  const toolName = session.liveCurrentToolName?.trim();
  if (toolName) return `Calling ${humanizeToolName(toolName)}…`;
  if (session.status === 'running') return 'Verifying goal completion…';
  return '';
}

function renderSummary(root: HTMLElement, session: GoalEvalSession): void {
  root.replaceChildren();
  if (session.status === 'running') return;

  if (session.reason?.trim()) {
    const p = document.createElement('p');
    p.textContent = session.reason.trim();
    root.appendChild(p);
  }

  if (session.rawVerdict?.trim()) {
    const pre = document.createElement('pre');
    pre.textContent = session.rawVerdict.trim();
    root.appendChild(pre);
  }
}

function renderSession(state: OverlayState, opts: { scroll: 'end' | 'sticky' }): void {
  const session = getGoalEvalSession(state.chatId);
  if (!session) {
    closeGoalEvalDrawer();
    return;
  }

  const { label, tone } = statusMeta(session);
  const wasNearBottom =
    state.scroll.scrollHeight - state.scroll.scrollTop - state.scroll.clientHeight < 48;

  state.sheet.setAttribute('aria-label', `Goal evaluator, ${label}`);
  state.status.textContent = label;
  state.status.className = `sub-agent-overlay__status sub-agent-overlay__status--${tone}`;

  const started = formatTimestamp(session.startedAt);
  state.startedEl.textContent = started ? `Started ${started}` : '';

  const ended = formatTimestamp(session.endedAt);
  state.endedEl.textContent = ended ? `Ended ${ended}` : '';
  state.endedEl.hidden = !ended;

  const condition =
    session.conditionText.trim() ||
    findChatById(state.chatId)?.activeGoal?.conditionText?.trim() ||
    '(no condition)';
  state.promptText.textContent = condition;

  renderSummary(state.summaryRoot, session);
  if (opts.scroll === 'end') {
    state.transcriptDetails.open = session.status === 'running' || !session.reason?.trim();
  }
  renderTranscriptView(state.transcriptBody, session.messages as unknown[]);

  state.footer.replaceChildren();
  const line = liveStatusLine(session);
  state.footer.hidden = !line;
  if (line) {
    const span = document.createElement('span');
    span.className = 'sub-agent-overlay__footer-status';
    span.textContent = line;
    state.footer.appendChild(span);
  }

  const shouldScroll = opts.scroll === 'end' || (opts.scroll === 'sticky' && wasNearBottom);
  if (shouldScroll && state.transcriptDetails.open) {
    state.scroll.scrollTop = state.scroll.scrollHeight;
  }
}

function bindSubscription(): void {
  if (subscriptionBound) return;
  subscriptionBound = true;
  subscribeGoalEvalSessions((session) => {
    if (!overlay || overlay.chatId !== session.chatId) return;
    renderSession(overlay, { scroll: 'sticky' });
  });
}

function handleKey(e: KeyboardEvent): void {
  if (!overlay) return;
  if (e.key === 'Escape') {
    e.preventDefault();
    closeGoalEvalDrawer();
    return;
  }
  if (e.key !== 'Tab') return;
  const focusables = overlay.sheet.querySelectorAll<HTMLElement>(
    'button, [href], input, select, textarea, summary, [tabindex]:not([tabindex="-1"])',
  );
  const visible = [...focusables].filter((el) => !el.hidden && el.offsetParent !== null);
  if (visible.length === 0) return;
  const first = visible[0];
  const last = visible[visible.length - 1];
  const active = document.activeElement as HTMLElement | null;
  if (e.shiftKey && active === first) {
    e.preventDefault();
    last.focus();
  } else if (!e.shiftKey && active === last) {
    e.preventDefault();
    first.focus();
  }
}

/** Wire overlay refresh to goal-eval session pub/sub. */
export function initGoalEvalDrawerLiveUpdates(): void {
  bindSubscription();
}

export function closeGoalEvalDrawer(): void {
  if (!overlay) return;
  const state = overlay;
  overlay = null;
  document.removeEventListener('keydown', state.onKey, true);

  const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const cleanup = (): void => {
    state.root.remove();
    if (state.returnFocus?.isConnected) state.returnFocus.focus();
  };
  if (reduce) {
    cleanup();
    return;
  }
  state.root.classList.remove('is-open');
  state.root.classList.add('is-closing');
  let done = false;
  const finish = (): void => {
    if (done) return;
    done = true;
    cleanup();
  };
  state.sheet.addEventListener('transitionend', finish, { once: true });
  window.setTimeout(finish, 260);
}

/** Opens the goal-evaluator overlay for the given chat. */
export function openGoalEvalDrawer(chatId: string): void {
  bindSubscription();
  const id = chatId.trim();
  if (!id || !getGoalEvalSession(id)) return;

  const returnFocus = (document.activeElement as HTMLElement | null) ?? null;
  closeGoalEvalDrawer();

  const main = resolveSubAgentOverlayMount();
  if (!main) return;

  const root = document.createElement('div');
  root.className = 'sub-agent-overlay sub-agent-overlay--goal-eval';
  markPreviewOccluder(root, 'dialog');

  const scrim = document.createElement('div');
  scrim.className = 'sub-agent-overlay__scrim';
  scrim.setAttribute('role', 'presentation');
  scrim.addEventListener('click', () => closeGoalEvalDrawer());

  const sheet = document.createElement('div');
  sheet.className = 'sub-agent-overlay__sheet';
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-modal', 'true');

  const header = document.createElement('header');
  header.className = 'sub-agent-overlay__header';

  const heading = document.createElement('h2');
  heading.className = 'sub-agent-overlay__heading';
  heading.textContent = 'Goal evaluator';
  const status = document.createElement('span');
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'sub-agent-overlay__icon-btn';
  closeBtn.setAttribute('aria-label', 'Close');
  closeBtn.title = 'Close';
  closeBtn.append(createIcon('close', { size: 16 }));
  closeBtn.addEventListener('click', () => closeGoalEvalDrawer());
  header.append(heading, status, closeBtn);

  const meta = document.createElement('div');
  meta.className = 'sub-agent-overlay__meta';
  const startedEl = document.createElement('span');
  startedEl.className = 'sub-agent-overlay__run-id';
  const endedEl = document.createElement('span');
  endedEl.className = 'sub-agent-overlay__ended';
  endedEl.hidden = true;
  meta.appendChild(startedEl);
  meta.appendChild(endedEl);

  const promptWrap = document.createElement('details');
  promptWrap.className = 'sub-agent-overlay__prompt';
  promptWrap.open = true;
  const promptLabel = document.createElement('summary');
  promptLabel.textContent = 'Completion condition';
  const promptText = document.createElement('p');
  promptText.className = 'sub-agent-overlay__prompt-text';
  promptWrap.append(promptLabel, promptText);

  const scroll = document.createElement('div');
  scroll.className = 'sub-agent-overlay__scroll';
  const summaryRoot = document.createElement('div');
  summaryRoot.className = 'sub-agent-overlay__structured sub-agent-overlay__answer';
  const transcriptDetails = document.createElement('details');
  transcriptDetails.className = 'sub-agent-overlay__activity';
  const transcriptSummary = document.createElement('summary');
  transcriptSummary.textContent = 'Activity';
  const transcriptBody = document.createElement('div');
  transcriptBody.className = 'sub-agent-overlay__body';
  transcriptDetails.appendChild(transcriptSummary);
  transcriptDetails.appendChild(transcriptBody);
  scroll.append(meta, promptWrap, summaryRoot, transcriptDetails);

  const footer = document.createElement('footer');
  footer.className = 'sub-agent-overlay__footer';
  footer.hidden = true;

  sheet.appendChild(header);
  sheet.appendChild(scroll);
  sheet.appendChild(footer);
  root.appendChild(scrim);
  root.appendChild(sheet);
  main.appendChild(root);

  const onKey = (e: KeyboardEvent): void => handleKey(e);
  document.addEventListener('keydown', onKey, true);

  overlay = {
    root,
    sheet,
    chatId: id,
    returnFocus,
    onKey,
    status,
    startedEl,
    endedEl,
    promptText,
    summaryRoot,
    scroll,
    transcriptDetails,
    transcriptBody,
    footer,
  };

  renderSession(overlay, { scroll: 'end' });
  requestAnimationFrame(() => {
    if (overlay?.root === root) root.classList.add('is-open');
  });
  closeBtn.focus();
}
