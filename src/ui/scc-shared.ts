import { createIcon, iconHtml, type IconName } from './icon';
import { observeFlag } from './dom-write';
import type { CheckState, ForgeStatus } from '../state/forge-api';
import type { SharedFolderGuard } from './git-checkout-confirm';
import type { IssueWorkRequest } from '../state/git-api';

/** Everything a section needs from the shell. */
export interface SccContext {
  /** Effective git cwd (undefined → workspace root). */
  getCwd: () => string | undefined;
  /** Current checked-out branch, '' when detached or unknown. */
  getBranch: () => string;
  /** Repository identity shared by all of its checkouts in this workspace. */
  repoKey?: string;
  sharedCheckout?: () => SharedFolderGuard | undefined;
  chatWorktreeMerge?: () => { request: IssueWorkRequest; repoLabel: string; busy: boolean } | undefined;
  newThreadInCheckout?: (path: string, branch?: string) => Promise<void>;
  /** Re-read git state and repaint the shell chrome plus the active section. */
  refreshAll: () => Promise<void>;
  /** Repaint only the active section. */
  refreshSection: () => Promise<void>;
  /** Jump to another section (rail click, cross-links, palette). */
  goTo: (section: SccSectionId) => void;
  /** Publish a count or state marker onto the rail. */
  setBadge: (section: SccSectionId, badge: SccBadge | null) => void;
  /** Point the center at a worktree that already has a branch or PR checked out. */
  openWorktree?: (path: string) => Promise<void>;
}

/** One repository on a page that shows them all. */
export interface SccRepoTarget {
  id: string;
  label: string;
  /** Its root. Every Git call for this repository names it. */
  absPath: string;
  /** Other workspace folders inside this same repository. */
  sharedFolders: string[];
  /** The context a page for this repository alone would get. */
  ctx: SccContext;
}

/** What a page covering every repository needs from the shell. */
export interface SccAllContext {
  /** Read on every refresh: folders can be added, renamed or removed while the page is open. */
  repos: () => SccRepoTarget[];
  /** Workspace folders that can't be found right now. */
  missing: () => { id: string; name: string; path: string }[];
  setBadge: (section: SccSectionId, badge: SccBadge | null) => void;
  /** Show one repository instead of all of them. */
  showRepository: (id: string) => void;
}

export type SccSectionId =
  | 'changes'
  | 'history'
  | 'branches'
  | 'stashes'
  | 'worktrees'
  | 'pulls'
  | 'releases'
  | 'checks';

/** Rail badge: a count, or a state dot for things that are green/red. */
export type SccBadge =
  | { kind: 'count'; value: number }
  | { kind: 'state'; value: RunState };

/** Every section implements this; the shell owns mounting and teardown. */
export interface SccView {
  root: HTMLElement;
  refresh: () => Promise<void>;
  /** A cheaper refresh for the timer, when a page has one. */
  poll?: () => Promise<void>;
  destroy: () => void;
  /** Section-local keys. Return true when the key was handled. */
  onKey?: (event: KeyboardEvent) => boolean;
  /** Called when the section becomes visible. */
  activate?: () => void;
}

// ── DOM ──────────────────────────────────────────────────────────────────────

export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * A split list's footer. Source Control CSS hides it until something in it shows, keyed off
 * `data-shown`: `:has(:not([hidden]))` was re-checked for every element inserted anywhere.
 */
export function splitFoot(): HTMLDivElement {
  const foot = el('div', 'scc-split__foot');
  observeFlag(foot, 'data-shown', node => node.querySelector(':not([hidden])') !== null);
  return foot;
}

export type ButtonVariant = 'default' | 'primary' | 'ghost' | 'danger';

