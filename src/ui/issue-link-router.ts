/**
 * One click router for links inside issue text: comment bodies and the
 * description editor.
 *
 * Issue text renders in the page that holds the session token, and its links
 * come from users, agents, GitHub imports and MCP clients. Left to the browser,
 * an attachment link opened in a new window reached the system browser without
 * the token (a 401), a web link navigated the whole app away, and mention chips
 * in comments did nothing. Every activation now comes through here:
 *
 * - workspace file links (`data-file-href`, no href) open in Code, but only
 *   for an issue stored in the open workspace;
 * - attachment links download through the app's authenticated `fetch`;
 * - web and mail links open outside the app;
 * - `#KEY-12` and `@file:12` chips open the issue or the file.
 *
 * In the editor a plain click places the caret in a link, as it always did;
 * Ctrl/Cmd+click or a middle click opens it. File links and chips are atomic,
 * so a plain click opens those everywhere.
 */

import { issueFileLinkTarget, safeIssueLinkHref } from '../issues/markdown-inline';
import { isIssueInOpenWorkspace, issueFilePath } from '../issues/workspace-scope';
import { openMarkdownWorkspaceFile, type MarkdownLineRange } from '../markdown/links';
import {
  downloadIssueAttachmentFromRoute,
  isIssueAttachmentRouteUrl,
  issueAttachmentNameFromSrc,
} from '../state/issue-attachments-api';
import type { IssueCard } from '../types';
import { showToast } from './toast';

type IssueLocation = Pick<IssueCard, 'workspacePath'>;

export interface IssueLinkRoutingOptions {
  /** The issue whose text this is. Its workspace resolves relative file links. */
  issue: () => IssueLocation | null | undefined;
  /** The description editor: a plain click on a link edits it rather than opening it. */
  editable?: boolean;
}

interface IssueLinkOpeners {
  issue: (issueId: string) => void;
  url: (href: string) => void;
  download: (href: string) => Promise<void>;
}

const defaultOpeners: IssueLinkOpeners = {
  issue: (issueId) => {
    void import('./issues-detail').then((detail) => detail.openIssueDetail(issueId));
  },
  url: (href) => {
    if (window.minnow?.app?.openExternal) {
      void window.minnow.app.openExternal(href);
      return;
    }
    window.open(href, '_blank', 'noopener,noreferrer');
  },
  download: (href) => downloadIssueAttachmentFromRoute(href),
};

let openers = defaultOpeners;

/** Replace the side effects in unit tests; null restores the real ones. */
export function setIssueLinkOpenersForTests(next: Partial<IssueLinkOpeners> | null): void {
  openers = next ? { ...defaultOpeners, ...next } : defaultOpeners;
}

type Activation = 'plain' | 'modified' | 'middle';

function activationOf(event: MouseEvent): Activation | null {
  if (event.type === 'auxclick') return event.button === 1 ? 'middle' : null;
  if (event.button !== 0) return null;
  return event.ctrlKey || event.metaKey || event.shiftKey || event.altKey ? 'modified' : 'plain';
}

function isMacPlatform(): boolean {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform ?? '');
}

function folderName(path: string): string {
  return path.replace(/\\/g, '/').replace(/\/+$/, '').split('/').pop() || path;
}

function openWorkspaceFile(
  issue: IssueLocation | null | undefined,
  path: string,
  target: { lineRange?: MarkdownLineRange; headingId?: string },
): void {
  const where = issue?.workspacePath?.trim() ?? '';
  if (!issue || !where) {
    showToast(`Open a workspace to view ${path}.`, 'error');
    return;
  }
  if (!isIssueInOpenWorkspace(issue)) {
    showToast(`${path} is in ${folderName(where)}. Open that workspace to view it.`, 'error');
    return;
  }
  openMarkdownWorkspaceFile(issueFilePath(issue, path), target);
}

function openMention(chip: HTMLElement, issue: IssueLocation | null | undefined): void {
  if (chip.dataset.mention === 'issue') {
    const id = chip.dataset.issueId;
    if (id) openers.issue(id);
    return;
  }
  if (chip.dataset.mention === 'code') {
    const path = chip.dataset.path;
    if (!path) return;
    const startLine = Number(chip.dataset.startLine) || 0;
    const endLine = Number(chip.dataset.endLine) || startLine;
    openWorkspaceFile(issue, path, startLine > 0 ? { lineRange: { startLine, endLine: Math.max(startLine, endLine) } } : {});
  }
}

