import { workspacePreviewPath } from '../ui/preview-load-url';

type CheckoutResolver = (leadId: string, childId: string) => string | undefined;
let resolveCheckout: CheckoutResolver | undefined;
export function setLeadImageResolver(resolver: CheckoutResolver): void {
  resolveCheckout = resolver;
}

export function leadScreenshot(href: string, alt?: string) {
  const target = leadImageTarget(href);
  if (!target) return;
  return { url: workspacePreviewPath(target.path, { workspaceRoot: target.workspaceRoot }),
    source: target.path, alt: alt || target.path };
}

/** Resolve only a watched child's raster image. A missing checkout must not fall back to Local. */
export function leadImageTarget(href: string) {
  const match = /^lead-images\/([\w-]+)\/([\w-]+)\/(.+\.(?:png|jpe?g|webp|gif|avif))$/i.exec(href);
  if (!match) return;
  const workspaceRoot = resolveCheckout?.(match[1], match[2]);
  if (!workspaceRoot) return;
  try {
    const path = decodeURIComponent(match[3]);
    if (/[\\:?#%\x00-\x1f]/.test(path) || path.split('/').some(part => !part || part === '.' || part === '..')) return;
    return { path, workspaceRoot };
  } catch { return; }
}
