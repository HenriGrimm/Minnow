type Highlighter = typeof import('./highlight-common').default;
let common: Highlighter | undefined;
let full: Highlighter | undefined;

function paint(registry: Highlighter, block: HTMLElement): void {
  if (!block.dataset.highlighted) registry.highlightElement(block);
}

/**
 * Load grammars on the first code block. Uncommon languages use the full registry.
 * Once loaded, blocks are coloured in the same task, so a repaint never shows plain code first.
 */
export async function highlightCodeElement(block: HTMLElement): Promise<void> {
  const language = /\blanguage-([\w-]+)\b/.exec(block.className)?.[1];
  try {
    common ??= (await import('./highlight-common')).default;
    if (!language || common.getLanguage(language)) { paint(common, block); return; }
  } catch { /* The full registry can also highlight common languages. */ }
  try {
    full ??= (await import('highlight.js')).default;
    paint(full, block);
  } catch { /* Keep the code readable when the highlighter is unavailable. */ }
}

/** Re-run highlight.js on fenced blocks so class-based colors match the active stylesheet. */
export function refreshHljsInDocument(): void {
  document.querySelectorAll('pre code.hljs').forEach((block) => {
    const el = block as HTMLElement;
    const plain = el.textContent ?? '';
    el.removeAttribute('data-highlighted');
    el.classList.remove('hljs');
    el.textContent = plain;
    void highlightCodeElement(el);
  });
}
