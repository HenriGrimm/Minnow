import { resolveChatMount } from './chat-mount';
import { splitThinkingSegments } from '../api/reasoning';
import { scanReasoningHeading } from '../api/reasoning-heading';
import { CLAUDE_CODE_CLI_ID, CODEX_CLI_ID } from '../models/runtime-ids.mjs';
import { formatThinkingDuration } from './thinking-duration';
import { setActivityShimmerText } from './activity-shimmer';
import { latestThoughtDetail } from './stream-status';
import {
  cancelAssistantBubbleRenderDebounce,
  flushAssistantBubbleRender,
  scheduleAssistantBubbleRender,
  setAssistantBubbleContent,
} from '../markdown/renderer';

/** Label shown on the live collapsed thinking row. */
const LIVE_THINKING_LABEL = 'Thinking…';

/** Optional hooks so the parent row can sync stream-status labels with reasoning. */
export interface ThoughtPhaseCallbacks {
  onThinkingStart?: () => void;
  onReasoningEnded?: () => void;
}

/** Controller for one user send: accumulates reasoning internally, shows a compact collapsed indicator by default, and reveals prose only when the user expands. */
export class ThoughtBubbleController {
  /** Segments finalized by `\n\n` or by `endReasoningPhase` / `flushOpen`. */
  private finalizedSegments: string[] = [];
  /** First segment of the current think; a live label never reaches back past it. */
  private thinkSegmentStart = 0;

  /** Current open reasoning fragment (no trailing `\n\n` yet). */
  private openBuffer = '';

  /** Assistant `.msg` row that owns the live stage (updates on new tool-loop bubbles). */
  private assistantWrap: HTMLElement;

  private stageEl: HTMLDivElement | null = null;

  private toggleBtn: HTMLButtonElement | null = null;

  private caretEl: HTMLSpanElement | null = null;

  private flowEl: HTMLDivElement | null = null;

  private flowTextEl: HTMLDivElement | null = null;

  /** User-expanded state for the live reasoning row (collapsed by default). */
  private expanded = false;

  /** Wall-clock reasoning duration shown on the live toggle when available. */
  private elapsedMs: number | null = null;

  private disposed = false;

  private phaseCallbacks: ThoughtPhaseCallbacks;

  private thinkingStartNotified = false;

  /** True after `endReasoningPhase` fires `onReasoningEnded` for the current stream. */
  private reasoningPhaseEnded = false;

  /** Anthropic thinking signature for the current reasoning block (tool-loop replay). */
  private anthropicThinkingSignature: string | null = null;

  /** Cached joined segment text; cleared when reasoning text changes. */
  private joinedDisplayCache: string | null = null;

  private summaryTimer: ReturnType<typeof setInterval> | null = null;

  private summaryStartedAt: number | null = null;

  /** Latest step title from finalized segments of the current reasoning phase. */
  private settledHeading: string | undefined;

  /** Whether finalized segments ended inside a fenced code block (titles there are code). */
  private headingInFence = false;

  /** Title shown beside "Thinking…"; empty when the reasoning has none. */
  private liveHeading = '';

  private readonly showLiveHeading: boolean;

  constructor(assistantWrap: HTMLElement, phaseCallbacks: ThoughtPhaseCallbacks = {}, private options: ThoughtsToggleOptions = {}) {
    this.showLiveHeading = options.providerId === CLAUDE_CODE_CLI_ID || options.providerId === CODEX_CLI_ID;
    this.assistantWrap = assistantWrap;
    this.phaseCallbacks = phaseCallbacks;
    this.expanded = options.expanded ?? false;
  }

  /** Reset phase callbacks for a new streaming shell in the same user send (e.g. after tools). */
  resetStreamPhaseHints(): void {
    this.thinkingStartNotified = false;
    this.reasoningPhaseEnded = false;
    this.anthropicThinkingSignature = null;
    this.options.reasoningFormat = undefined;
    this.summaryStartedAt = null;
  }

