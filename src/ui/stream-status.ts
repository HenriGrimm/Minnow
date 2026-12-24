import { formatThinkingDuration } from './thinking-duration';
import { humanizeToolName } from './tool-messages';
import { setActivityShimmerText } from './activity-shimmer';

export type StreamPhase =
  | 'loading_model'
  | 'waiting_for_capacity'
  | 'prompt_processing'
  | 'generating'
  | 'thinking'
  | 'prose'
  | 'done';

/** Visible while the local model is loading into memory before the first token. */
export const STREAM_LABEL_LOADING_MODEL = 'Loading model…';

/** Visible while every slot of a CLI provider (Claude, Codex, Cursor) is busy. */
export const STREAM_LABEL_WAITING_FOR_CAPACITY = 'Waiting for a free slot…';

export interface StreamCapacityWait { cli: string; limit: number | null; ahead: number }

/** Label and detail for a round queued behind a CLI provider's busy slots. */
export function capacityWaitStatus(capacity: StreamCapacityWait | null | undefined): { label: string; detail: string | null } {
  const cli = capacity?.cli?.trim();
  const label = cli ? `Waiting for a free ${cli} slot…` : STREAM_LABEL_WAITING_FOR_CAPACITY;
  if (!capacity) return { label, detail: null };
  const busy = capacity.limit ? `all ${capacity.limit} in use` : null;
  const ahead = capacity.ahead > 0 ? `${capacity.ahead} ahead` : null;
  return { label, detail: [busy, ahead].filter(Boolean).join(' · ') || null };
}

const THOUGHT_DETAIL_MAX = 140;

/**
 * One line from the newest thought, for the live thinking toggle. Claude
 * narrates long writes in its thought summaries ("Still writing the map…"), so
 * this is the only sign of progress until the tool call lands.
 */
export function latestThoughtDetail(thinking: string | null | undefined): string | null {
  const paragraphs = String(thinking ?? '').split(/\n\s*\n/).map(p => p.replace(/\s+/g, ' ').trim()).filter(Boolean);
  const latest = paragraphs.at(-1);
  if (!latest) return null;
  return latest.length > THOUGHT_DETAIL_MAX ? `${latest.slice(0, THOUGHT_DETAIL_MAX - 1).trimEnd()}…` : latest;
}

/** Visible while llama.cpp is still feeding the prompt through. */
export const STREAM_LABEL_PROMPT_PROCESSING = 'Processing prompt…';

/** Visible while waiting for reasoning or prose (no tokens yet). */
export const STREAM_LABEL_GENERATING = 'Generating response…';

/** Visible while reasoning SSE is active (thought bubbles are primary). */
export const STREAM_LABEL_THINKING = 'Thinking…';

/**
 * Waiting with no sign of life. Nothing changes for the first seconds; then
 * the label says what is happening with a clock, and after a while it offers
 * a way out (SAP busy-state pattern; usability review item 6).
 */
export const STREAM_LABEL_WAITING_FOR_MODEL = 'Waiting for the model';
export const STREAM_LABEL_NO_RESPONSE = 'Still no response';
export const STREAM_STALL_CLOCK_MS = 5_000;
export const STREAM_STALL_ACTIONS_MS = 30_000;

/** "0:12", "1:05", "12:00". */
export function formatWaitClock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/**
 * What the waiting row shows after `waitedMs` with no progress. Before the
 * first token of a round the model is reading its prompt, so that phase keeps
 * its own label beside the clock; most providers never report prefill progress.
 * A model on the user's own hardware can read for minutes, so there silence
 * before the first token is not called a missing response.
 */
export function stallStatus(
  waitedMs: number,
  phase: 'generating' | 'prompt_processing' = 'generating',
  localModel = false,
): { label: string; clock: string; actions: boolean } | null {
  if (waitedMs < STREAM_STALL_CLOCK_MS) return null;
  const actions = waitedMs >= STREAM_STALL_ACTIONS_MS;
  const waiting = phase === 'prompt_processing' ? STREAM_LABEL_PROMPT_PROCESSING : STREAM_LABEL_WAITING_FOR_MODEL;
  const reading = localModel && phase === 'prompt_processing';
  return { label: actions && !reading ? STREAM_LABEL_NO_RESPONSE : waiting, clock: formatWaitClock(waitedMs), actions };
}

