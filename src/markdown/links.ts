/**
 * Keep markdown <a href> from navigating the SPA.
 *
 * Hash links like `#overview` would replace `#/app/code/…` and remount the
 * shell. Relative files like `foo.md` would load Vite's index.html and fully
 * reload. This module classifies hrefs, stamps GitHub-style heading ids, and
 * intercepts clicks in capture phase.
 */

import { folderForPath, folderTreeKey, getAddedWorkspaceFolders, toWorkspaceFilePath } from '../state/workspace-folders';
import { isMarkdownFilePath } from '../ui/file-markdown-path';
import { chatIdFromLink } from '../state/chat-relationships';
import { chatScreenshot } from './lead-images';
import { chatIdFromHref, decorateChatReference } from '../ui/chat-reference-chip';
import { issueIdFromHref, issueLink } from '../ui/issue-mention-link';
import { relativeWorkspacePath } from '../lib/normalize-workspace-path';

const HTTP_URL_RE = /^https?:\/\//i;

/** Surfaces whose anchors must not escape to the browser chrome. */
const MARKDOWN_LINK_ROOT_SELECTOR = [
  '.msg-bubble',
  '.thoughts-content',
  '.file-viewer-markdown-preview',
  '.product-wiki-markdown',
  '.brain-markdown',
].join(', ');

/** In-app hashes the OS router / Brain wiki already own — do not steal them. */
const IN_APP_HASH_RE = /^(#\/|#brain-wiki\/)/u;

const DANGEROUS_SCHEME_RE = /^(javascript|data|vbscript|file):/iu;

const LINE_FRAGMENT_RE = /^L(\d+)(?:-L?(\d+))?$/iu;

/** A whole inline-code file reference, optionally followed by source line numbers. */
const FILE_REFERENCE_RE = /^((?:[a-zA-Z]:[\\/]|\.{1,2}[\\/]|[\\/])?(?:[\p{L}\p{N}_@.()+ -]+[\\/])*[\p{L}\p{N}_.()+ -]+\.(?:[a-zA-Z][\w-]*|7[zZ]))(?::(\d+)(?:-(\d+))?|#L(\d+)(?:-L?(\d+))?)?$/u;

const WINDOWS_ABSOLUTE_PATH_RE = /^[a-zA-Z]:[\\/]/;

export function inlineFileReferenceHref(text: string): string | null {
  const match = FILE_REFERENCE_RE.exec(text.trim());
  if (!match) return null;
  const path = match[1]!.replace(/\\/g, '/');
  // Allow installer names and nested folders with spaces, not inline shell commands.
  if (path.split('/')[0]!.includes(' ') && !/^[^/]+\.(?:exe|msi|msix|dmg|pkg|zip|7z|pdf|docx?|xlsx?)$/i.test(path)) return null;
  const start = match[2] ?? match[4];
  const end = match[3] ?? match[5];
  if (!start) return path;
  if (!Number.isSafeInteger(Number(start)) || Number(start) < 1) return null;
  if (end && (!Number.isSafeInteger(Number(end)) || Number(end) < Number(start))) return null;
  return `${path}#L${start}${end ? `-L${end}` : ''}`;
}

/** Keep local path syntax as a relative URL so sanitization need not allow new schemes. */
export function normalizeMarkedFileHref(href: string): string {
  const path = inlineFileReferenceHref(href) ?? href;
  return WINDOWS_ABSOLUTE_PATH_RE.test(path) ? '/' + path.replace(/\\/g, '/') : path;
}

const MAIL_OR_TEL_RE = /^(mailto|tel):/iu;

export type MarkdownLineRange = { startLine: number; endLine: number };

let routingBound = false;
let chatFilenameLookup: AbortController | undefined;

const markdownWorkspaces = new WeakMap<Element, string>();

/** Bind a rendered surface to its checkout, independently of the file tree. */
export function bindMarkdownWorkspace(surface: Element, workspaceRoot?: string): void {
  if (workspaceRoot) markdownWorkspaces.set(surface, workspaceRoot);
  else markdownWorkspaces.delete(surface);
}

export function markdownWorkspaceFor(root: Element): string | undefined {
  for (let node: Element | null = root; node; node = node.parentElement) {
    const workspace = markdownWorkspaces.get(node);
    if (workspace) return workspace;
  }
  return undefined;
}

/** Heading fragment to scroll after the target markdown file mounts. */
let pendingHeadingScroll: { path: string; headingId: string } | null = null;

/** Test seam so click tests do not load the file viewer module. */
let workspaceOpenerForTests:
  | ((
      path: string,
      headingId?: string,
      lineRange?: MarkdownLineRange,
    ) => void)
  | null = null;

export type MarkdownLinkAction =
  | { type: 'pass' }
  | { type: 'ignore' }
  | { type: 'http'; url: string }
  | { type: 'heading'; id: string }
  | { type: 'chat'; chatId: string }
  | { type: 'issue'; issueId: string }
  | {
      type: 'workspace';
      path: string;
      headingId?: string;
      lineRange?: MarkdownLineRange;
    };

// ── Heading ids (GitHub slugger: first "Foo" → foo, second → foo-1) ──────────

/** GitHub-flavored heading slug so `[text](#overview)` matches rendered h1–h6. */
export function githubHeadingSlug(text: string): string {
  const slug = text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}\s_-]/gu, '')
    .replace(/\s+/gu, '-')
    .replace(/-+/gu, '-')
    .replace(/^-|-$/gu, '');
  return slug || 'section';
}