  setReasoningFormat(format: 'summary' | undefined): void {
    if (this.options.reasoningFormat === format) return;
    this.options.reasoningFormat = format;
    if (!this.stageEl) return;
    const expanded = this.expanded;
    this.teardownStage();
    this.expanded = expanded;
    this.ensureThinkingPanel();
    this.syncFlowContent();
  }

  getReasoningFormat(): 'summary' | undefined {
    return this.options.reasoningFormat;
  }

  /** Discard reasoning from a failed attempt before a router restarts it. */
  resetFailedResponse(): void {
    this.finalizedSegments = [];
    this.openBuffer = '';
    this.joinedDisplayCache = null;
    this.elapsedMs = null;
    this.resetHeading();
    this.teardownStage();
    this.resetStreamPhaseHints();
  }

  /** Point the controller at the active assistant row. */
  setAssistantWrap(wrap: HTMLElement): void {
    if (this.assistantWrap === wrap) return;
    const expanded = this.toggleBtn?.getAttribute('aria-expanded') === 'true'
      || this.assistantWrap.querySelector('.thoughts-toggle')?.getAttribute('aria-expanded') === 'true';
    this.teardownStage();
    this.assistantWrap = wrap;
    this.expanded = expanded;
    if (!this.getJoinedDisplayText()) return;
    if (this.reasoningPhaseEnded) {
      renderThoughtsToggle(wrap, this.getSegmentsNormalized(), { ...this.options, expanded, durationMs: this.elapsedMs ?? undefined });
    } else {
      this.ensureThinkingPanel();
      this.syncFlowContent();
    }
  }

  /** Update the muted elapsed suffix on the live collapsed row. */
  setThinkingElapsed(ms: number | null): void {
    if (this.disposed) return;
    this.elapsedMs = ms != null && ms > 0 ? ms : null;
    this.updateToggleLabel();
  }

  /**
   * Append full reasoning from a non-streaming completion (no live bubble replay).
   */
  ingestCompletedReasoning(text: string): void {
    if (this.disposed || !text.trim()) return;
    this.invalidateJoinedDisplayCache();
    const segs = splitThinkingSegments(text);
    if (segs.length > 0) {
      this.finalizedSegments.push(...segs);
    } else {
      this.finalizedSegments.push(text.trim());
    }
  }

  /** Append streamed reasoning characters; splits on `\n\n` into discrete thoughts. */
  appendReasoningDelta(delta: string): void {
    if (this.disposed || !delta) return;
    if (this.reasoningPhaseEnded) {
      const panel = this.assistantWrap.querySelector('.thoughts-panel-wrap');
      this.expanded = panel?.querySelector('.thoughts-toggle')?.getAttribute('aria-expanded') === 'true';
      panel?.remove();
      this.reasoningPhaseEnded = false;
      this.thinkingStartNotified = false;
      // A new think after tools or prose has its own steps; the old title is stale.
      this.resetHeading();
    }
    this.invalidateJoinedDisplayCache();
    if (!this.thinkingStartNotified) {
      this.thinkingStartNotified = true;
      this.phaseCallbacks.onThinkingStart?.();
    }

    this.openBuffer += delta;
    const parts = this.openBuffer.split(/\n\n+/);
    if (parts.length > 1) {
      const carry = parts.pop() ?? '';
      for (const part of parts) {
        const seg = part.trim();
        if (seg) {
          this.finalizedSegments.push(seg);
          this.settleHeading(seg);
        }
      }
      this.openBuffer = carry;
    }

    this.ensureThinkingPanel();
    this.syncLiveHeading();
    this.syncFlowContent();
  }

  /** Store Anthropic signature_delta for replay on later tool-loop turns. */
  appendReasoningSignature(signature: string): void {
    const trimmed = signature.trim();
    if (this.disposed || !trimmed) return;
    this.anthropicThinkingSignature = trimmed;
  }

