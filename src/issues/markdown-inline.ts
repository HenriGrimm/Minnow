/**
 * Inline markdown ↔ DOM for the editable blocks.
 *
 * Only the constrained subset from §7 crosses this boundary: bold, italic,
 * strike, inline code, links, and the two mention chips. Anything else in a
 * line survives as literal text, because a block that contains something this
 * cannot represent is still safer round-tripped as its own characters than
 * silently normalized.
 *
 * The pairing that matters is `inlineToHtml` / `htmlToInline`: whatever the
 * first produces, the second must turn back into the same markdown. Blocks are
 * only ever re-serialized when the user edited them, so a drift here costs one
 * edited paragraph, never the document — but it is still tested both ways.
 *
 * Phase 3 of `documentation/plans/issues-app-v2.md`.
 */

import {
  canonicalIssueAttachmentSrc,
  isIssueAttachmentRouteUrl,
  issueAttachmentNameFromSrc,
} from '../state/issue-attachments-api';
import { ATTACHMENT_SRC_ATTR } from './attachment-images';

// ── Patterns ─────────────────────────────────────────────────────────────────

/** Matches `#KEY-12` — an issue mention that becomes a real `issueRefs` entry. */
export const ISSUE_MENTION_RE = /#([A-Z][A-Z0-9]*-\d+)\b/g;

/**
 * Matches `@path/to/file.ts:12-34`, `@file.ts:12`, or `@src/dir/file.ts`.
 *
 * Requires a dot in the last segment so `@builder` (an agent) and an email-ish
 * string do not become code refs.
 */
export const CODE_MENTION_RE =
  /@((?:[\w.-]+\/)*[\w-]+\.[A-Za-z0-9]+)(?::(\d+)(?:-(\d+))?)?/g;

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Sentinel wrapping stashed HTML so later passes never rescan it.
 *
 * A NUL cannot appear in markdown anyone typed, so a placeholder can never
 * collide with real content. Written as an escape so the source stays text.
 */
const SENTINEL = '\u0000';

/** Placeholder scheme keeps already-converted spans out of later passes. */
interface Vault {
  slots: string[];
}

function stash(vault: Vault, html: string): string {
  vault.slots.push(html);
  return `${SENTINEL}${vault.slots.length - 1}${SENTINEL}`;
}

function unstash(text: string, vault: Vault): string {
  const pattern = new RegExp(`${SENTINEL}(\\d+)${SENTINEL}`, 'g');
  return text.replace(pattern, (_all, index) => vault.slots[Number(index)] ?? '');
}

// ── Link safety ──────────────────────────────────────────────────────────────

/** Mirrors `prContentUrl` in `ui/scc-pr-detail.ts`, plus mail links. */
const SAFE_LINK_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);
const URL_SCHEME_RE = /^[a-z][a-z\d+.-]*:/i;

/**
 * The href an issue link may render with, or null to leave it as text.
 *
 * Issue bodies arrive from GitHub imports, MCP clients and agents, and render
 * in the page that holds the session token, so this is an allowlist: web and
 * mail links, plus relative links to the attachment route. Attachment links
 * come back canonical — without the token — because a link can be opened in
 * the system browser, and the token must never travel there.
 *
 * Browsers strip C0 controls and spaces around a URL and tabs or newlines
 * inside one, which is how ` javascript:` and `java\tscript:` get past a naive
 * scheme check; such hrefs are refused outright. Entity-encoded schemes never
 * parse as schemes here, and the output is attribute-escaped, so they stay
 * inert relative text that the allowlist then rejects.
 */
export function safeIssueLinkHref(raw: string): string | null {
  const href = typeof raw === 'string' ? raw : '';
  if (!href || /[\u0000- \u007f]/.test(href)) return null;
  if (isIssueAttachmentRouteUrl(href)) return canonicalIssueAttachmentSrc(href);
  if (!URL_SCHEME_RE.test(href)) return null;
  try {
    const url = new URL(href);
    if (!SAFE_LINK_PROTOCOLS.has(url.protocol)) return null;
    if (url.protocol !== 'mailto:' && !url.hostname) return null;
    return href;
  } catch {
    return null;
  }
}