/** Assign unique heading ids; streaming callers supply counts from their stable prefix. */
export function applyMarkdownHeadingIds(root: ParentNode, used = new Map<string, number>()): string[] {
  const bases: string[] = [];
  root.querySelectorAll('h1, h2, h3, h4, h5, h6').forEach((heading) => {
    const base = githubHeadingSlug(heading.textContent ?? '');
    bases.push(base);
    const seen = used.get(base) ?? 0;
    used.set(base, seen + 1);
    heading.id = seen === 0 ? base : `${base}-${seen}`;
  });
  return bases;
}

/**
 * New-tab fallback so a missed click handler cannot replace this window.
 * In-app hashes stay in-place so `#/wiki/…` and `#/app/…` still route.
 */
export function hardenMarkdownAnchors(root: ParentNode): void {
  // Use real anchors for keyboard activation and the existing capture-phase routing.
  root.querySelectorAll('code').forEach((code) => {
    if (code.closest('pre, a')) return;
    const href = inlineFileReferenceHref(code.textContent ?? '');
    if (!href) return;
    const anchor = document.createElement('a');
    anchor.setAttribute('href', normalizeMarkedFileHref(href));
    anchor.title = `Open ${code.textContent}`;
    code.replaceWith(anchor);
    anchor.appendChild(code);
  });
  root.querySelectorAll<HTMLAnchorElement>('a[href]').forEach((anchor) => {
    const href = anchor.getAttribute('href')?.trim() ?? '';
    const issueId = issueIdFromHref(href);
    if (issueId) {
      anchor.setAttribute('href', issueLink(issueId));
      anchor.removeAttribute('target');
      anchor.removeAttribute('rel');
      return;
    }
    const chatId = chatIdFromHref(href);
    if (chatId && !anchor.closest('pre, code')) {
      decorateChatReference(anchor, chatId);
      return;
    }
    if (!href || IN_APP_HASH_RE.test(href) || MAIL_OR_TEL_RE.test(href)) return;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
  });
}

/** Heading ids + new-tab fallback after marked → DOMPurify. */
export function decorateRenderedMarkdown(root: ParentNode): void {
  applyMarkdownHeadingIds(root);
  hardenMarkdownAnchors(root);
  root.querySelectorAll<HTMLElement>('pre code, table').forEach(el => { el.tabIndex = 0; });
  // Bind even if boot has not run yet (tests, HMR) — init is idempotent.
  initMarkdownLinkRouting();
}

// ── Path resolve ─────────────────────────────────────────────────────────────

/** Directory of a workspace-relative file (`README.md` → `.`). */
export function markdownSourceDir(sourcePath: string | null | undefined): string {
  const normalized = (sourcePath ?? '').replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\.\//, '');
  if (!normalized || normalized === '.') return '.';
  const idx = normalized.lastIndexOf('/');
  return idx <= 0 ? '.' : normalized.slice(0, idx);
}

/**
 * Resolve a markdown href against the current file's directory.
 * Returns null when the path would leave the workspace (`../` past root).
 */
