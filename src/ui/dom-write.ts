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