  /** Signature captured during this assistant turn (if any). */
  getAnthropicThinkingSignature(): string | undefined {
    return this.anthropicThinkingSignature?.trim() || undefined;
  }

  /**
   * Call when the model leaves the reasoning channel (first prose, first tool-call
   * stream, or end of stream). Flushes the open fragment and settles the live
   * panel into a persisted Thoughts toggle immediately so thoughts do not vanish
   * during `tool_streaming` (the later round-end finalize is then a no-op).
   */
  endReasoningPhase(): void {
    if (this.disposed || this.reasoningPhaseEnded) return;
    this.reasoningPhaseEnded = true;
    const tail = this.openBuffer.trim();
    this.openBuffer = '';
    if (tail) {
      this.finalizedSegments.push(tail);
    }
    this.invalidateJoinedDisplayCache();
    // Keep the user's expand choice; teardown clears `expanded` with the live stage.
    const wasExpanded = this.expanded;
    const durationMs = this.elapsedMs;
    this.teardownStage();
    const segments = this.getSegmentsNormalized();
    if (segments.length > 0) {
      renderThoughtsToggle(this.assistantWrap, segments, {
        reasoningFormat: this.options.reasoningFormat,
        onExpandedChange: this.options.onExpandedChange,
        expanded: wasExpanded,
        durationMs: durationMs != null && durationMs > 0 ? durationMs : undefined,
      });
      syncThoughtsCaretPulse(thoughtsScopeFromEl(this.assistantWrap));
    }
    this.summaryStartedAt = null;
    this.phaseCallbacks.onReasoningEnded?.();
  }

  /** Drop timers and remove the live stage (abort / error / new send). */
  abort(): void {
    this.disposed = true;
    this.teardownStage();
  }

  /** Ordered segments joined for streaming overlays and context usage (cached). */
  getJoinedDisplayText(): string {
    if (this.joinedDisplayCache !== null) {
      return this.joinedDisplayCache;
    }
    this.joinedDisplayCache = this.getSegments().join('\n\n');
    return this.joinedDisplayCache;
  }

  /** Ordered segments for persistence (flushes open buffer first). */
  getSegments(): string[] {
    const tail = this.openBuffer.trim();
    const copy = [...this.finalizedSegments];
    if (tail) copy.push(tail);
    return copy;
  }

  /** Merge `getSegments()` into normalized paragraph segments for storage. */
  getSegmentsNormalized(): string[] {
    const raw = this.getJoinedDisplayText();
    return splitThinkingSegments(raw);
  }

  consumePersistedSegments(): string[] {
    const segments = this.getSegmentsNormalized();
    this.finalizedSegments = [];
    this.openBuffer = '';
    this.invalidateJoinedDisplayCache();
    this.teardownStage();
    this.thinkingStartNotified = false;
    this.reasoningPhaseEnded = false;
    this.expanded = false;
    this.elapsedMs = null;
    this.resetHeading();
    return segments;
  }

  /** Flush the latest expanded reasoning; collapsed reasoning has no DOM work queued. */
  flushPendingWork(): Promise<void> {
    if (this.flowTextEl) flushAssistantBubbleRender(this.flowTextEl);
    return Promise.resolve();
  }

  private invalidateJoinedDisplayCache(): void {
    this.joinedDisplayCache = null;
  }

  /** Each finalized segment is scanned once, so long thinks cost O(delta) per chunk. */
  private settleHeading(segment: string): void {
    if (!this.showLiveHeading) return;
    const scan = scanReasoningHeading(segment, this.headingInFence);
    this.headingInFence = scan.inFence;
    if (scan.heading) this.settledHeading = scan.heading;
  }

  private resetHeading(): void {
    this.thinkSegmentStart = this.finalizedSegments.length;
    this.settledHeading = undefined;
    this.headingInFence = false;
    this.liveHeading = '';
  }

