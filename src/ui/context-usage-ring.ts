import {
  estimateAttachmentTokens,
  getContextBudget,
  type ContextBudget,
} from '../chat/context-usage';
import { readChatStreamText, subscribeChatStreamActivity } from '../chat/streaming-state';
import { TOKEN_ESTIMATE_TOOLTIP } from '../chat/prompts/token-estimate-core';
import { formatStatCount } from '../usage/format-stat-count';
import { createLeadingTrailingThrottle } from './leading-trailing-throttle';
import { getPendingAttachments } from '../attachments/store';
import { resolveEffectiveChatModelBinding } from './default-model';
import { getActiveChat, sessionState } from '../state/sessions';
import { getActiveComposerSurface } from './composer-surface';
import { fluidStagedTokens } from '../fluid/ui/hooks';
import {
  bindContextUsageBreakdownControls,
  closeContextUsageBreakdown,
  isContextUsageBreakdownOpen,
  syncContextUsageBreakdownIfOpen,
  toggleContextUsageBreakdown,
} from './context-usage-breakdown';
import {
  getActiveContextUsageSurface,
  getContextUsageRingButton,
  getContextUsageRingSvg,
  listContextUsageSurfaces,
  type ContextUsageSurface,
} from './context-usage-surface';

const COMPOSER_REFRESH_DEBOUNCE_MS = 450;
const STREAMING_CONTEXT_REFRESH_MS = 400;
/** Skip history re-tokenizing while the composer is being edited (macOS glyph lag). */
const COMPOSER_TYPING_QUIET_MS = 2000;

let lastComposerInputAt = 0;

let debounceTimer: ReturnType<typeof setTimeout> | null = null;
let inFlight: Promise<void> | null = null;
let lastBudget: ContextBudget | null = null;
/** Bumps on each refresh so slower async estimates cannot paint a prior chat. */
let refreshGeneration = 0;

const WARN_PERCENT = 85;

function readPendingComposerText(): string {
  return getActiveComposerSurface().inputEl?.value ?? '';
}

function formatCount(n: number): string {
  return formatStatCount(n).full || formatStatCount(n).display;
}

function formatUsedLabel(budget: ContextBudget): string {
  const count = formatCount(budget.used);
  return budget.isEstimate ? `~${count}` : count;
}

function formatTooltip(budget: ContextBudget): string {
  const lines: string[] = [budget.modelDisplayName];
  if (budget.limit != null) {
    lines.push(`Context: ${formatCount(budget.limit)} tokens`);
  } else {
    lines.push('Context limit unknown — compaction disabled');
  }
  lines.push(`${budget.isEstimate ? 'Context used (approx.)' : 'Context used'}: ${formatUsedLabel(budget)}`);
  if (budget.sessionUsage) {
    lines.push(`Session usage: ${formatCount(budget.sessionUsage.totalTokens)} tokens across ${budget.sessionUsage.completionCount} requests`);
  }
  if (budget.remaining != null) {
    const remaining = formatCount(budget.remaining);
    lines.push(
      budget.isEstimate
        ? `Remaining (approx.): ~${remaining}`
        : `Remaining: ${remaining}`,
    );
  }
  if (budget.compressAtTokens != null) {
    lines.push(
      budget.willCompress
        ? `Above the context threshold of ${formatCount(budget.compressAtTokens)} tokens`
        : `Context threshold ${formatCount(budget.compressAtTokens)} tokens`,
    );
  }
  if (budget.lastTurnPromptTokens != null) {
    const parts = [`prompt ${formatCount(budget.lastTurnPromptTokens)}`];
    if (budget.lastTurnCompletionTokens != null) {
      parts.push(`completion ${formatCount(budget.lastTurnCompletionTokens)}`);
    }
    if (budget.lastTurnTotalTokens != null) {
      parts.push(`total ${formatCount(budget.lastTurnTotalTokens)}`);
    }
    lines.push(`Last request: ${parts.join(', ')}`);
  }
  lines.push(TOKEN_ESTIMATE_TOOLTIP);
  return lines.join('\n');
}

