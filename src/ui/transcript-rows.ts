/**
 * First direct child of a transcript matching `selector`. `:scope > …` queries visit
 * every node of every reply, which costs whole frames in a long chat.
 */
export function transcriptRow<T extends HTMLElement = HTMLElement>(mount: Element, selector: string): T | null {
  for (let row = mount.firstElementChild; row; row = row.nextElementSibling) {
    if (row.matches(selector)) return row as T;
  }
  return null;
}