const LABEL_BY_PHASE: Record<
  'loading_model' | 'waiting_for_capacity' | 'prompt_processing' | 'generating' | 'thinking',
  string
> = {
  loading_model: STREAM_LABEL_LOADING_MODEL,
  waiting_for_capacity: STREAM_LABEL_WAITING_FOR_CAPACITY,
  prompt_processing: STREAM_LABEL_PROMPT_PROCESSING,
  generating: STREAM_LABEL_GENERATING,
  thinking: STREAM_LABEL_THINKING,
};

export interface StreamingStatusHandle {
  /** `label` replaces the phase's standard wording (a slot wait names its CLI). */
  setPhase(phase: StreamPhase, label?: string): void;
  /** Muted elapsed suffix while phase is `thinking`; pass null to clear. */
  setThinkingElapsed(ms: number | null): void;
  /** Runtime detail beside the label: prefill percent during `prompt_processing`, a token count while generating. */
  setRuntimeDetail(detail: string | null): void;
  /** The round runs on the user's own hardware, where reading a prompt can take minutes. */
  setLocalModel(local: boolean): void;
  dispose(): void;
}

/** A live reasoning disclosure owns the pending label until it settles. */
export function syncPendingStreamStatusVisibility(wrap: HTMLElement, status: Element): void {
  const thinking = wrap.querySelector(':scope > .thought-stage, :scope > .thoughts-panel-wrap--live');
  status.classList.toggle('hidden', Boolean(thinking));
}

/** Shared pending-state bubble for message delivery and response generation. */
export function createStreamStatusElement(text = STREAM_LABEL_GENERATING): HTMLDivElement {
  const statusEl = document.createElement('div');
  statusEl.className = 'stream-status stream-status--generating';
  statusEl.setAttribute('role', 'status');
  statusEl.setAttribute('aria-live', 'polite');
  statusEl.setAttribute('aria-busy', 'true');

  const labelEl = document.createElement('span');
  labelEl.className = 'stream-status__label';
  setActivityShimmerText(labelEl, text);

  const elapsedEl = document.createElement('span');
  elapsedEl.className = 'stream-status__elapsed';
  elapsedEl.hidden = true;
  elapsedEl.setAttribute('aria-hidden', 'true');

  const detailEl = document.createElement('span');
  detailEl.className = 'stream-status__detail';
  detailEl.hidden = true;
  detailEl.setAttribute('aria-hidden', 'true');

  statusEl.appendChild(labelEl);
  statusEl.appendChild(elapsedEl);
  statusEl.appendChild(detailEl);
  return statusEl;
}

/**
 * Inserts a status row after the assistant label; caller owns the parent `wrap`.
 */
