import { markPreviewOccluder } from './preview-occlusion';
import { isDeveloperReleased } from '../os/app-registry';
import type { AppId } from '../os/types';
import { isTypingTarget } from './a11y/typing-target';
import { createIcon } from './icon';
import { getInputBindingStore, inputLabel } from './input-bindings';
import { formatChord, SHORTCUTS, shortcutKeys } from './shortcut-catalog';

export interface ShortcutDoc {
  keys: string;
  label: string;
  /** Group heading for the cheat sheet. */
  section?: string;
  /** Where the shortcut works, shown under the label. */
  where?: string;
  /** Omit from help when the app is not developer-released. */
  appId?: AppId;
}

/** Sheet rows, generated from the shared registry so the sheet, Settings and the manual agree. */
function registryDocs(): ShortcutDoc[] {
  return SHORTCUTS.map((def) => ({
    section: def.group,
    keys: shortcutKeys(def).map((chord) => formatChord(chord)).join(' / '),
    label: def.title,
    where: def.where,
  }));
}

const ALL_KEYBOARD_SHORTCUTS: ShortcutDoc[] = registryDocs();

/** Full shortcut catalog (includes release-gated apps). */
export const GLOBAL_KEYBOARD_SHORTCUTS: ShortcutDoc[] = ALL_KEYBOARD_SHORTCUTS;

/** Shortcuts shown in the `?` overlay — omits unreleased apps. */
export function getVisibleKeyboardShortcuts(): ShortcutDoc[] {
  const defaults = ALL_KEYBOARD_SHORTCUTS.filter((row) => !row.appId || isDeveloperReleased(row.appId));
  const overrides = typeof window === 'undefined' ? [] : getInputBindingStore().bindings;
  return [...overrides.map((row) => ({ section: 'Your bindings', keys: inputLabel(row.input), label: `Replaces ${inputLabel(row.target)} in its active context` })), ...defaults];
}

function keyboardHelpIntro(): string {
  return 'Customize inputs in Settings → General → Keyboard shortcuts. The list below documents defaults; your overrides appear first. Unmodified shortcuts are suppressed while typing unless enabled.';
}

let sheetOpen = false;
let previousFocus: HTMLElement | null = null;
let escapeHandler: ((event: KeyboardEvent) => void) | null = null;

/** Prefer the foreground app layer; fall back to the OS stage or document body. */
export function resolveKeyboardHelpMount(): HTMLElement {
  const activeLayer = document.querySelector<HTMLElement>('.mn-os-app-layer.is-active');
  if (activeLayer) return activeLayer;
  return document.getElementById('osStage') ?? document.body;
}

function trapFocus(event: KeyboardEvent): void {
  const panel = document.getElementById('shellKeyboardHelpPanel');
  if (!panel || panel.hidden) return;
  if (event.key !== 'Tab') return;
  const nodes = [...panel.querySelectorAll<HTMLElement>(
    'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])',
  )].filter((el) => !el.hasAttribute('disabled'));
  if (nodes.length === 0) return;
  const active = document.activeElement as HTMLElement;
  const index = nodes.indexOf(active);
  event.preventDefault();
  const next = event.shiftKey
    ? nodes[(index - 1 + nodes.length) % nodes.length]
    : nodes[(index + 1) % nodes.length];
  next.focus();
}

function closeKeyboardHelp(): void {
  if (!sheetOpen) return;
  sheetOpen = false;
  const backdrop = document.getElementById('shellKeyboardHelpBackdrop');
  const panel = document.getElementById('shellKeyboardHelpPanel');
  backdrop?.remove();
  panel?.remove();
  if (escapeHandler) {
    document.removeEventListener('keydown', escapeHandler, true);
    escapeHandler = null;
  }
  document.removeEventListener('keydown', trapFocus, true);
  previousFocus?.focus();
  previousFocus = null;
}

/** Split a shortcut string into chip groups (e.g. `Ctrl + K`, `Shift + Tab`). */
function renderKeyChips(keys: string): HTMLElement {
  const wrap = document.createElement('div');
  wrap.className = 'shell-keyboard-help__keys';

  const alternatives = keys.split(' / ');
  for (let altIndex = 0; altIndex < alternatives.length; altIndex += 1) {
    if (altIndex > 0) {
      const or = document.createElement('span');
      or.className = 'shell-keyboard-help__keys-or';
      or.textContent = '/';
      or.setAttribute('aria-hidden', 'true');
      wrap.appendChild(or);
    }

    // One combination stays on one line; only the alternatives may wrap.
    const chord = document.createElement('span');
    chord.className = 'shell-keyboard-help__chord';
    const parts = alternatives[altIndex].split(/\s*\+\s*/);
    for (let partIndex = 0; partIndex < parts.length; partIndex += 1) {
      if (partIndex > 0) {
        const plus = document.createElement('span');
        plus.className = 'shell-keyboard-help__keys-plus';
        plus.textContent = '+';
        plus.setAttribute('aria-hidden', 'true');
        chord.appendChild(plus);
      }
      const chip = document.createElement('kbd');
      chip.className = 'shell-keyboard-help__kbd';
      chip.textContent = parts[partIndex].trim();
      chord.appendChild(chip);
    }
    wrap.appendChild(chord);
  }

  return wrap;
}