export function resolveMarkdownWorkspacePath(
  href: string,
  sourcePath: string | null | undefined,
  workspaceRoot?: string,
): string | null {
  const raw = href.trim();
  if (!raw) return null;

  let decoded = raw;
  try {
    decoded = decodeURI(raw);
  } catch {
    decoded = raw;
  }

  const withoutQuery = decoded.split('?')[0] ?? decoded;
  let pathPart = (withoutQuery.split('#')[0] ?? withoutQuery).replace(/\\/g, '/');
  if (!pathPart || DANGEROUS_SCHEME_RE.test(pathPart) || MAIL_OR_TEL_RE.test(pathPart)) {
    return null;
  }
  if (HTTP_URL_RE.test(pathPart) || pathPart.startsWith('//')) return null;

  if (pathPart.startsWith('/') && WINDOWS_ABSOLUTE_PATH_RE.test(pathPart.slice(1))) pathPart = pathPart.slice(1);
  const absolute = pathPart.startsWith('/') || WINDOWS_ABSOLUTE_PATH_RE.test(pathPart);
  const withinWorkspace = absolute && workspaceRoot ? relativeWorkspacePath(workspaceRoot, pathPart) : null;
  if (withinWorkspace !== null) pathPart = withinWorkspace;
  else if (absolute && !pathPart.split('/').includes('..') && folderForPath(pathPart)) {
    // A file in one of the workspace's other folders.
    return toWorkspaceFilePath(pathPart);
  }
  if (/^[a-zA-Z]:/.test(pathPart)) return null;

  const fromRoot = absolute;
  const startDir = fromRoot ? '.' : markdownSourceDir(sourcePath);
  const baseParts = startDir === '.' ? [] : startDir.split('/').filter(Boolean);
  const relParts = pathPart.replace(/^\/+/u, '').split('/');
  const out: string[] = fromRoot ? [] : [...baseParts];

  for (const part of relParts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (out.length === 0) return null;
      out.pop();
      continue;
    }
    if (part.includes('\0')) return null;
    out.push(part);
  }

  return out.join('/') || null;
}

export function parseMarkdownLineFragment(fragment: string): MarkdownLineRange | null {
  const match = LINE_FRAGMENT_RE.exec(fragment.trim());
  if (!match) return null;
  const startLine = Number(match[1]);
  if (!Number.isFinite(startLine) || startLine < 1) return null;
  const endRaw = match[2] ? Number(match[2]) : startLine;
  const endLine = Number.isFinite(endRaw) && endRaw >= startLine ? endRaw : startLine;
  return { startLine, endLine };
}

function fragmentFromHref(href: string): string {
  const hashIdx = href.indexOf('#');
  if (hashIdx < 0) return '';
  const queryIdx = href.indexOf('?');
  const end = queryIdx > hashIdx ? queryIdx : href.length;
  return href.slice(hashIdx + 1, end);
}

/** Classify a raw `href` attribute (not the resolved `anchor.href` URL). */
export function classifyMarkdownHref(
  href: string,
  sourcePath: string | null | undefined,
  workspaceRoot?: string,
): MarkdownLinkAction {
  const trimmed = href.trim();
  if (!trimmed) return { type: 'ignore' };
  if (DANGEROUS_SCHEME_RE.test(trimmed)) return { type: 'ignore' };
  if (MAIL_OR_TEL_RE.test(trimmed)) return { type: 'pass' };
  const linkedChatId = chatIdFromHref(trimmed);
  if (linkedChatId) return { type: 'chat', chatId: linkedChatId };
  const issueId = issueIdFromHref(trimmed);
  if (issueId) return { type: 'issue', issueId };

  if (trimmed.startsWith('//')) {
    try {
      const base =
        typeof window !== 'undefined' && window.location?.href
          ? window.location.href
          : 'https://minnow.local/';
      const url = new URL(trimmed, base).href;
      return HTTP_URL_RE.test(url) ? { type: 'http', url } : { type: 'ignore' };
    } catch {
      return { type: 'ignore' };
    }
  }

  if (HTTP_URL_RE.test(trimmed)) {
    try {
      return { type: 'http', url: new URL(trimmed).href };
    } catch {
      return { type: 'http', url: trimmed };
    }
  }

  if (trimmed.startsWith('#')) {
    const chatId = chatIdFromLink(trimmed);
    if (chatId) return { type: 'chat', chatId };
    if (IN_APP_HASH_RE.test(trimmed)) return { type: 'pass' };
    let id = trimmed.slice(1);
    try {
      id = decodeURIComponent(id);
    } catch {
      /* keep raw fragment */
    }
    if (!id) return { type: 'ignore' };
    return { type: 'heading', id };
  }

  // Models also emit ordinary Markdown links with the same path:line syntax.
  const referenceHref = inlineFileReferenceHref(trimmed) ?? trimmed;
  const path = resolveMarkdownWorkspacePath(referenceHref, sourcePath, workspaceRoot);
  if (!path) return { type: 'ignore' };

  const fragment = fragmentFromHref(referenceHref);
  let decodedFragment = fragment;
  try {
    decodedFragment = decodeURIComponent(fragment);
  } catch {
    decodedFragment = fragment;
  }

  const lineRange = decodedFragment ? parseMarkdownLineFragment(decodedFragment) : null;
  if (lineRange) {
    return { type: 'workspace', path, lineRange };
  }
  if (decodedFragment) {
    return { type: 'workspace', path, headingId: decodedFragment };
  }
  return { type: 'workspace', path };
}