function openFileLink(link: Element, issue: IssueLocation | null | undefined): void {
  // Re-validated here: the attribute is ours, but the DOM is editable.
  const target = issueFileLinkTarget(link.getAttribute('data-file-href') ?? '');
  if (!target) return;
  openWorkspaceFile(issue, target.path, { lineRange: target.lineRange, headingId: target.headingId });
}

function openHref(href: string): void {
  if (isIssueAttachmentRouteUrl(href)) {
    void openers.download(href).catch((error: unknown) => {
      showToast(error instanceof Error ? error.message : 'Could not download attachment', 'error');
    });
    return;
  }
  const safe = safeIssueLinkHref(href);
  if (safe) openers.url(safe);
}

/** Wire `root` once; returns the unbind function. */
export function bindIssueLinkRouting(root: HTMLElement, options: IssueLinkRoutingOptions): () => void {
  const onMouse = (event: MouseEvent): void => {
    if (event.defaultPrevented) return;
    const kind = activationOf(event);
    if (!kind) return;
    const target = event.target as Element | null;
    if (!target || typeof target.closest !== 'function') return;
    const hit = target.closest('[data-mention], a[data-file-href], a[href]');
    if (!hit || !root.contains(hit)) return;

    if (hit.hasAttribute('data-mention') || hit.hasAttribute('data-file-href')) {
      event.preventDefault();
      event.stopPropagation();
      if (hit.hasAttribute('data-mention')) openMention(hit as HTMLElement, options.issue());
      else openFileLink(hit, options.issue());
      return;
    }
    // A plain click inside the editor places the caret, as in any text field.
    if (options.editable && kind === 'plain') return;
    event.preventDefault();
    event.stopPropagation();
    openHref(hit.getAttribute('href') ?? '');
  };

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.key !== 'Enter' || event.defaultPrevented) return;
    const target = event.target as Element | null;
    if (!target || typeof target.closest !== 'function') return;
    const link = target.closest('a[data-file-href]');
    if (!link || !root.contains(link)) return;
    event.preventDefault();
    openFileLink(link, options.issue());
  };

  // In the editor, say how to open a link, since a plain click only edits it.
  const onMouseOver = (event: MouseEvent): void => {
    const target = event.target as Element | null;
    const link = target && typeof target.closest === 'function' ? target.closest<HTMLAnchorElement>('a[href]') : null;
    if (!link || link.dataset.openHint || !root.contains(link)) return;
    const href = link.getAttribute('href') ?? '';
    const key = isMacPlatform() ? '⌘' : 'Ctrl';
    link.title = isIssueAttachmentRouteUrl(href)
      ? `${key}+click to download ${issueAttachmentNameFromSrc(href)}`
      : `${key}+click to open ${href}`;
    link.dataset.openHint = '1';
  };

  const drag = (event: DragEvent) => {
    if (!event.isTrusted || !(event.target instanceof Element)) return;
    const link = event.target.closest<HTMLElement>('[data-file-href], [data-mention="code"]');
    const issue = options.issue();
    if (!link || !issue || !isIssueInOpenWorkspace(issue)) return;
    const path = link.dataset.path || issueFileLinkTarget(link.dataset.fileHref ?? '')?.path;
    if (path) window.minnow?.window?.beginProjectDrag?.([issueFilePath(issue, path)], issue.workspacePath);
  };
  root.addEventListener('dragstart', drag);
  root.addEventListener('click', onMouse);
  root.addEventListener('auxclick', onMouse);
  root.addEventListener('keydown', onKeyDown);
  if (options.editable) root.addEventListener('mouseover', onMouseOver);
  return () => {
    root.removeEventListener('click', onMouse);
    root.removeEventListener('dragstart', drag);
    root.removeEventListener('auxclick', onMouse);
    root.removeEventListener('keydown', onKeyDown);
    root.removeEventListener('mouseover', onMouseOver);
  };
}