export function attachStreamStatus(wrap: HTMLElement): StreamingStatusHandle {
  const existing = wrap.querySelector<HTMLDivElement>(':scope > .stream-status');
  const statusEl = existing ?? createStreamStatusElement();
  const labelEl = statusEl.querySelector<HTMLElement>('.stream-status__label')!;
  const elapsedEl = statusEl.querySelector<HTMLElement>('.stream-status__elapsed')!;
  const detailEl = statusEl.querySelector<HTMLElement>('.stream-status__detail')!;

  if (!existing) {
    const bubble = wrap.querySelector(':scope > .msg-bubble');
    const label = wrap.querySelector(':scope > .msg-label');
    if (bubble) {
      wrap.insertBefore(statusEl, bubble);
    } else if (label) {
      label.insertAdjacentElement('afterend', statusEl);
    } else {
      wrap.prepend(statusEl);
    }
  }

  let disposed = false;
  let currentPhase: StreamPhase = 'generating';
  /** When the row last showed progress while waiting for the first token. */
  let waitingSince = Date.now();
  let stallShown: ReturnType<typeof stallStatus> = null;
  let stallTimer: ReturnType<typeof setInterval> | undefined;
  let hasRuntimeDetail = false;
  let localModel = false;
  let actionsEl: HTMLElement | null = null;

  const clearStall = (): void => {
    if (stallShown) {
      stallShown = null;
      statusEl.classList.remove('stream-status--stalled');
      actionsEl?.remove();
      actionsEl = null;
      const text = LABEL_BY_PHASE[currentPhase as keyof typeof LABEL_BY_PHASE];
      if (text) setActivityShimmerText(labelEl, text, '', { transition: true });
      // The stall clock is not a thinking duration; don't let `thinking` re-show it.
      elapsedEl.textContent = '';
      elapsedEl.hidden = true;
    }
  };

  /** Any sign of life restarts the clock. */
  const noteProgress = (): void => {
    waitingSince = Date.now();
    clearStall();
  };

  const buildActions = (): HTMLElement => {
    const row = document.createElement('span');
    row.className = 'stream-status__actions';
    const stop = document.createElement('button');
    stop.type = 'button';
    stop.className = 'stream-status__action';
    stop.textContent = 'Stop';
    stop.addEventListener('click', () => {
      void import('../chat/stop-generation').then((m) => m.stopGeneration());
    });
    const switchModel = document.createElement('button');
    switchModel.type = 'button';
    switchModel.className = 'stream-status__action';
    switchModel.textContent = 'Switch model';
    switchModel.addEventListener('click', () => {
      void import('./composer-model-trigger').then((m) => m.openActiveChatModelSelect());
    });
    row.append(stop, switchModel);
    return row;
  };

  const tickStall = (): void => {
    if (disposed) return;
    const waitPhase = currentPhase === 'generating' || currentPhase === 'prompt_processing' ? currentPhase : null;
    if (!waitPhase || hasRuntimeDetail) { clearStall(); return; }
    const next = stallStatus(Date.now() - waitingSince, waitPhase, localModel);
    if (!next) return;
    if (!stallShown || stallShown.label !== next.label) {
      statusEl.classList.add('stream-status--stalled');
      // "Processing prompt…" only gains a clock; re-running its shimmer would flicker.
      if (labelEl.textContent !== next.label) setActivityShimmerText(labelEl, next.label, '', { transition: true });
    }
    elapsedEl.textContent = ` · ${next.clock}`;
    elapsedEl.hidden = false;
    if (next.actions && !actionsEl) {
      actionsEl = buildActions();
      statusEl.appendChild(actionsEl);
    }
    stallShown = next;
  };
  stallTimer = setInterval(tickStall, 1_000);
  // Tests run this under Node; a forgotten row must not keep the process alive.
  (stallTimer as { unref?: () => void }).unref?.();

  const syncElapsedVisibility = (): void => {
    const show =
      currentPhase === 'thinking' && (elapsedEl.textContent?.length ?? 0) > 0;
    elapsedEl.hidden = !show;
  };

  const setThinkingElapsed = (ms: number | null): void => {
    if (disposed) return;
    noteProgress();
    if (ms == null || ms <= 0) {
      elapsedEl.textContent = '';
      elapsedEl.hidden = true;
      return;
    }
    elapsedEl.textContent = ` ${formatThinkingDuration(ms)}`;
    syncElapsedVisibility();
  };

  const setRuntimeDetail = (detail: string | null): void => {
    if (disposed) return;
    const text = detail?.trim() ? ` ${detail.trim()}` : '';
    // A running tool or a token count is progress, not a stall.
    if (text !== (detailEl.textContent ?? '') || Boolean(text) !== hasRuntimeDetail) noteProgress();
    hasRuntimeDetail = Boolean(text);
    if (detailEl.textContent === text) {
      syncToolStartDetail(wrap, text);
      return;
    }
    detailEl.textContent = text;
    detailEl.hidden = !text;
    syncToolStartDetail(wrap, text);
  };

  const setPhase = (phase: StreamPhase, label?: string): void => {
    if (disposed) return;
    if (phase === currentPhase && phase === 'prose' && wrap.dataset.streamPhase === phase && detailEl.hidden && elapsedEl.hidden) return;
    if (phase !== currentPhase) noteProgress();
    currentPhase = phase;

    if (phase === 'prose' || phase === 'done') {
      clearStall();
      if (phase === 'done' && stallTimer) { clearInterval(stallTimer); stallTimer = undefined; }
      elapsedEl.textContent = '';
      elapsedEl.hidden = true;
      detailEl.textContent = '';
      detailEl.hidden = true;
      statusEl.classList.add('hidden');
      statusEl.setAttribute('aria-busy', 'false');
      wrap.dataset.streamPhase = phase;
      return;
    }

    syncPendingStreamStatusVisibility(wrap, statusEl);
    statusEl.setAttribute('aria-busy', 'true');
    const text = label?.trim() || LABEL_BY_PHASE[phase];
    if (labelEl.textContent !== text && !stallShown) {
      statusEl.classList.remove(
        'stream-status--loading-model',
        'stream-status--waiting-for-capacity',
        'stream-status--prompt-processing',
        'stream-status--generating',
        'stream-status--thinking',
      );
      statusEl.classList.add(`stream-status--${phase.replaceAll('_', '-')}`);
      setActivityShimmerText(labelEl, text, '', { transition: true });
    }
    if (wrap.dataset.streamPhase !== phase) wrap.dataset.streamPhase = phase;
    if (phase !== 'thinking') {
      // Live frames re-sync the same phase between clock ticks; hiding a shown
      // stall clock here made it flash on and off (MIN-1305). A real phase
      // change already cleared the stall through noteProgress above.
      if (!stallShown) elapsedEl.hidden = true;
    } else {
      syncElapsedVisibility();
    }
  };

  const dispose = (): void => {
    disposed = true;
    if (stallTimer) clearInterval(stallTimer);
    stallTimer = undefined;
    statusEl.remove();
    delete wrap.dataset.streamPhase;
  };

  setPhase('generating');
  return { setPhase, setThinkingElapsed, setRuntimeDetail, setLocalModel: (local) => { localModel = local; }, dispose };
}