// ── Click routing ────────────────────────────────────────────────────────────

function markdownRootFor(anchor: Element): Element | null {
  return anchor.closest(MARKDOWN_LINK_ROOT_SELECTOR);
}

function sourcePathForAnchor(anchor: Element): string | null {
  const host = anchor.closest('[data-md-source-path]');
  const path = host?.getAttribute('data-md-source-path')?.trim();
  return path || null;
}

function findHeadingInRoot(root: ParentNode, id: string): Element | null {
  if (!id) return null;
  for (const el of root.querySelectorAll('[id]')) {
    if (el.id === id) return el;
  }
  return null;
}

/** Scroll a heading into view inside its overflow preview, not the window. */
export function scrollMarkdownHeading(root: ParentNode, headingId: string): boolean {
  applyMarkdownHeadingIds(root);
  const el = findHeadingInRoot(root, headingId);
  if (!el || typeof (el as HTMLElement).scrollIntoView !== 'function') return false;
  (el as HTMLElement).scrollIntoView({ block: 'start' });
  return true;
}

/** Consume a pending cross-file heading scroll after the target preview mounts. */
export function takePendingMarkdownHeading(path: string): string | null {
  if (!pendingHeadingScroll || pendingHeadingScroll.path !== path) return null;
  const id = pendingHeadingScroll.headingId;
  pendingHeadingScroll = null;
  return id;
}

/**
 * Scroll a heading in an already-mounted preview (tab was already open, so
 * mountMarkdownPreview did not run again). Leaves the pending scroll in place
 * when the preview is not on screen yet so a later mount can consume it.
 */
export function scrollMountedMarkdownHeading(path: string): void {
  if (!pendingHeadingScroll || pendingHeadingScroll.path !== path) return;
  if (typeof document === 'undefined') return;
  const headingId = pendingHeadingScroll.headingId;
  const previews = document.querySelectorAll<HTMLElement>(
    '.file-viewer-markdown-preview[data-md-source-path]',
  );
  for (const preview of previews) {
    if (preview.dataset.mdSourcePath !== path) continue;
    pendingHeadingScroll = null;
    scrollMarkdownHeading(preview, headingId);
    return;
  }
}

function queueHeadingScroll(path: string, headingId: string): void {
  pendingHeadingScroll = { path, headingId };
}

function openWorkspaceFromMarkdown(
  path: string,
  headingId?: string,
  lineRange?: MarkdownLineRange,
  workspaceRoot?: string,
  fromAssistant = false,
): void {
  if (workspaceOpenerForTests) {
    if (headingId) queueHeadingScroll(path, headingId);
    workspaceOpenerForTests(path, headingId, lineRange);
    return;
  }
  if (fromAssistant && !lineRange) {
    const page = previewablePage(path, workspaceRoot);
    if (page) {
      void import('../ui/preview-panel').then((mod) => page.workspaceRoot
        ? mod.openScopedWorkspaceFileInPreview(page.path, page.workspaceRoot)
        : mod.openWorkspacePathInPreview(page.path)).catch(showWorkspaceLinkError);
      return;
    }
  }
  void import('../ui/file-viewer').then(async (mod) => {
    const tabPath = mod.checkoutFileTabPath(path, workspaceRoot);
    if (headingId) queueHeadingScroll(tabPath, headingId);
    await mod.openFileInViewer(path, {
      workspaceRoot,
      ...(isMarkdownFilePath(path) ? { asCode: false }
        : lineRange ? { asCode: true, initialLineRange: lineRange } : {}),
    });
    if (headingId) scrollMountedMarkdownHeading(tabPath);
  }).catch(showWorkspaceLinkError);
}

