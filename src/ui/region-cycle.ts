/**
 * F6 / Shift+F6 move focus between the app's regions, as in VS Code and the
 * browsers: app rail → chat list → the open screen or transcript → editor
 * panels → bottom panel → composer. Each region remembers the control that
 * last had focus in it. A skip link at the top of the page jumps straight to
 * the open view's primary control.
 */

import { focusableWithin, focusViewEntry, isFocusTargetVisible } from './view-focus';

/** Regions in cycle order. A full-screen view (Settings, Automations, …) is its `<main>`. */
export const REGION_SELECTORS: readonly string[] = [
  '#osAppRail',
  '#chatSidebar',
  'main:not(#chatArea)',
  '#chatArea',
  '#surfaceSide',
  '#surfaceSplit',
  '#surfaceBottom',
  '.input-bar',
];

/**
 * Visible regions in cycle order. A region can sit inside another (the chat
 * list inside the app sidebar, the right editor group inside the side panel);
 * both are stops, and focus belongs to the innermost one.
 */
export function listRegions(doc: Document = document): HTMLElement[] {
  const regions: HTMLElement[] = [];
  for (const selector of REGION_SELECTORS) {
    for (const el of doc.querySelectorAll<HTMLElement>(selector)) {
      if (isFocusTargetVisible(el) && !regions.includes(el)) regions.push(el);
    }
  }
  return regions;
}

/** The innermost region holding `el`. */
export function regionOf(regions: readonly HTMLElement[], el: Element | null): HTMLElement | null {
  if (!el) return null;
  const containing = regions.filter((region) => region.contains(el));
  return containing.find((region) => !containing.some((other) => other !== region && region.contains(other))) ?? null;
}

/** The region `dir` steps away from the one holding `active`. */
export function nextRegion(regions: readonly HTMLElement[], active: Element | null, dir: 1 | -1): HTMLElement | null {
  if (regions.length === 0) return null;
  const holder = regionOf(regions, active);
  const current = holder ? regions.indexOf(holder) : -1;
  if (current < 0) return dir === 1 ? regions[0] : regions[regions.length - 1];
  return regions[(current + dir + regions.length) % regions.length];
}

const lastFocused = new WeakMap<HTMLElement, HTMLElement>();

/** Where focus lands in a region: where it last was, else the region's natural entry. */
export function regionEntry(region: HTMLElement): HTMLElement | null {
  const remembered = lastFocused.get(region);
  if (remembered && region.contains(remembered) && isFocusTargetVisible(remembered)) return remembered;
  const editor = [...region.querySelectorAll<HTMLElement>('.cm-content')].find(isFocusTargetVisible);
  if (editor) return editor;
  const terminal = region.querySelector<HTMLElement>('.xterm-helper-textarea');
  if (terminal && isFocusTargetVisible(region.querySelector('.xterm'))) return terminal;
  return focusableWithin(region);
}

/** Move focus into a region. A region with no control gets focus itself. */
export function focusRegion(region: HTMLElement): void {
  const entry = regionEntry(region);
  if (entry) {
    entry.focus({ preventScroll: true });
    return;
  }
  if (!region.hasAttribute('tabindex')) region.setAttribute('tabindex', '-1');
  region.focus({ preventScroll: true });
}

/** F6 or Shift+F6 with no other modifier. */
export function isRegionCycleKey(event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey'>): boolean {
  return event.key === 'F6' && !event.ctrlKey && !event.metaKey && !event.altKey;
}

/** The view the skip link jumps into: the open screen, or the Code shell. */
function currentView(doc: Document): HTMLElement | null {
  const screens = [...doc.querySelectorAll<HTMLElement>('main:not(#chatArea)')].filter(isFocusTargetVisible);
  if (screens.length > 0) return screens[0];
  return doc.getElementById('appBody');
}

function mountSkipLink(doc: Document): HTMLAnchorElement {
  const existing = doc.querySelector<HTMLAnchorElement>('.mn-skip-link');
  if (existing) return existing;
  const link = doc.createElement('a');
  link.className = 'mn-skip-link';
  link.href = '#';
  link.textContent = 'Skip to main content';
  link.addEventListener('click', (event) => {
    event.preventDefault();
    focusViewEntry(currentView(doc));
  });
  doc.body.prepend(link);
  return link;
}

/** Install F6 cycling, per-region focus memory and the skip link. Returns a disposer. */
export function installRegionCycling(doc: Document = document): () => void {
  const link = mountSkipLink(doc);
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.defaultPrevented || !isRegionCycleKey(event)) return;
    const target = nextRegion(listRegions(doc), doc.activeElement, event.shiftKey ? -1 : 1);
    if (!target) return;
    event.preventDefault();
    event.stopPropagation();
    focusRegion(target);
  };
  const onFocusIn = (event: FocusEvent) => {
    const el = event.target as HTMLElement | null;
    if (!el || typeof el.closest !== 'function') return;
    const region = regionOf(listRegions(doc), el);
    if (region && region !== el) lastFocused.set(region, el);
  };
  doc.addEventListener('keydown', onKeyDown, true);
  doc.addEventListener('focusin', onFocusIn);
  return () => {
    doc.removeEventListener('keydown', onKeyDown, true);
    doc.removeEventListener('focusin', onFocusIn);
    link.remove();
  };
}