/** Row parts needed to show an in-flight tool-call indicator beside streaming prose. */
export interface ToolStartIndicatorRow {
  wrap: HTMLElement;
  bubble: HTMLElement;
  cursor: HTMLElement;
  streamStatus: StreamingStatusHandle;
}

export interface ToolStartIndicatorHandle {
  show(toolName: string): void;
  dispose(): void;
}

/** Structural change: token and clock updates do not emit this event. */
export const TOOL_START_INDICATOR_CHANGED = 'minnow:tool-start-indicator-changed';

/** Name the call a live row is preparing, for the compact view's running line. */
export function syncLiveTool(wrap: HTMLElement, toolName: string | null | undefined): void {
  const name = toolName?.trim();
  if (!name) { if (wrap.dataset.liveTool) delete wrap.dataset.liveTool; }
  else if (wrap.dataset.liveTool !== name) wrap.dataset.liveTool = name;
}

/** Keep token detail on the tool-start row while stream-status is hidden. */
function syncToolStartDetail(wrap: HTMLElement, text: string): void {
  const detail = wrap.querySelector<HTMLElement>('.tool-start-indicator__detail');
  if (!detail) return;
  if (detail.textContent === text) return;
  detail.textContent = text;
  detail.hidden = !text;
}

/** Live activity fields that decide what a streaming row shows under its prose. */
export interface LiveProseActivity {
  phase?: string | null;
  currentTool?: string | null;
  toolProgress?: { stage?: string } | null;
}

/**
 * The step a live row names under its text. `null` while prose is being written
 * (the caret shows); `''` when the step is shown elsewhere (a running tool's own
 * card), so the caret hides with no label. A blinking caret reads as "writing",
 * so a model that goes back to thinking or starts a tool call after a sentence
 * must say so instead of leaving the caret.
 */
export function liveProseActivityLabel(live: LiveProseActivity): string | null {
  const tool = live.currentTool?.trim();
  if (tool) {
    const stage = live.toolProgress?.stage;
    return stage === 'pending' || stage === 'running' ? '' : `Calling ${humanizeToolName(tool)}…`;
  }
  if (live.phase === 'thinking') return 'Thinking…';
  return null;
}

