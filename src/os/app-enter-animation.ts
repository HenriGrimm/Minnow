/**
 * The app enter animation (desktop → fullscreen app). Each layer holds at most
 * one `animationend` listener: replaying the animation, clearing it on a hide,
 * or an interrupted animation never leaves listeners piling up on a retained
 * layer. Under reduced motion the CSS turns the animation off, so no class or
 * listener is added at all (the `animationend` would never fire).
 */

export const APP_ENTER_CLASS = 'mn-os-app-enter';
const APP_ENTER_ANIMATION = 'mn-os-app-in';

const pending = new WeakMap<HTMLElement, (event: Event) => void>();

function prefersReducedMotion(el: HTMLElement): boolean {
  const doc = el.ownerDocument;
  if (doc.documentElement.hasAttribute('data-reduce-motion')) return true;
  const view = doc.defaultView;
  return Boolean(view?.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
}

/** Stop the enter animation on a layer and drop its listener. */
export function clearAppEnterAnimation(el: HTMLElement | null): void {
  if (!el) return;
  const listener = pending.get(el);
  if (listener) {
    el.removeEventListener('animationend', listener);
    el.removeEventListener('animationcancel', listener);
    pending.delete(el);
  }
  el.classList.remove(APP_ENTER_CLASS);
}

/** Play the enter animation once on a layer. */
export function markAppEnterAnimation(el: HTMLElement | null): void {
  if (!el) return;
  clearAppEnterAnimation(el);
  if (prefersReducedMotion(el)) return;
  const onEnd = (event: Event): void => {
    if (event.target !== el) return;
    const name = (event as AnimationEvent).animationName;
    if (name && name !== APP_ENTER_ANIMATION) return;
    clearAppEnterAnimation(el);
  };
  pending.set(el, onEnd);
  el.addEventListener('animationend', onEnd);
  el.addEventListener('animationcancel', onEnd);
  el.classList.add(APP_ENTER_CLASS);
}

/** Test hook: whether a layer still holds an enter listener. */
export function hasPendingAppEnterForTests(el: HTMLElement): boolean {
  return pending.has(el);
}