/** A file in the issue's workspace that a relative link names. */
export interface IssueFileLinkTarget {
  /** Workspace-relative, without a leading `./`. */
  path: string;
  lineRange?: { startLine: number; endLine: number };
  headingId?: string;
}

const FILE_LINK_MAX_LENGTH = 512;
const FILE_SEGMENT_RE = /^[\p{L}\p{N}_@+~.-]+$/u;
/** The last segment needs a stem and an extension, as `@file` mentions do, so `[see](here)` stays text. */
const FILE_NAME_RE = /^[^.].*\.[\p{L}\p{N}]+$/u;
const FILE_LINE_FRAGMENT_RE = /^L(\d+)(?:-L?(\d+))?$/;
const FILE_HEADING_FRAGMENT_RE = /^[\p{L}\p{N}_-]+$/u;

/**
 * The workspace file a relative issue link names, or null.
 *
 * This is deliberately narrower than a URL resolver. It is never turned into
 * an href: the link renders without one and only Minnow's own click handler
 * opens it, in Code. So it accepts plain relative paths and nothing that a
 * browser or a path library would reinterpret — no scheme or drive letter, no
 * leading `/`, no `..` or `.` segment, no backslash, no query, and no percent
 * escape at all (`%2e%2e` is `..` to a browser). Spaces cannot occur, because
 * the link syntax ends a destination at whitespace.
 */
export function issueFileLinkTarget(raw: string): IssueFileLinkTarget | null {
  if (typeof raw !== 'string' || !raw || raw.length > FILE_LINK_MAX_LENGTH) return null;
  if (/[\u0000- \u007f\\?%]/.test(raw) || URL_SCHEME_RE.test(raw)) return null;
  const hash = raw.indexOf('#');
  const pathPart = hash < 0 ? raw : raw.slice(0, hash);
  const fragment = hash < 0 ? '' : raw.slice(hash + 1);
  if (!pathPart || pathPart.startsWith('/')) return null;
  const segments = pathPart.replace(/^\.\//, '').split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..' || !FILE_SEGMENT_RE.test(segment))) {
    return null;
  }
  if (!FILE_NAME_RE.test(segments[segments.length - 1]!)) return null;
  const target: IssueFileLinkTarget = { path: segments.join('/') };
  if (!fragment) return target;
  const line = FILE_LINE_FRAGMENT_RE.exec(fragment);
  if (line) {
    const startLine = Number(line[1]);
    const endLine = line[2] ? Number(line[2]) : startLine;
    if (!Number.isSafeInteger(startLine) || startLine < 1 || !Number.isSafeInteger(endLine) || endLine < startLine) {
      return null;
    }
    target.lineRange = { startLine, endLine };
    return target;
  }
  if (!FILE_HEADING_FRAGMENT_RE.test(fragment)) return null;
  target.headingId = fragment;
  return target;
}

// ── To HTML ──────────────────────────────────────────────────────────────────

/**
 * Render one line of inline markdown to HTML.
 *
 * Order matters: code spans are extracted first so `**` inside backticks is not
 * treated as emphasis, and links before mentions so a `#` inside a URL is not
 * turned into an issue chip.
 */