function paintRingSurface(surface: ContextUsageSurface, budget: ContextBudget): void {
  const button = getContextUsageRingButton(surface);
  const svg = getContextUsageRingSvg(surface);
  if (!button || !svg) return;

  const percent = budget.percent ?? 0;
  // Warn before the enforcement ceiling, and never after it.
  const warn = budget.willCompress || (budget.percent != null && budget.percent >= WARN_PERCENT);
  button.classList.toggle('context-usage-ring--warn', warn);
  button.classList.toggle('context-usage-ring--unknown-limit', budget.limit == null);

  const track = svg.querySelector('.context-usage-ring__track') as SVGCircleElement | null;
  const fill = svg.querySelector('.context-usage-ring__fill') as SVGCircleElement | null;
  if (track && fill) {
    const radius = 10;
    const circumference = 2 * Math.PI * radius;
    const offset = circumference * (1 - Math.min(1, percent / 100));
    fill.style.strokeDasharray = `${circumference}`;
    fill.style.strokeDashoffset = String(offset);
  }

  svg.querySelector('.context-usage-ring__fill-code-map')?.remove();
  paintPercentLabel(button, budget.limit != null ? `${budget.isEstimate ? '~' : ''}${percent}%` : '');

  const usedLabel = formatUsedLabel(budget);
  const label =
    budget.limit != null
      ? `Context ${percent}% used, ${usedLabel} of ${formatCount(budget.limit)} tokens`
      : `Context ${usedLabel} tokens used, limit unknown`;
  button.setAttribute('aria-label', label);
  button.title = formatTooltip(budget);
}

/** The composer footer reads the ring as "38%"; unknown limits show the ring alone. */
function paintPercentLabel(button: HTMLElement, text: string): void {
  let el = button.querySelector<HTMLElement>('.context-usage-ring__pct');
  if (!el) {
    el = document.createElement('span');
    el.className = 'context-usage-ring__pct';
    el.setAttribute('aria-hidden', 'true');
    button.append(el);
  }
  if (el.textContent !== text) el.textContent = text;
}

function paintUnavailable(surface: ContextUsageSurface): void {
  const button = getContextUsageRingButton(surface);
  if (!button) return;
  paintPercentLabel(button, '');
  button.classList.remove('context-usage-ring--warn');
  button.setAttribute('aria-label', 'Context usage unavailable');
  button.title = 'Could not estimate context usage.';
}

function shouldApplyRefreshResult(generation: number, chatIdAtStart: string): boolean {
  if (generation !== refreshGeneration) return false;
  return sessionState?.activeId === chatIdAtStart;
}

async function runRefresh(generation: number): Promise<void> {
  if (!sessionState) return;
  const chat = getActiveChat();
  const chatIdAtStart = chat.id;
  try {
    const { selectValue } = resolveEffectiveChatModelBinding(chat);
    const modelId = selectValue || chat.modelId || '';
    const budget = await getContextBudget({
      chat,
      modelId,
      pendingComposerText: readPendingComposerText(),
      // Staged Fluid clips count as pending attachments at their card estimate.
      pendingAttachmentTokens: estimateAttachmentTokens(getPendingAttachments()) + fluidStagedTokens(chat.id),
      includeBreakdown: isContextUsageBreakdownOpen(),
    });
    if (!shouldApplyRefreshResult(generation, chatIdAtStart)) return;
    lastBudget = budget;
    // Every mounted ring tracks the one active chat, so paint them all — a
    // background surface must never keep a stale number to show on app switch.
    for (const surface of listContextUsageSurfaces()) {
      paintRingSurface(surface, budget);
    }
    syncContextUsageBreakdownIfOpen(budget);
  } catch {
    if (!shouldApplyRefreshResult(generation, chatIdAtStart)) return;
    for (const surface of listContextUsageSurfaces()) {
      paintUnavailable(surface);
    }
  }
}

/** Recompute context ring immediately. */
export function refreshContextUsageRing(): void {
  if (!sessionState) return;
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  const generation = ++refreshGeneration;
  inFlight = runRefresh(generation).finally(() => {
    inFlight = null;
  });
}

/** True when a composer keystroke landed recently enough to skip idle token work. */
function composerTypingIsHot(): boolean {
  return lastComposerInputAt > 0 && Date.now() - lastComposerInputAt < COMPOSER_TYPING_QUIET_MS;
}