/**
 * The page to render when an assistant links an `index.html`, or null to show source.
 * The preview host refuses hidden and dependency/build paths, so those keep opening
 * in the viewer, as do standalone app windows, which send files to the Code window.
 */
function previewablePage(path: string, workspaceRoot?: string): { path: string; workspaceRoot?: string } | null {
  if (!/(?:^|\/)index\.html?$/i.test(path) || window.minnow?.viewContext?.appId) return null;
  if (path.startsWith('/') || WINDOWS_ABSOLUTE_PATH_RE.test(path)) {
    // Files in an added folder are named by absolute path and served from that folder.
    const folder = folderForPath(path);
    const relative = folder && relativeWorkspacePath(folder.path, path);
    if (!folder || !relative) return null;
    path = relative;
    workspaceRoot = folder.path;
  }
  if (path.split('/').some(part => part.startsWith('.') || /^(?:node_modules|dist)$/i.test(part))) return null;
  return { path, workspaceRoot };
}

/**
 * Open a workspace file the way a markdown link does: markdown as a preview
 * (scrolled to a heading), anything else as code at the line range.
 * `setMarkdownWorkspaceOpenerForTests` intercepts it.
 */
export function openMarkdownWorkspaceFile(
  path: string,
  target: { headingId?: string; lineRange?: MarkdownLineRange; workspaceRoot?: string } = {},
): void {
  openWorkspaceFromMarkdown(path, target.headingId, target.lineRange, target.workspaceRoot);
}

async function showWorkspaceLinkError(error: unknown): Promise<void> {
  const { showToast } = await import('../ui/toast');
  showToast(error instanceof Error ? error.message : 'Could not open file link.', 'error');
}

async function resolveChatFilename(path: string, workspaceRoot: string, signal: AbortSignal): Promise<string> {
  const { executeWorkspaceFileAction } = await import('../tools/client');
  const { content } = await executeWorkspaceFileAction('get_file_metadata', { path }, { workspaceRoot, signal });
  // Search only after a confirmed miss. An explicit file or access error must not
  // silently open a different file of the same name.
  if (!/^Error: ENOENT\b/.test(content)) return path;
  const { fetchSharedFileIndex } = await import('../ui/file-tree-index-client');
  const files = await fetchSharedFileIndex('.', workspaceRoot, signal);
  if ('error' in files) return path;
  if (files.includes(path)) return path;
  const matches = files.filter(file => file.endsWith('/' + path));
  // The other folders are looked at only when the chat's own checkout has no such file.
  if (matches.length === 0) for (const folder of getAddedWorkspaceFolders()) {
    if (folder.exists === false) continue;
    const others = await fetchSharedFileIndex('.', folder.path, signal);
    if (Array.isArray(others)) matches.push(...others.filter(file => file === path || file.endsWith('/' + path)).map(file => `${folderTreeKey(folder)}/${file}`));
  }
  if (matches.length > 1) {
    throw new Error(`More than one file is named "${path}" in this checkout. Ask for the full project-relative path.`);
  }
  return matches[0] ?? path;
}