export function inlineToHtml(markdown: string): string {
  const vault: Vault = { slots: [] };
  let text = markdown ?? '';

  text = text.replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (_all, ticks: string, body: string) =>
    stash(vault, `<code>${escapeHtml(body)}</code>`),
  );

  text = text.replace(
    /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g,
    (_all, alt: string, src: string, title?: string) => {
      // An attachment loads through the authenticated fetch (attachment-images),
      // so its URL never carries the session token.
      const source = isIssueAttachmentRouteUrl(src)
        ? `${ATTACHMENT_SRC_ATTR}="${escapeHtml(canonicalIssueAttachmentSrc(src))}"`
        : `src="${escapeHtml(src)}"`;
      return stash(
        vault,
        `<img ${source} alt="${escapeHtml(alt)}"${title ? ` title="${escapeHtml(title)}"` : ''}>`,
      );
    },
  );
  text = text.replace(
    /\[([^\]]+)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g,
    (all: string, label: string, href: string, title?: string) => {
      const safeHref = safeIssueLinkHref(href);
      if (!safeHref) {
        // A workspace file: no href, so nothing but Minnow's handler can open it.
        const file = issueFileLinkTarget(href);
        if (file) {
          return stash(
            vault,
            `<a class="mn-file-link" data-file-href="${escapeHtml(href)}" role="link" tabindex="0" draggable="true" contenteditable="false" title="${escapeHtml(
              title || `Open ${file.path} in Code`,
            )}">${escapeHtml(label)}</a>`,
          );
        }
        // Kept as its own characters, so it round-trips and no later pass sees it.
        return stash(vault, escapeHtml(all));
      }
      const tooltip = title || (isIssueAttachmentRouteUrl(safeHref) ? `Download ${issueAttachmentNameFromSrc(safeHref)}` : '');
      return stash(
        vault,
        `<a href="${escapeHtml(safeHref)}"${tooltip ? ` title="${escapeHtml(tooltip)}"` : ''}>${escapeHtml(
          label,
        )}</a>`,
      );
    },
  );

  text = text.replace(ISSUE_MENTION_RE, (all, id: string) =>
    stash(
      vault,
      `<span class="mn-mention mn-mention--issue" data-mention="issue" data-issue-id="${escapeHtml(
        id,
      )}" contenteditable="false">${escapeHtml(all)}</span>`,
    ),
  );
  text = text.replace(CODE_MENTION_RE, (all, path: string, start?: string, end?: string) => {
    const attrs = [
      `data-mention="code"`,
      `data-path="${escapeHtml(path)}"`,
      start ? `data-start-line="${start}"` : '',
      end ? `data-end-line="${end}"` : '',
    ]
      .filter(Boolean)
      .join(' ');
    return stash(
      vault,
      `<span class="mn-mention mn-mention--code" ${attrs} draggable="true" contenteditable="false">${escapeHtml(
        all,
      )}</span>`,
    );
  });

  text = text.replace(/<br\s*\/?\s*>/gi, () => stash(vault, '<br>'));

  text = escapeHtml(text);
  text = text.replace(/~~([^~]+)~~/g, '<s>$1</s>');
  text = text.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  text = text.replace(/__([^_]+)__/g, '<strong>$1</strong>');
  text = text.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  text = text.replace(/(^|[^\w_])_([^_\n]+)_(?![\w_])/g, '$1<em>$2</em>');

  return unstash(text, vault);
}

/**
 * Text nodes are emitted as they are, without escaping markdown characters.
 *
 * This is a deliberate call, and it follows from "markdown is canonical". The
 * audience types markdown by reflex; escaping their `**bold**` into
 * `\*\*bold\*\*` would mean the editor silently refuses the notation the file
 * format is made of, and the user would see backslashes appear as they type.
 * Not escaping means typed markdown becomes real markdown on the next commit
 * and renders — which is what they expected in the first place.
 *
 * The cost is that a literal asterisk in prose can be re-read as emphasis on a
 * later parse. That is the trade markdown itself makes, and the user is looking
 * at the rendered result the whole time, so it is visible rather than silent.
 */
function escapeMarkdownText(text: string): string {
  return text;
}

// ── From HTML ────────────────────────────────────────────────────────────────