function getActiveLiveUsage() {
  return sessionState?.activeId && readChatStreamText(sessionState.activeId)?.contextUsage;
}

// Defer expensive history estimates during typing. Live readings are cheap and
// must keep moving even if a follow-up is being drafted.
const streamThrottle = createLeadingTrailingThrottle({
  intervalMs: STREAMING_CONTEXT_REFRESH_MS,
  holdMs: () => (composerTypingIsHot() && !getActiveLiveUsage() ? COMPOSER_TYPING_QUIET_MS - (Date.now() - lastComposerInputAt) : 0),
  run: () => refreshContextUsageRing(),
});

/** Debounced refresh (tool toggles), or throttled while the transcript grows. */
export function scheduleContextUsageRefresh(options?: { duringStream?: boolean }): void {
  if (options?.duringStream) {
    streamThrottle.request();
    return;
  }
  if (composerTypingIsHot()) return;
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    if (composerTypingIsHot()) return;
    refreshContextUsageRing();
  }, COMPOSER_REFRESH_DEBOUNCE_MS);
}

function bindRingButton(surface: ContextUsageSurface): void {
  const button = getContextUsageRingButton(surface);
  if (!button || button.dataset.contextRingBound === '1') return;
  button.dataset.contextRingBound = '1';

  button.addEventListener('click', (event) => {
    event.stopPropagation();
    const active = getActiveContextUsageSurface();
    if (surface.ringId !== active.ringId) return;
    if (lastBudget) {
      toggleContextUsageBreakdown(lastBudget, surface);
      if (isContextUsageBreakdownOpen()) refreshContextUsageRing();
    } else {
      const generation = ++refreshGeneration;
      void runRefresh(generation).then(() => {
        if (lastBudget) {
          toggleContextUsageBreakdown(lastBudget, surface);
          if (isContextUsageBreakdownOpen()) refreshContextUsageRing();
        }
      });
    }
  });
}

/** Bind any context rings added after initial boot (e.g. desktop composer). */
export function bindContextUsageRings(): void {
  bindContextUsageBreakdownControls();
  for (const surface of listContextUsageSurfaces()) {
    bindRingButton(surface);
  }
}

let initialized = false;

/** Mount ring handlers and listeners (call once from initApp). */
export function initContextUsageRing(): void {
  if (initialized) return;
  initialized = true;

  bindContextUsageBreakdownControls();

  for (const surface of listContextUsageSurfaces()) {
    bindRingButton(surface);
  }

  let hadLiveUsage = false;
  subscribeChatStreamActivity(chatId => {
    if (chatId !== sessionState?.activeId) return;
    const live = Boolean(getActiveLiveUsage());
    if (live || hadLiveUsage) scheduleContextUsageRefresh({ duringStream: true });
    hadLiveUsage = live;
  });

  document.addEventListener('click', (event) => {
    if (!isContextUsageBreakdownOpen()) return;
    const target = event.target;
    if (!(target instanceof Node)) return;
    for (const surface of listContextUsageSurfaces()) {
      const button = getContextUsageRingButton(surface);
      const panel = document.getElementById(surface.breakdownId);
      if (button?.contains(target) || panel?.contains(target)) return;
    }
    closeContextUsageBreakdown();
  });

  for (const { inputId } of [
    { inputId: 'msgInput' },
    { inputId: 'chatAppInput' },
    { inputId: 'desktopInput' },
  ]) {
    document.getElementById(inputId)?.addEventListener('input', () => {
      lastComposerInputAt = Date.now();
      streamThrottle.request();
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = null;
      }
    });
  }

  const modelSelect = document.getElementById('modelSelect');
  modelSelect?.addEventListener('change', () => refreshContextUsageRing());
  // An Auto pool's window is known only once the task evaluator picks a model.
  window.addEventListener('minnow-router-assignment', () => refreshContextUsageRing());

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refreshContextUsageRing();
  });
}

/** Latest budget snapshot (tests / debug). */
export function getLastContextBudget(): ContextBudget | null {
  return lastBudget;
}

/** Reset module state between unit tests. */
export function resetContextUsageRingForTests(): void {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  streamThrottle.cancel();
  inFlight = null;
  lastBudget = null;
  refreshGeneration = 0;
  lastComposerInputAt = 0;
}