export function button(options: {
  label?: string;
  icon?: IconName;
  title?: string;
  variant?: ButtonVariant;
  onClick?: (event: MouseEvent) => void;
  className?: string;
}): HTMLButtonElement {
  const btn = el('button', 'scc-btn');
  btn.type = 'button';
  if (options.variant && options.variant !== 'default') {
    btn.classList.add(`scc-btn--${options.variant}`);
  }
  if (options.className) btn.classList.add(...options.className.split(' '));
  if (options.icon) {
    btn.appendChild(createIcon(options.icon, { className: 'scc-btn__icon', size: 15 }));
  }
  if (options.label) btn.appendChild(el('span', 'scc-btn__label', options.label));
  if (!options.label) {
    btn.classList.add('scc-btn--icon-only');
    btn.setAttribute('aria-label', options.title ?? '');
  }
  if (options.title) btn.title = options.title;
  if (options.onClick) btn.addEventListener('click', options.onClick);
  return btn;
}

// ── Page structure ───────────────────────────────────────────────────────────
//
// Every section is the same page: one bar (title, count, filters, actions),
// then a list, or a list beside a detail. Sections differ in content only.

export interface PageBar {
  root: HTMLElement;
  /** Count or status beside the title; set textContent. */
  count: HTMLElement;
  /** Filters, search, view switches: everything that changes what the list shows. */
  controls: HTMLElement;
  /** Commands: refresh, secondary actions, then the one primary action. */
  actions: HTMLElement;
}

export function pageBar(title: string, options?: {
  count?: string;
  controls?: HTMLElement[];
  actions?: HTMLElement[];
}): PageBar {
  const root = el('div', 'scc-bar');
  const heading = el('div', 'scc-bar__heading');
  const titleEl = el('h2', 'scc-bar__title', title);
  const count = el('span', 'scc-bar__count', options?.count ?? '');
  count.setAttribute('role', 'status');
  heading.append(titleEl, count);
  const controls = el('div', 'scc-bar__controls');
  controls.append(...(options?.controls ?? []));
  const actions = el('div', 'scc-bar__actions');
  actions.append(...(options?.actions ?? []));
  root.append(heading, controls, actions);
  return { root, count, controls, actions };
}

/** Mutually exclusive view or filter switch. */
export function segmented<T extends string>(options: {
  label: string;
  items: readonly { value: T; label: string; title?: string }[];
  value: T;
  onChange: (value: T) => void;
}): { root: HTMLElement; setValue: (value: T) => void } {
  const root = el('div', 'scc-seg');
  root.setAttribute('role', 'group');
  root.setAttribute('aria-label', options.label);
  const buttons = options.items.map((item) => {
    const btn = el('button', 'scc-seg__item', item.label);
    btn.type = 'button';
    btn.dataset.value = item.value;
    if (item.title) btn.title = item.title;
    btn.addEventListener('click', () => {
      if (btn.getAttribute('aria-pressed') === 'true') return;
      setValue(item.value);
      options.onChange(item.value);
    });
    return btn;
  });
  function setValue(value: T): void {
    for (const btn of buttons) btn.setAttribute('aria-pressed', String(btn.dataset.value === value));
  }
  root.append(...buttons);
  setValue(options.value);
  return { root, setValue };
}

/** Search input with a leading glyph. */
export function searchBox(placeholder: string, label = placeholder): { root: HTMLElement; input: HTMLInputElement } {
  const root = el('label', 'scc-searchbox');
  const input = el('input', 'scc-searchbox__input');
  input.type = 'search';
  input.placeholder = placeholder;
  input.setAttribute('aria-label', label);
  root.append(createIcon('search', { className: 'scc-searchbox__icon', size: 14 }), input);
  return { root, input };
}

export type PillTone =
  | 'open' | 'draft' | 'merged' | 'closed'
  | 'success' | 'failure' | 'pending' | 'warning' | 'neutral';

/** State label with a leading dot: one vocabulary for PRs, runs, releases. */
export function statePill(label: string, tone: PillTone): HTMLElement {
  const pill = el('span', `scc-pill scc-pill--${tone}`);
  pill.append(el('span', 'scc-pill__dot'), el('span', 'scc-pill__label', label));
  return pill;
}

export function runStateTone(state: RunState): PillTone {
  return state === 'success' ? 'success'
    : state === 'failure' ? 'failure'
      : state === 'pending' ? 'pending'
        : 'neutral';
}

/**
 * Detail header shared by commits, pull requests, runs and releases:
 * a state line, the title, facts, then the actions for this one item.
 */
