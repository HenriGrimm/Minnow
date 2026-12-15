/**
 * Issue attachment images load through the app's authenticated `fetch` and are
 * shown from a `blob:` URL, so the session token never appears in an `<img>`
 * (copy image address, DOM serialization, server logs). An image carries its
 * token-free route URL in `data-mn-attachment-src`; `src` is filled in once the
 * bytes arrive. Only a URL naming the attachment route itself is ever fetched.
 */
import { canonicalIssueAttachmentSrc, isIssueAttachmentRouteUrl } from '../state/issue-attachments-api';

export const ATTACHMENT_SRC_ATTR = 'data-mn-attachment-src';

/** Object URLs kept for the session, newest last; the oldest are revoked past the cap. */
const MAX_CACHED_IMAGES = 64;
const objectUrls = new Map<string, Promise<string>>();
const requested = new WeakMap<HTMLImageElement, string>();
const watched = new WeakSet<Node>();

function loadObjectUrl(url: string): Promise<string> {
  const hit = objectUrls.get(url);
  if (hit) {
    objectUrls.delete(url);
    objectUrls.set(url, hit);
    return hit;
  }
  const pending = fetch(url, { cache: 'no-store' }).then(async (response) => {
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return URL.createObjectURL(await response.blob());
  });
  objectUrls.set(url, pending);
  // A failed load is tried again the next time the image is shown.
  pending.catch(() => {
    if (objectUrls.get(url) === pending) objectUrls.delete(url);
  });
  while (objectUrls.size > MAX_CACHED_IMAGES) {
    const [oldest, evicted] = objectUrls.entries().next().value as [string, Promise<string>];
    objectUrls.delete(oldest);
    void evicted.then((objectUrl) => URL.revokeObjectURL(objectUrl), () => undefined);
  }
  return pending;
}

/** Load one attachment image. Anything but the attachment route is left alone. */
export function hydrateAttachmentImage(img: HTMLImageElement): void {
  const raw = img.getAttribute(ATTACHMENT_SRC_ATTR) ?? '';
  if (!isIssueAttachmentRouteUrl(raw)) return;
  const url = canonicalIssueAttachmentSrc(raw);
  if (requested.get(img) === url) return;
  requested.set(img, url);
  void loadObjectUrl(url).then(
    (objectUrl) => {
      if (requested.get(img) === url) img.src = objectUrl;
    },
    () => {
      if (requested.get(img) !== url) return;
      requested.delete(img);
      img.classList.add('is-unavailable');
      if (!img.title) img.title = 'This attachment could not be loaded.';
    },
  );
}

/** Load every attachment image under `root`. */
export function hydrateAttachmentImages(root: ParentNode): void {
  root
    .querySelectorAll<HTMLImageElement>(`img[${ATTACHMENT_SRC_ATTR}]`)
    .forEach(hydrateAttachmentImage);
}

/**
 * Load the attachment images under `root` now and whenever its content is
 * replaced (an editor re-rendering a block, a new comment).
 */
export function watchAttachmentImages(root: HTMLElement): void {
  hydrateAttachmentImages(root);
  if (watched.has(root) || typeof MutationObserver === 'undefined') return;
  watched.add(root);
  new MutationObserver((records) => {
    for (const record of records) {
      record.addedNodes.forEach((node) => {
        if (node.nodeType !== 1) return;
        const element = node as Element;
        if (element.tagName === 'IMG') hydrateAttachmentImage(element as HTMLImageElement);
        else hydrateAttachmentImages(element);
      });
    }
  }).observe(root, { childList: true, subtree: true });
}

/** Test helper: forget loaded images. */
export function resetAttachmentImagesForTests(): void {
  objectUrls.clear();
}
