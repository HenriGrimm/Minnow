import { setAttributeIfChanged } from './dom-write';

/**
 * `data-prompt` on `.composer-notices`: a question or tool approval waits in the row.
 *
 * Chat CSS used to ask this with `:has(… > :not([hidden]))`. A `:not()` inside any `:has()`
 * makes Chromium re-check `:has()` rules for every element inserted anywhere, so a streaming
 * reply restyled the page per token. The row travels between the Code column and shared chat
 * hosts, so the attributes live on the row itself.
 */
export function syncComposerNotices(notices: Element): void {
  const prompt = [...notices.children].some(child => !child.hasAttribute('hidden') && child.matches('.question-host, .tool-approval-host'));
  setAttributeIfChanged(notices, 'data-prompt', prompt ? '' : null);
}

/** Keep the attribute current. Mutation callbacks run before the next style pass, so nothing paints stale. */
export function observeComposerNotices(notices: Element | null): () => void {
  if (!notices) return () => {};
  syncComposerNotices(notices);
  const Observer = notices.ownerDocument.defaultView?.MutationObserver;
  if (!Observer) return () => {};
  const observer = new Observer(records => {
    if (records.some(record => record.target === notices || record.target.parentNode === notices)) syncComposerNotices(notices);
  });
  observer.observe(notices, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] });
  return () => observer.disconnect();
}