export function detailHead(options: {
  eyebrow?: (HTMLElement | string)[];
  title: string;
  facts?: (HTMLElement | string)[];
  actions?: HTMLElement;
  onBack?: () => void;
  backLabel?: string;
  titleClass?: string;
}): { root: HTMLElement; title: HTMLElement } {
  const root = el('header', 'scc-dhead');
  if (options.onBack) {
    const back = button({
      label: options.backLabel ?? 'Back',
      icon: 'chevronLeft',
      variant: 'ghost',
      className: 'scc-dhead__back',
      onClick: options.onBack,
    });
    root.appendChild(back);
  }
  if (options.eyebrow?.length) {
    const eyebrow = el('div', 'scc-dhead__eyebrow');
    for (const item of options.eyebrow) eyebrow.append(typeof item === 'string' ? el('span', undefined, item) : item);
    root.appendChild(eyebrow);
  }
  const title = el('h2', `scc-dhead__title${options.titleClass ? ` ${options.titleClass}` : ''}`, options.title);
  root.appendChild(title);
  if (options.facts?.length) {
    const facts = el('div', 'scc-dhead__facts');
    for (const item of options.facts) facts.append(typeof item === 'string' ? el('span', undefined, item) : item);
    root.appendChild(facts);
  }
  if (options.actions) {
    options.actions.classList.add('scc-dhead__actions');
    root.appendChild(options.actions);
  }
  return { root, title };
}

/** A titled section inside a detail: heading, one line of explanation, then content. */
export function section(title: string, options?: { description?: string; actions?: HTMLElement[]; count?: string }): {
  root: HTMLElement;
  body: HTMLElement;
} {
  const root = el('section', 'scc-section-block');
  const head = el('header', 'scc-section-block__head');
  const heading = el('div', 'scc-section');
  heading.appendChild(el('h3', 'scc-section__title', title));
  if (options?.count) heading.appendChild(el('span', 'scc-section__count', options.count));
  head.appendChild(heading);
  if (options?.actions?.length) {
    const actions = el('div', 'scc-section-block__actions');
    actions.append(...options.actions);
    head.appendChild(actions);
  }
  if (options?.description) head.appendChild(el('p', 'scc-section-block__desc', options.description));
  const body = el('div', 'scc-section-block__body');
  root.append(head, body);
  return { root, body };
}

/**
 * List beside detail. Narrow panes show one at a time: picking a row opens
 * the detail, and its Back button returns to the list.
 */
export function drillIn(split: HTMLElement): { open: () => void; close: () => void; isOpen: () => boolean } {
  split.classList.add('scc-split--drill');
  return {
    open: () => split.classList.add('is-detail-open'),
    close: () => {
      split.classList.remove('is-detail-open');
      split.querySelector<HTMLElement>('.scc-split__list [aria-pressed="true"], .scc-split__list .is-selected')?.focus();
    },
    isOpen: () => split.classList.contains('is-detail-open'),
  };
}

// ── Empty states ─────────────────────────────────────────────────────────────

export function emptyState(options: {
  icon?: IconName;
  title: string;
  body?: string;
  action?: HTMLElement;
}): HTMLElement {
  const wrap = el('div', 'scc-empty');
  if (options.icon) {
    wrap.appendChild(createIcon(options.icon, { className: 'scc-empty__icon', size: 26 }));
  }
  wrap.appendChild(el('p', 'scc-empty__title', options.title));
  if (options.body) wrap.appendChild(el('p', 'scc-empty__body', options.body));
  if (options.action) {
    const actions = el('div', 'scc-empty__actions');
    actions.appendChild(options.action);
    wrap.appendChild(actions);
  }
  return wrap;
}