/** Intercept markdown link activation so the SPA hash and origin stay put. */
export function handleMarkdownLinkClick(event: MouseEvent): void {
  if (event.defaultPrevented) return;
  const menu = event.type === 'contextmenu';
  if (!menu && event.button !== 0 && event.type !== 'auxclick') return;
  if (event.type === 'auxclick' && event.button !== 1) return;

  const target = event.target;
  if (!target || typeof target !== 'object' || !('closest' in target)) return;

  const anchor = (target as Element).closest<HTMLAnchorElement>('a[href]');
  if (!anchor || anchor.tagName !== 'A') return;

  const root = markdownRootFor(anchor);
  if (!root) return;

  // Use the raw attribute. `anchor.href` is already resolved against the SPA origin.
  const href = anchor.getAttribute('href') ?? '';
  if (menu && (!root.closest('.msg') || href.startsWith('lead-images/'))) return;
  if (href.startsWith('lead-images/')) {
    event.preventDefault();
    event.stopPropagation();
    const shot = chatScreenshot(href);
    if (shot) void import('../ui/screenshot-viewer').then(m => m.openScreenshotViewer([shot], 0, anchor));
    else void showWorkspaceLinkError(new Error('The original chat image is unavailable.'));
    return;
  }
  const workspaceRoot = markdownWorkspaceFor(root);
  const sourcePath = sourcePathForAnchor(anchor);
  const relativeSource = sourcePath && workspaceRoot
    ? relativeWorkspacePath(workspaceRoot, sourcePath) ?? sourcePath
    : sourcePath;
  const action = classifyMarkdownHref(href, relativeSource, workspaceRoot);

  if (menu && action.type !== 'workspace') return;
  if (action.type === 'pass') return;

  event.preventDefault();
  event.stopPropagation();

  if (action.type === 'ignore') return;

  if (action.type === 'chat') {
    void import('../os/chat-launch').then(module => module.launchCodeWithChat(action.chatId));
    return;
  }
  if (action.type === 'issue') {
    window.location.hash = issueLink(action.issueId);
    return;
  }

  if (action.type === 'http') {
    void import('../ui/minnow-browser-links').then((mod) => {
      mod.openUrlInMinnowBrowser(action.url);
    });
    return;
  }

  if (action.type === 'heading') {
    scrollMarkdownHeading(root, action.id);
    return;
  }

  chatFilenameLookup?.abort();
  const assistantRow = root.closest('.msg.assistant');
  const activate = (path: string) => {
    if (!menu) {
      openWorkspaceFromMarkdown(path, action.headingId, action.lineRange, workspaceRoot, Boolean(assistantRow));
      return;
    }
    void import('../ui/file-location-actions').then(({ showFileLinkMenu }) => {
      if (!anchor.isConnected) return;
      showFileLinkMenu(event, anchor, {
        path, workspaceRoot,
        open: () => openWorkspaceFromMarkdown(path, action.headingId, action.lineRange, workspaceRoot),
      });
    }).catch(showWorkspaceLinkError);
  };
  if (!sourcePath && workspaceRoot && assistantRow && !/[\\/]/.test(href) && !action.path.includes('/')) {
    const lookup = new AbortController();
    chatFilenameLookup = lookup;
    const isCurrent = () => assistantRow.isConnected && !lookup.signal.aborted;
    void resolveChatFilename(action.path, workspaceRoot, lookup.signal).then(path => {
      if (isCurrent()) activate(path);
    }).catch((error: unknown) => {
      if (isCurrent()) void showWorkspaceLinkError(error);
    }).finally(() => {
      if (chatFilenameLookup === lookup) chatFilenameLookup = undefined;
    });
  } else {
    activate(action.path);
  }
}

function dragMarkdownFile(event: DragEvent): void {
  if (!event.isTrusted || !window.minnow?.window?.beginProjectDrag) return;
  const anchor = event.target instanceof Element && event.target.closest('a[href]');
  if (!anchor || !markdownRootFor(anchor)) return;
  const root = markdownWorkspaceFor(anchor);
  const source = sourcePathForAnchor(anchor);
  const action = classifyMarkdownHref(anchor.getAttribute('href') ?? '',
    source && root ? relativeWorkspacePath(root, source) ?? source : source, root);
  if (action.type === 'workspace') window.minnow.window.beginProjectDrag([action.path], root);
}

/** Install capture-phase listeners once at boot. */
export function initMarkdownLinkRouting(): void {
  if (routingBound || typeof document === 'undefined') return;
  routingBound = true;
  document.addEventListener('dragstart', dragMarkdownFile, true);
  document.addEventListener('click', handleMarkdownLinkClick, true);
  document.addEventListener('auxclick', handleMarkdownLinkClick, true);
  document.addEventListener('contextmenu', handleMarkdownLinkClick, true);
}

/** Reset module state (tests). */
export function resetMarkdownLinkRoutingForTests(): void {
  chatFilenameLookup?.abort();
  chatFilenameLookup = undefined;
  routingBound = false;
  pendingHeadingScroll = null;
  workspaceOpenerForTests = null;
}

/** Override workspace-file opens in unit tests. */
export function setMarkdownWorkspaceOpenerForTests(
  opener:
    | ((
        path: string,
        headingId?: string,
        lineRange?: MarkdownLineRange,
      ) => void)
    | null,
): void {
  workspaceOpenerForTests = opener;
}
