/**
 * Set or remove an attribute only when its value differs. Writing an equal value still
 * counts as a change: the browser invalidates styles for it, and rules such as a root
 * `:has()` can turn that into a restyle of the whole page.
 */
export function setAttributeIfChanged(element: Element, name: string, value: string | null): void {
  if (value === null) {
    if (element.hasAttribute(name)) element.removeAttribute(name);
  } else if (element.getAttribute(name) !== value) {
    element.setAttribute(name, value);
  }
}

/**
 * Keep the boolean attribute `name` on `element` while `test(element)` holds, re-checked on any
 * change inside it: children, text, `hidden` or `class`. Mutation callbacks run before the next
 * style pass, so CSS keyed off the attribute never paints stale.
 *
 * For CSS that would otherwise ask with `:has(:not(…))`, `:has(> *)` or a pseudo-class such as
 * `:empty` inside `:has()`. Any of those makes Chromium re-check `:has()` rules for every element
 * inserted anywhere in the page, which made a streaming reply restyle the page per token.
 */
export function observeFlag(element: Element, name: string, test: (element: Element) => boolean): () => void {
  const sync = () => setAttributeIfChanged(element, name, test(element) ? '' : null);
  sync();
  const Observer = element.ownerDocument.defaultView?.MutationObserver;
  if (!Observer) return () => {};
  const observer = new Observer(sync);
  observer.observe(element, {
    subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['hidden', 'class'],
  });
  return () => observer.disconnect();
}

/** CSS `:empty`: no element children and no text, comments aside. */
export function isEmptyElement(element: Element): boolean {
  for (const child of element.childNodes) {
    if (child.nodeType === 1) return false;
    if (child.nodeType === 3 && (child as Text).data !== '') return false;
  }
  return true;
}

/** Some child element is shown (has no `hidden` attribute). */
export const hasShownChild = (element: Element): boolean =>
  [...element.children].some(child => !child.hasAttribute('hidden'));