/**
 * Walk a DOM subtree back to inline markdown.
 *
 * Unknown elements contribute their text and nothing else — the editor should
 * never have produced them, and emitting raw HTML from the WYSIWYG is exactly
 * the "second source of truth" the brief bans.
 */
export function htmlToInline(node: Node): string {
  let out = '';
  for (const child of Array.from(node.childNodes)) {
    out += nodeToInline(child);
  }
  return out;
}

function nodeToInline(node: Node): string {
  if (node.nodeType === 3 /* text */) {
    return escapeMarkdownText(node.nodeValue ?? '');
  }
  if (node.nodeType !== 1 /* element */) return '';

  const el = node as Element;
  const tag = el.tagName.toLowerCase();

  if (el.getAttribute('data-mention')) {
    return el.textContent ?? '';
  }

  switch (tag) {
    case 'br':
      return '\n';
    case 'code':
      return wrapCode(el.textContent ?? '');
    case 'strong':
    case 'b':
      return `**${htmlToInline(el)}**`;
    case 'em':
    case 'i':
      return `*${htmlToInline(el)}*`;
    case 's':
    case 'del':
    case 'strike':
      return `~~${htmlToInline(el)}~~`;
    case 'a': {
      // Written back exactly as it was typed; the rendered link has no href.
      const fileHref = el.getAttribute('data-file-href');
      if (fileHref) return `[${htmlToInline(el)}](${fileHref})`;
      const href = canonicalIssueAttachmentSrc(el.getAttribute('href') ?? '');
      const label = htmlToInline(el);
      if (!href) return label;
      return `[${label}](${href})`;
    }
    case 'img': {
      const src = canonicalIssueAttachmentSrc(
        el.getAttribute(ATTACHMENT_SRC_ATTR) ?? el.getAttribute('src') ?? '',
      );
      const alt = el.getAttribute('alt') ?? '';
      return `![${alt}](${src})`;
    }
    default:
      return htmlToInline(el);
  }
}

/** Choose a backtick run long enough to contain the text. */
function wrapCode(text: string): string {
  const longest = /`+/g;
  let max = 0;
  let match: RegExpExecArray | null;
  while ((match = longest.exec(text)) !== null) max = Math.max(max, match[0].length);
  const ticks = '`'.repeat(max + 1);
  const pad = text.startsWith('`') || text.endsWith('`') ? ' ' : '';
  return `${ticks}${pad}${text}${pad}${ticks}`;
}

/** An issue or code reference found in a body of markdown. */
export interface InlineRefs {
  issueIds: string[];
  codeRefs: Array<{ path: string; startLine?: number; endLine?: number }>;
}

/**
 * Collect the mentions in a document so they can be written as real links.
 *
 * Deliberately re-scans the markdown rather than the DOM: an agent writing
 * `#KEY-12` through `issue_update` should produce the same links as a user
 * typing it in the editor.
 */
export function collectInlineRefs(markdown: string): InlineRefs {
  const text = markdown ?? '';
  const issueIds: string[] = [];
  const codeRefs: InlineRefs['codeRefs'] = [];

  const scannable = text
    .replace(/```[\s\S]*?(?:```|$)/g, '')
    .replace(/~~~[\s\S]*?(?:~~~|$)/g, '')
    .replace(/`[^`\n]*`/g, '');

  for (const match of scannable.matchAll(ISSUE_MENTION_RE)) {
    const id = match[1];
    if (!issueIds.includes(id)) issueIds.push(id);
  }
  for (const match of scannable.matchAll(CODE_MENTION_RE)) {
    const path = match[1];
    const startLine = match[2] ? Number(match[2]) : undefined;
    const endLine = match[3] ? Number(match[3]) : startLine;
    if (
      codeRefs.some(
        (ref) => ref.path === path && ref.startLine === startLine && ref.endLine === endLine,
      )
    ) {
      continue;
    }
    codeRefs.push({ path, startLine, endLine });
  }

  return { issueIds, codeRefs };
}