/** Show `label` as the in-flight step under the bubble, or clear it. Any non-null label hides the caret. */
export function syncLiveProseActivity(
  row: Pick<ToolStartIndicatorRow, 'wrap' | 'bubble' | 'cursor'>,
  label: string | null,
): void {
  let indicator = row.wrap.querySelector<HTMLElement>(':scope > .tool-start-indicator--prose');
  row.cursor.style.display = label === null ? '' : 'none';
  const notifyStructure = () => {
    const view = row.wrap.ownerDocument.defaultView;
    if (view) row.wrap.dispatchEvent(new view.Event(TOOL_START_INDICATOR_CHANGED, { bubbles: true }));
  };
  if (!label) {
    if (indicator) { indicator.remove(); notifyStructure(); }
    return;
  }
  // The label is the row's status now; a pending "Generating…" above would repeat it.
  row.wrap.querySelector(':scope > .stream-status')?.classList.add('hidden');
  const created = !indicator;
  if (!indicator) {
    indicator = document.createElement('div');
    indicator.className = 'tool-start-indicator tool-start-indicator--prose';
    indicator.setAttribute('role', 'status');
    indicator.setAttribute('aria-live', 'polite');
    const spinner = document.createElement('span');
    spinner.className = 'tool-call-spinner';
    spinner.setAttribute('aria-hidden', 'true');
    const labelEl = document.createElement('span');
    labelEl.className = 'tool-start-indicator__label';
    const detailEl = document.createElement('span');
    detailEl.className = 'tool-start-indicator__detail';
    detailEl.hidden = true;
    detailEl.setAttribute('aria-hidden', 'true');
    indicator.append(spinner, labelEl, detailEl);
    row.bubble.insertAdjacentElement('afterend', indicator);
  }
  const labelEl = indicator.querySelector<HTMLElement>('.tool-start-indicator__label');
  if (labelEl && labelEl.textContent !== label) labelEl.textContent = label;
  syncToolStartDetail(row.wrap, row.wrap.querySelector('.stream-status__detail')?.textContent ?? '');
  if (created) notifyStructure();
}

/** Inline "Calling {tool}…" spinner shown while tool_calls JSON streams in (before finalized tool-call bubbles render). */
export function attachToolStartIndicator(row: ToolStartIndicatorRow): ToolStartIndicatorHandle {
  let indicatorEl: HTMLDivElement | null = null;
  let labelEl: HTMLSpanElement | null = null;
  let disposed = false;
  const notifyStructure = () => {
    const view = row.wrap.ownerDocument.defaultView;
    if (view) row.wrap.dispatchEvent(new view.Event(TOOL_START_INDICATOR_CHANGED, { bubbles: true }));
  };

  const show = (toolName: string): void => {
    if (disposed || !toolName.trim()) return;
    syncLiveTool(row.wrap, toolName);

    row.cursor.style.display = 'none';
    const statusEl = row.wrap.querySelector('.stream-status');
    statusEl?.classList.add('hidden');

    const created = !indicatorEl;
    if (!indicatorEl) {
      indicatorEl = document.createElement('div');
      indicatorEl.className = 'tool-start-indicator';
      indicatorEl.setAttribute('role', 'status');
      indicatorEl.setAttribute('aria-live', 'polite');

      const spinner = document.createElement('span');
      spinner.className = 'tool-call-spinner';
      spinner.setAttribute('aria-hidden', 'true');

      labelEl = document.createElement('span');
      labelEl.className = 'tool-start-indicator__label';

      const detailEl = document.createElement('span');
      detailEl.className = 'tool-start-indicator__detail';
      detailEl.hidden = true;
      detailEl.setAttribute('aria-hidden', 'true');

      indicatorEl.appendChild(spinner);
      indicatorEl.appendChild(labelEl);
      indicatorEl.appendChild(detailEl);
      row.bubble.insertAdjacentElement('afterend', indicatorEl);
    }

    if (labelEl) {
      labelEl.textContent = `Calling ${humanizeToolName(toolName)}…`;
    }
    const current = row.wrap.querySelector('.stream-status__detail')?.textContent ?? '';
    syncToolStartDetail(row.wrap, current);
    if (created) notifyStructure();
  };

  const dispose = (): void => {
    disposed = true;
    syncLiveTool(row.wrap, null);
    const hadIndicator = Boolean(indicatorEl);
    indicatorEl?.remove();
    indicatorEl = null;
    labelEl = null;
    if (hadIndicator) notifyStructure();
  };

  return { show, dispose };
}
