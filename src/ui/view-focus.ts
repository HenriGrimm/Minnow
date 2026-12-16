/**
 * Where keyboard focus lands after a view change (WCAG 2.4.3).
 *
 * Each view marks its primary control with `data-view-entry`: the composer in
 * Code, the list or section rail in a hub, the search field in Settings. A
 * container entry focuses its current item (`aria-current`, or the selector
 * in the attribute's value), else its first control. When nothing is marked,
 * focus goes to the view's first heading, then to the view itself.
 */

const FOCUSABLE = [
  'a[href]', 'button:not([disabled])', 'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])', 'textarea:not([disabled])', '[tabindex]:not([tabindex="-1"])',
  '[contenteditable="true"]',
].join(', ');

/** True when the element is rendered and not inside a hidden or inert subtree. */
export function isFocusTargetVisible(el: Element | null): el is HTMLElement {
  if (!el || !el.isConnected) return false;
  if (el.closest('[hidden], [inert], [aria-hidden="true"]')) return false;
  const check = (el as HTMLElement & { checkVisibility?: () => boolean }).checkVisibility;
  if (typeof check === 'function') return check.call(el);
  return true;
}

/** The control focus should land on inside `el`: the current item of a list, else its first control. */
export function focusableWithin(el: HTMLElement): HTMLElement | null {
  if (el.matches(FOCUSABLE) && isFocusTargetVisible(el)) return el;
  const current = el.querySelector<HTMLElement>('[aria-current]:not([aria-current="false"]), [aria-selected="true"]');
  if (current && isFocusTargetVisible(current)) {
    const control = current.matches(FOCUSABLE) ? current : current.querySelector<HTMLElement>(FOCUSABLE);
    if (control && isFocusTargetVisible(control)) return control;
  }
  for (const candidate of el.querySelectorAll<HTMLElement>(FOCUSABLE)) {
    if (isFocusTargetVisible(candidate)) return candidate;
  }
  return null;
}

/** Focus a non-interactive element without adding it to the Tab order. */
function focusStatic(el: HTMLElement): void {
  if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '-1');
  el.focus({ preventScroll: true });
}

/**
 * Move focus to the view's entry point. Returns false when the view is not
 * visible, so nothing moved.
 */
export function focusViewEntry(view: HTMLElement | null): boolean {
  if (!view || !isFocusTargetVisible(view)) return false;
  for (const entry of view.querySelectorAll<HTMLElement>('[data-view-entry]')) {
    if (!isFocusTargetVisible(entry)) continue;
    const preferred = entry.dataset.viewEntry ? entry.querySelector<HTMLElement>(entry.dataset.viewEntry) : null;
    const target = preferred && isFocusTargetVisible(preferred) ? preferred : focusableWithin(entry);
    if (target) {
      target.focus({ preventScroll: true });
      return true;
    }
  }
  const heading = [...view.querySelectorAll<HTMLElement>('h1, h2')].find(isFocusTargetVisible);
  focusStatic(heading ?? view);
  return true;
}

/**
 * After a view change, move focus only when it was lost (on the body, or on a
 * control that is now hidden) or still sits on the app rail button that
 * switched views. Focus the user put somewhere else stays there.
 */
export function shouldMoveFocusAfterViewChange(view: HTMLElement, doc: Document = document): boolean {
  const active = doc.activeElement;
  if (!active || active === doc.body || active === doc.documentElement) return true;
  if (view.contains(active)) return false;
  if (!isFocusTargetVisible(active)) return true;
  return Boolean(active.closest('#osAppRail'));
}

/** Focus the view's entry point after it has painted, when focus was lost or left on the rail. */
export function scheduleViewEntryFocus(view: HTMLElement | null): void {
  if (!view) return;
  const run = () => {
    if (shouldMoveFocusAfterViewChange(view)) focusViewEntry(view);
  };
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => requestAnimationFrame(run));
  else setTimeout(run, 0);
}