  /**
   * Show the latest step title. Reasoning without titles (Claude's summaries:
   * "Still writing the map…") shows its newest finished paragraph instead, so a
   * long collapsed think still says what it is doing. Open text counts once it
   * ends a sentence, so token-by-token reasoning changes the label per sentence.
   */
  private syncLiveHeading(): void {
    if (!this.showLiveHeading) return;
    let heading = this.settledHeading ?? '';
    try {
      heading = scanReasoningHeading(this.openBuffer, this.headingInFence, true).heading ?? heading;
    } catch {
      // Titles are decoration; never let a parse problem touch the stream.
    }
    if (!heading) {
      // Only this think's paragraphs, never code, and without markdown marks.
      const open = this.openBuffer.trim();
      const candidates = [...this.finalizedSegments.slice(this.thinkSegmentStart)].reverse();
      if (/[.!?…:]["'”’)\]]?$/.test(open)) candidates.unshift(open);
      const prose = candidates.find(text => !text.includes('```') && !/^\s*(#|[-*+] |\d+\. |\||>)/.test(text));
      heading = latestThoughtDetail(prose?.replace(/[*_`]+/g, '')) ?? '';
    }
    if (heading === this.liveHeading) return;
    this.liveHeading = heading;
    this.updateToggleLabel();
  }

  private getDisplayText(): string {
    return this.getJoinedDisplayText();
  }

  private ensureThinkingPanel(): void {
    if (this.disposed) return;
    if (this.stageEl && !this.stageEl.isConnected) {
      if (this.flowTextEl) cancelAssistantBubbleRenderDebounce(this.flowTextEl);
      if (this.summaryTimer != null) clearInterval(this.summaryTimer);
      this.summaryTimer = null;
      this.stageEl = null;
      this.toggleBtn = null;
      this.caretEl = null;
      this.flowEl = null;
      this.flowTextEl = null;
    }

    if (!this.stageEl) {
      const stage = document.createElement('div');
      stage.className = 'thought-stage';

      const panelWrap = document.createElement('div');
      panelWrap.className = 'thoughts-panel-wrap thoughts-panel-wrap--live';
      if (this.options.reasoningFormat === 'summary') panelWrap.dataset.reasoningFormat = 'summary';

      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'thoughts-toggle thoughts-toggle--live';
      btn.setAttribute('aria-expanded', 'false');

      const labelSpan = document.createElement('span');
      labelSpan.className = 'thoughts-toggle__label';
      labelSpan.textContent = LIVE_THINKING_LABEL;

      const headingSpan = document.createElement('span');
      headingSpan.className = 'thoughts-toggle__heading';
      headingSpan.hidden = true;
      const headingText = document.createElement('span');
      headingText.className = 'thoughts-toggle__heading-text';
      const headingElapsed = document.createElement('span');
      headingElapsed.className = 'thoughts-toggle__heading-elapsed';
      headingSpan.append(headingText, headingElapsed);

      const caret = document.createElement('span');
      caret.className = 'thoughts-caret thoughts-caret--pulse';
      caret.setAttribute('aria-hidden', 'true');

      btn.appendChild(labelSpan);
      btn.appendChild(headingSpan);
      btn.appendChild(caret);

      const flow = document.createElement('div');
      flow.className = 'thoughts-flow';
      flow.hidden = true;
      flow.id = `thoughts-flow-live-${Math.random().toString(36).slice(2, 9)}`;
      btn.setAttribute('aria-controls', flow.id);

      const content = document.createElement('div');
      content.className = 'thoughts-content';
      flow.appendChild(content);

      btn.addEventListener('click', () => {
        this.expanded = !this.expanded;
        this.syncExpandedState();
        this.options.onExpandedChange?.(this.expanded);
      });

      panelWrap.appendChild(btn);
      panelWrap.appendChild(flow);
      stage.appendChild(panelWrap);

      if (this.options.reasoningFormat === 'summary') {
        const activity = document.createElement('div');
        activity.className = 'reasoning-summary-activity';
        activity.setAttribute('role', 'status');
        activity.setAttribute('aria-live', 'polite');
        activity.title = 'Reasoning summaries arrive intermittently while the model works.';
        const label = document.createElement('span');
        label.textContent = 'Working…';
        const elapsed = document.createElement('span');
        elapsed.className = 'reasoning-summary-activity__elapsed';
        elapsed.setAttribute('aria-hidden', 'true');
        activity.append(label, elapsed);
        stage.appendChild(activity);
        this.summaryStartedAt ??= performance.now();
        const updateElapsed = () => {
          elapsed.textContent = formatThinkingDuration(performance.now() - this.summaryStartedAt!);
        };
        updateElapsed();
        this.summaryTimer = setInterval(updateElapsed, 1000);
      }

      const label = this.assistantWrap.querySelector('.msg-label');
      const firstBubble = this.assistantWrap.querySelector('.msg-bubble');
      if (firstBubble && firstBubble.parentElement === this.assistantWrap) {
        this.assistantWrap.insertBefore(stage, firstBubble);
      } else if (label) {
        label.insertAdjacentElement('afterend', stage);
      } else {
        this.assistantWrap.prepend(stage);
      }

      this.stageEl = stage;
      this.toggleBtn = btn;
      this.caretEl = caret;
      this.flowEl = flow;
      this.flowTextEl = content;

      const streamStatus = this.assistantWrap.querySelector('.stream-status');
      streamStatus?.classList.add('hidden');

      this.updateToggleLabel();
      this.syncExpandedState();
    }
  }

  private syncExpandedState(): void {
    if (!this.toggleBtn || !this.flowEl || !this.caretEl) return;
    this.flowEl.hidden = !this.expanded;
    this.toggleBtn.setAttribute('aria-expanded', this.expanded ? 'true' : 'false');
    this.caretEl.classList.toggle('thoughts-caret--expanded', this.expanded);
    this.caretEl.classList.toggle('thoughts-caret--pulse', !this.expanded);
    syncThoughtsCaretPulse(thoughtsScopeFromEl(this.caretEl));
    if (this.expanded) {
      this.syncFlowContent();
    } else if (this.flowTextEl) {
      cancelAssistantBubbleRenderDebounce(this.flowTextEl);
    }
  }

  private syncFlowContent(): void {
    if (!this.expanded || !this.flowTextEl) return;
    scheduleAssistantBubbleRender(this.flowTextEl, this.getDisplayText(), null, {
      pinScroll: false,
      announce: false,
    });
  }

  private updateToggleLabel(): void {
    if (!this.toggleBtn) return;
    const labelEl = this.toggleBtn.querySelector('.thoughts-toggle__label');
    if (!labelEl) return;

    const heading = this.liveHeading;
    const elapsed = this.elapsedMs != null && this.elapsedMs > 0 ? formatThinkingDuration(this.elapsedMs) : '';
    if (this.options.reasoningFormat === 'summary') {
      setActivityShimmerText(labelEl, 'Reasoning summary');
    } else {
      // With a step title the duration trails it: "Thinking… Seed data 12s".
      setActivityShimmerText(labelEl, LIVE_THINKING_LABEL, heading || !elapsed ? '' : ` ${elapsed}`);
    }
    const headingEl = this.toggleBtn.querySelector<HTMLElement>('.thoughts-toggle__heading');
    const titleEl = headingEl?.querySelector('.thoughts-toggle__heading-text');
    const timeEl = headingEl?.querySelector('.thoughts-toggle__heading-elapsed');
    if (headingEl && titleEl && timeEl) {
      headingEl.hidden = !heading;
      // Touch only what changed: the elapsed tick must not look like a new title to observers.
      if (titleEl.textContent !== heading) {
        titleEl.textContent = heading;
        if (heading) headingEl.title = heading;
        else headingEl.removeAttribute('title');
      }
      const suffix = heading && elapsed && this.options.reasoningFormat !== 'summary' ? ` ${elapsed}` : '';
      if (timeEl.textContent !== suffix) timeEl.textContent = suffix;
    }
    const base = this.expanded ? 'Hide reasoning' : 'Show reasoning';
    this.toggleBtn.setAttribute('aria-label', heading ? `${base}: ${heading}` : base);
  }

  private teardownStage(): void {
    if (this.flowTextEl) cancelAssistantBubbleRenderDebounce(this.flowTextEl);
    if (this.summaryTimer != null) clearInterval(this.summaryTimer);
    this.summaryTimer = null;
    if (this.stageEl) {
      this.stageEl.remove();
      this.stageEl = null;
    }
    this.toggleBtn = null;
    this.caretEl = null;
    this.flowEl = null;
    this.flowTextEl = null;
    this.expanded = false;
  }
}

/** Resolve the mount that holds the `.msg` rows owning `el` (the element whose children are the message rows). */
export function thoughtsScopeFromEl(el: HTMLElement): HTMLElement | null {
  return el.closest('.msg')?.parentElement ?? null;
}

/** Enforce the single-pulse invariant: at most one `.thoughts-caret` animates — always the most recent in DOM order (the live "Thinking…" stage while reasoning is active, otherwise the newest settled "Thought for" toggle). */
export function syncThoughtsCaretPulse(scope: HTMLElement | null): void {
  const root = scope ?? resolveChatMount();
  if (!root) return;
  const carets = Array.from(root.querySelectorAll('.thoughts-caret'));
  for (const caret of carets) {
    caret.classList.remove('thoughts-caret--pulse');
  }
  const last = carets[carets.length - 1];
  if (last && !last.closest('[data-reasoning-format="summary"]') && !last.classList.contains('thoughts-caret--expanded')) {
    last.classList.add('thoughts-caret--pulse');
  }
}

/** Renders the "Thoughts" control and expandable flow above the assistant bubble. */
export interface ThoughtsToggleOptions {
  providerId?: string;
  reasoningFormat?: 'summary';
  expanded?: boolean;
  durationMs?: number;
  /** Whether the collapsed caret pulses. */
  pulse?: boolean;
  /** Override the collapsed toggle label (e.g. live "Thinking…"). */
  label?: string;
  /** Fired when the user expands or collapses the toggle. */
  onExpandedChange?: (expanded: boolean) => void;
}

const settledThoughtMarkdown = new WeakMap<HTMLElement, string>();

function renderSettledThoughts(flow: HTMLElement): void {
  const content = flow.querySelector<HTMLElement>('.thoughts-content');
  if (content) {
    setAssistantBubbleContent(content, settledThoughtMarkdown.get(flow) ?? '', {
      streaming: flow.parentElement?.classList.contains('thoughts-panel-wrap--live') ?? false,
    });
  }
}

export function renderThoughtsToggle(
  wrap: HTMLElement,
  segments: string[],
  opts: ThoughtsToggleOptions | boolean = {},
): void {
  const resolved = typeof opts === 'boolean' ? { expanded: opts } : opts;
  const expanded = resolved.expanded ?? false;
  const normalized = splitThinkingSegments(segments.join('\n\n'));
  const list = normalized.length > 0 ? normalized : segments.filter((s) => s.trim());
  if (list.length === 0) return;
  if (wrap.querySelector('.thoughts-panel-wrap')) return;

  const panelWrap = document.createElement('div');
  panelWrap.className = 'thoughts-panel-wrap';
  if (resolved.reasoningFormat === 'summary') {
    panelWrap.dataset.reasoningFormat = 'summary';
    panelWrap.title = 'A summary of the model’s reasoning, rather than its full internal thoughts.';
  }
  if (resolved.pulse === true) {
    panelWrap.classList.add('thoughts-panel-wrap--live');
  }

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'thoughts-toggle';
  btn.setAttribute('aria-expanded', expanded ? 'true' : 'false');

  const labelSpan = document.createElement('span');
  labelSpan.className = 'thoughts-toggle__label';

  const durationMs = resolved.durationMs;
  const customLabel = typeof resolved.label === 'string' ? resolved.label.trim() : '';
  if (resolved.reasoningFormat === 'summary') {
    labelSpan.textContent = 'Reasoning summary';
    btn.setAttribute('aria-label', expanded ? 'Hide reasoning summary' : 'Show reasoning summary');
  } else if (customLabel) {
    labelSpan.textContent = customLabel;
    btn.setAttribute('aria-label', expanded ? 'Hide reasoning' : customLabel);
  } else if (durationMs != null && durationMs > 0) {
    const label = `Thought for ${formatThinkingDuration(durationMs)}`;
    labelSpan.textContent = label;
    btn.setAttribute('aria-label', expanded ? 'Hide reasoning' : label);
  } else {
    labelSpan.textContent = 'Thoughts';
    btn.setAttribute('aria-label', expanded ? 'Hide reasoning' : 'Show model reasoning thoughts');
  }
  if (resolved.pulse === true) {
    setActivityShimmerText(labelSpan, labelSpan.textContent ?? LIVE_THINKING_LABEL);
  }

  const caret = document.createElement('span');
  caret.className = 'thoughts-caret';
  if (expanded) {
    caret.classList.add('thoughts-caret--expanded');
  } else if (resolved.pulse === true && resolved.reasoningFormat !== 'summary') {
    caret.classList.add('thoughts-caret--pulse');
  }
  caret.setAttribute('aria-hidden', 'true');

  btn.appendChild(labelSpan);
  btn.appendChild(caret);

  const flow = document.createElement('div');
  flow.className = 'thoughts-flow';
  flow.id = `thoughts-flow-${Math.random().toString(36).slice(2, 9)}`;
  flow.hidden = !expanded;
  btn.setAttribute('aria-controls', flow.id);

  const content = document.createElement('div');
  content.className = 'thoughts-content';
  flow.appendChild(content);
  settledThoughtMarkdown.set(flow, list.join('\n\n'));

  btn.addEventListener('click', () => {
    const nowExpanded = Boolean(flow.hidden);
    flow.hidden = !nowExpanded;
    if (nowExpanded) renderSettledThoughts(flow);
    btn.setAttribute('aria-expanded', nowExpanded ? 'true' : 'false');
    caret.classList.toggle('thoughts-caret--expanded', nowExpanded);
    syncThoughtsCaretPulse(thoughtsScopeFromEl(caret));
    const currentLabel = labelSpan.textContent ?? 'Thoughts';
    btn.setAttribute(
      'aria-label',
      nowExpanded ? 'Hide reasoning' : currentLabel,
    );
    resolved.onExpandedChange?.(nowExpanded);
  });

  panelWrap.appendChild(btn);
  panelWrap.appendChild(flow);
  if (expanded) renderSettledThoughts(flow);

  const bubble = wrap.querySelector('.msg-bubble');
  if (bubble) {
    wrap.insertBefore(panelWrap, bubble);
  } else {
    wrap.appendChild(panelWrap);
  }
}

/**
 * Rewrite the prose inside an existing Thoughts toggle without remounting it.
 *
 * Live thinking grows in place; replacing the toggle would restart the caret
 * pulse and drop the user's expanded/collapsed choice.
 */
export function updateThoughtsToggleSegments(
  wrap: HTMLElement,
  segments: string[],
): void {
  const flow = wrap.querySelector('.thoughts-flow');
  if (!(flow instanceof HTMLElement)) return;
  const normalized = splitThinkingSegments(segments.join('\n\n'));
  const list = normalized.length > 0 ? normalized : segments.filter((s) => s.trim());
  if (list.length === 0) return;

  const markdown = list.join('\n\n');
  if (settledThoughtMarkdown.get(flow) === markdown) return;
  settledThoughtMarkdown.set(flow, markdown);
  if (!flow.hidden) renderSettledThoughts(flow);
}