/** Render grouped shortcut sections (each section owns its own definition list). */
function renderShortcutSections(shortcuts: ShortcutDoc[], graphite: boolean): DocumentFragment {
  const fragment = document.createDocumentFragment();
  const groups = new Map<string, ShortcutDoc[]>();

  for (const row of shortcuts) {
    const section = row.section ?? 'Other';
    const bucket = groups.get(section);
    if (bucket) bucket.push(row);
    else groups.set(section, [row]);
  }

  for (const [section, rows] of groups) {
    const group = document.createElement('section');
    group.className = 'shell-keyboard-help__group';

    const heading = document.createElement('h3');
    heading.className = 'shell-keyboard-help__section';
    heading.textContent = section;
    group.appendChild(heading);

    const list = document.createElement('dl');
    list.className = 'shell-keyboard-help__list';
    for (const row of rows) {
      const keys = document.createElement('dt');
      keys.appendChild(renderKeyChips(row.keys));
      const label = document.createElement('dd');
      label.textContent = row.label;
      if (row.where) {
        const where = document.createElement('span');
        where.className = 'shell-keyboard-help__where';
        where.textContent = row.where;
        label.append(where);
      }
      if (graphite) {
        const line = document.createElement('div');
        line.className = 'shell-keyboard-help__row';
        line.append(keys, label);
        list.append(line);
      } else list.append(keys, label);
    }
    group.appendChild(list);
    fragment.appendChild(group);
  }

  return fragment;
}

/** Open the global shortcuts overlay. */
export function showShellKeyboardHelp(): void {
  if (sheetOpen) {
    closeKeyboardHelp();
    return;
  }

  sheetOpen = true;
  previousFocus =
    document.activeElement instanceof HTMLElement ? document.activeElement : null;

  const graphite = document.documentElement.classList.contains('mn-graphite-workspace');
  const mount = graphite ? document.body : resolveKeyboardHelpMount();
  const scoped = mount !== document.body;

  const backdrop = document.createElement('div');
  backdrop.id = 'shellKeyboardHelpBackdrop';
  backdrop.className = 'shell-keyboard-help-backdrop';
  markPreviewOccluder(backdrop, 'dialog');
  if (scoped) backdrop.classList.add('is-scoped');
  backdrop.addEventListener('click', closeKeyboardHelp);

  const panel = document.createElement('div');
  panel.id = 'shellKeyboardHelpPanel';
  panel.className = 'shell-keyboard-help-sheet';
  if (graphite) panel.classList.add('shell-keyboard-help-sheet--graphite');
  markPreviewOccluder(panel, 'dialog');
  if (scoped) panel.classList.add('is-scoped');
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-modal', 'true');
  panel.setAttribute('aria-label', 'Keyboard shortcuts');
  panel.tabIndex = -1;

  const header = document.createElement('header');
  header.className = 'shell-keyboard-help__header';
  if (graphite) header.append(createIcon('keyboard', { size: 14 }));

  const title = document.createElement('h2');
  title.className = 'shell-keyboard-help__title';
  title.textContent = 'Keyboard shortcuts';
  header.appendChild(title);

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'shell-keyboard-help__close-icon';
  closeBtn.setAttribute('aria-label', 'Close keyboard shortcuts');
  closeBtn.append(createIcon('close', { size: 13 }));
  closeBtn.addEventListener('click', closeKeyboardHelp);
  header.appendChild(closeBtn);
  panel.appendChild(header);

  const intro = document.createElement('p');
  intro.className = 'shell-keyboard-help__intro';
  intro.textContent = keyboardHelpIntro();
  panel.appendChild(intro);

  const body = document.createElement('div');
  body.className = 'shell-keyboard-help__body';
  body.appendChild(renderShortcutSections(getVisibleKeyboardShortcuts(), graphite));
  panel.appendChild(body);

  const footer = document.createElement('footer');
  footer.className = 'shell-keyboard-help__footer';
  footer.innerHTML =
    'Press <kbd class="shell-keyboard-help__kbd shell-keyboard-help__kbd--inline">?</kbd> or <kbd class="shell-keyboard-help__kbd shell-keyboard-help__kbd--inline">Esc</kbd> to close';
  panel.appendChild(footer);

  escapeHandler = (event: KeyboardEvent) => {
    if (event.key === 'Escape' || event.key === '?') {
      event.preventDefault();
      closeKeyboardHelp();
    }
  };
  document.addEventListener('keydown', escapeHandler, true);
  document.addEventListener('keydown', trapFocus, true);

  mount.append(backdrop, panel);
  closeBtn.focus();
}

let helpBound = false;

/** Bind global `?` shortcut for the shortcuts overlay. */
export function initShellKeyboardHelp(): void {
  if (helpBound) return;
  helpBound = true;

  document.addEventListener('keydown', (event) => {
    if (event.defaultPrevented) return;
    if (event.key !== '?') return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (isTypingTarget(event.target)) return;
    event.preventDefault();
    showShellKeyboardHelp();
  });
}