/** Blocking explanation: why a whole section cannot work right now. */
export function forgeUnavailableCopy(status: ForgeStatus, feature: 'Pull requests' | 'CI' | 'Releases'): {
  title: string;
  body: string;
  hint?: string;
  link?: { label: string; href: string };
} {
  if (status.ok && !status.remoteUrl && status.host === 'none') {
    return { title: 'No remote configured', body: `Add a GitHub remote to use ${feature === 'CI' ? 'Actions' : feature.toLowerCase()} here.` };
  }
  const isGitHub = status.host === 'github' || status.host === 'github-enterprise';
  if (status.ok && isGitHub && !status.cliInstalled) {
    // The server names the install step for its own OS; a phone client is not the machine to install on.
    const install = status.installHint ?? { url: 'https://cli.github.com' };
    return {
      title: 'GitHub CLI not found',
      body: status.reason,
      ...(install.command ? { hint: install.command } : {}),
      ...(!install.command && install.url ? { link: { label: 'Install GitHub CLI', href: install.url } } : {}),
    };
  }
  const hint = status.ok && isGitHub && !status.authenticated && status.reason.includes('gh auth login')
    ? 'gh auth login' : undefined;
  return { title: `${feature} unavailable`, body: status.reason, hint };
}

/** Blocking explanation: why a whole section cannot work right now. */
export function unavailableState(options: {
  title: string;
  body: string;
  hint?: string;
  link?: { label: string; href: string };
  action?: HTMLElement;
}): HTMLElement {
  const wrap = el('div', 'scc-empty scc-empty--unavailable');
  wrap.appendChild(createIcon('gitBranch', { className: 'scc-empty__icon', size: 26 }));
  wrap.appendChild(el('p', 'scc-empty__title', options.title));
  wrap.appendChild(el('p', 'scc-empty__body', options.body));
  if (options.hint) wrap.appendChild(el('code', 'scc-empty__hint', options.hint));
  if (options.link) {
    const link = el('a', 'scc-empty__link', options.link.label) as HTMLAnchorElement;
    link.href = options.link.href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    wrap.appendChild(link);
  }
  if (options.action) {
    const actions = el('div', 'scc-empty__actions');
    actions.appendChild(options.action);
    wrap.appendChild(actions);
  }
  return wrap;
}

/** Skeleton rows — loading a list should not swap the layout for a spinner. */
export function skeletonRows(count = 6): HTMLElement {
  const wrap = el('div', 'scc-skeleton');
  wrap.setAttribute('aria-hidden', 'true');
  for (let i = 0; i < count; i++) {
    const row = el('div', 'scc-skeleton__row');
    row.style.setProperty('--scc-skeleton-w', `${88 - (i % 4) * 13}%`);
    wrap.appendChild(row);
  }
  return wrap;
}

export type RunState = CheckState | 'cancelled' | 'skipped';

// ── Run state ────────────────────────────────────────────────────────────────

const STATE_LABEL: Record<RunState, string> = {
  success: 'Passing',
  failure: 'Failing',
  pending: 'Running',
  cancelled: 'Cancelled',
  skipped: 'Skipped',
  none: 'No checks',
};

/** Status dot. */
export function stateDot(state: RunState, label?: string): HTMLElement {
  const dot = el('span', `scc-dot scc-dot--${state}`);
  dot.setAttribute('role', 'img');
  dot.setAttribute('aria-label', label ?? STATE_LABEL[state]);
  dot.title = label ?? STATE_LABEL[state];
  return dot;
}

export function stateLabel(state: RunState): string {
  return STATE_LABEL[state];
}

// ── Stats ────────────────────────────────────────────────────────────────────

/** Small mono chip: refs, shas, counts, labels. */
export function chip(text: string, variant?: string): HTMLElement {
  const node = el('span', 'scc-chip', text);
  if (variant) node.classList.add(`scc-chip--${variant}`);
  return node;
}

