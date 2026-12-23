import { workspacePreviewPath } from '../ui/preview-load-url';
import type { Chat } from '../types';

export function chatImageRoot(chat: Pick<Chat, 'worktreeRoot' | 'workspacePath' | 'worktreeEnabled' | 'worktreeSetupRequired' | 'workspacePreparation'>) {
  const root = chat.worktreeRoot?.trim();
  if (root) return root;
  if (chat.worktreeEnabled || chat.worktreeSetupRequired ||
      (chat.workspacePreparation && chat.workspacePreparation.status !== 'local')) return;
  return chat.workspacePath?.trim() || undefined;
}

type CheckoutResolver = (leadId: string, childId: string) => string | undefined;
let resolveCheckout: CheckoutResolver | undefined;
export function setLeadImageResolver(resolver: CheckoutResolver): void {
  resolveCheckout = resolver;
}

export function chatScreenshot(href: string, alt?: string, workspaceRoot?: string) {
  const target = href.startsWith('lead-images/') ? leadImageTarget(href)
    : rasterTarget(href.replace(/^\.\//, ''), workspaceRoot);
  if (!target) return;
  return { url: workspacePreviewPath(target.path, { workspaceRoot: target.workspaceRoot }),
    file: { path: target.path, root: target.workspaceRoot },
    source: target.path, alt: alt || target.path };
}

/** Resolve only a watched child's raster image. A missing checkout must not fall back to Local. */
export function leadImageTarget(href: string) {
  const match = /^lead-images\/([\w-]+)\/([\w-]+)\/(.+\.(?:png|jpe?g|webp|gif|avif))$/i.exec(href);
  if (!match) return;
  return rasterTarget(match[3], resolveCheckout?.(match[1], match[2]));
}

function rasterTarget(href: string, workspaceRoot?: string) {
  if (!workspaceRoot) return;
  try {
    const path = decodeURIComponent(href);
    if (!/\.(?:png|jpe?g|webp|gif|avif)$/i.test(path) || path !== path.trim() ||
        /[\\:?#%\x00-\x1f]/.test(path) || path.split('/').some(part => !part || part === '.' || part === '..')) return;
    return { path, workspaceRoot };
  } catch { return; }
}