/** +12 −4 diff stat pair. Zero sides are omitted so the eye lands on the change. */
export function diffStat(additions: number, deletions: number): HTMLElement {
  const wrap = el('span', 'scc-diffstat');
  if (additions > 0) wrap.appendChild(el('span', 'scc-diffstat__add', `+${additions}`));
  if (deletions > 0) wrap.appendChild(el('span', 'scc-diffstat__del', `−${deletions}`));
  if (additions === 0 && deletions === 0) wrap.appendChild(el('span', 'scc-diffstat__none', '—'));
  return wrap;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// ── Time ─────────────────────────────────────────────────────────────────────

/**
 * Age that reads unambiguously next to a duration: "just now", "4 min ago",
 * "3 hr ago", "6 days ago", "2 wk ago", "5 mo ago", "1 yr ago".
 * Empty string for unparseable input.
 */
export function relativeTime(iso: string): string {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return '';
  const delta = Date.now() - ms;
  if (delta < MINUTE) return 'just now';
  if (delta < HOUR) return `${Math.floor(delta / MINUTE)} min ago`;
  if (delta < DAY) return `${Math.floor(delta / HOUR)} hr ago`;
  if (delta < 7 * DAY) {
    const days = Math.floor(delta / DAY);
    return days === 1 ? '1 day ago' : `${days} days ago`;
  }
  if (delta < 30 * DAY) return `${Math.floor(delta / (7 * DAY))} wk ago`;
  if (delta < 365 * DAY) return `${Math.floor(delta / (30 * DAY))} mo ago`;
  return `${Math.floor(delta / (365 * DAY))} yr ago`;
}

/** Elapsed time with a clock glyph, so it never reads as an age. */
export function durationLabel(text: string, className = ''): HTMLElement {
  const wrap = el('span', `scc-duration${className ? ` ${className}` : ''}`);
  wrap.append(createIcon('clock', { size: 12, className: 'scc-duration__icon' }), el('span', undefined, text));
  wrap.title = `Took ${text}`;
  return wrap;
}

/** Duration between two ISO stamps, as 1m 04s. */
export function duration(startIso: string, endIso: string): string {
  const start = Date.parse(startIso);
  const end = Date.parse(endIso) || Date.now();
  if (!Number.isFinite(start)) return '';
  const seconds = Math.max(0, Math.round((end - start) / 1000));
  if (seconds < 60) return `${seconds}s`;
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
}

// ── Paths ────────────────────────────────────────────────────────────────────

/** Split `src/ui/thing.ts` into a dimmable directory and a bright filename. */
export function pathParts(filePath: string): { dir: string; name: string } {
  const normalized = filePath.replace(/\\/g, '/');
  const index = normalized.lastIndexOf('/');
  if (index < 0) return { dir: '', name: normalized };
  return { dir: normalized.slice(0, index + 1), name: normalized.slice(index + 1) };
}

/** Two-line path cell: directory dimmed, filename in full contrast. */
export function pathLabel(filePath: string): HTMLElement {
  const { dir, name } = pathParts(filePath);
  const wrap = el('span', 'scc-path');
  wrap.title = filePath;
  if (dir) wrap.appendChild(el('span', 'scc-path__dir', dir));
  wrap.appendChild(el('span', 'scc-path__name', name));
  return wrap;
}

// ── Navigation ───────────────────────────────────────────────────────────────

/** Arrow-key roving selection over a list of rows. */
export function listNavigator(options: {
  getRows: () => HTMLElement[];
  onActivate?: (row: HTMLElement, index: number) => void;
}): (event: KeyboardEvent) => boolean {
  return (event: KeyboardEvent): boolean => {
    const rows = options.getRows();
    if (rows.length === 0) return false;

    const active = document.activeElement;
    const current = rows.findIndex((row) => row === active || row.contains(active));

    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const delta = event.key === 'ArrowDown' ? 1 : -1;
      const next = current < 0 ? 0 : Math.min(rows.length - 1, Math.max(0, current + delta));
      rows[next]?.focus();
      rows[next]?.scrollIntoView({ block: 'nearest' });
      return true;
    }

    if ((event.key === 'Enter' || event.key === ' ') && current >= 0 && options.onActivate) {
      event.preventDefault();
      options.onActivate(rows[current]!, current);
      return true;
    }

    return false;
  };
}

/** Inline error strip for a failed operation inside a pane. */
export function errorStrip(message: string, retry?: () => void): HTMLElement {
  const wrap = el('div', 'scc-error');
  wrap.setAttribute('role', 'alert');
  wrap.innerHTML = iconHtml('statusFail', { className: 'scc-error__icon' });
  wrap.appendChild(el('p', 'scc-error__message', message));
  if (retry) {
    wrap.appendChild(
      button({ label: 'Try again', variant: 'ghost', onClick: () => retry() }),
    );
  }
  return wrap;
}
