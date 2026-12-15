/**
 * Client half of issue attachments.
 *
 * Bytes go over `/api/issues/attachments` and never through the issues state
 * file; only the record of where they landed is persisted. That split is
 * deliberate — the state blob is written on a debounce, and putting base64
 * images in it is the shape that made MIN-354 v1 dangerous.
 *
 * Phase 2 of `documentation/plans/issues-app-v2.md`.
 */

import { stripSessionFromUrl, withSessionToken } from '../api/session-token';
import { getLocalServerAvailable } from '../tools/client';
import type { IssueAttachment } from '../types';

const ISSUE_ATTACHMENT_ROUTE = '/api/issues/attachments';

/** What the server hands back after storing bytes. */
export interface StoredAttachment {
  /** `<issueId>/<name>` — the only handle the client uses to address the file. */
  key: string;
  name: string;
  /** Absolute on-disk path, so an agent can be told where to read it. */
  path: string;
  bytes: number;
  mime: string;
}

/** Largest file the route accepts. Mirrored here so the UI can refuse early. */
export const MAX_ATTACHMENT_BYTES = 12 * 1024 * 1024;

function toBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** Upload one file and return its stored record, or null with a reason toasted. */
export async function uploadIssueAttachment(
  issueId: string,
  file: File | Blob,
  fileName?: string,
): Promise<StoredAttachment | null> {
  if (!getLocalServerAvailable()) return null;
  const name =
    fileName?.trim() ||
    (typeof (file as File).name === 'string' ? (file as File).name : '') ||
    'attachment';
  if (file.size > MAX_ATTACHMENT_BYTES) {
    throw new Error('Attachment exceeds 12 MB');
  }

  const data = toBase64(await file.arrayBuffer());
  const res = await fetch('/api/issues/attachments', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ issueId, name, mime: file.type || undefined, data }),
  });
  const payload = (await res.json().catch(() => null)) as
    | { ok?: boolean; attachment?: StoredAttachment; error?: string }
    | null;
  if (!res.ok || !payload?.attachment) {
    throw new Error(payload?.error ?? `Upload failed (HTTP ${res.status})`);
  }
  return payload.attachment;
}

/**
 * Fetchable URL for a stored attachment.
 *
 * Derived from the stored absolute path's last two segments rather than kept as
 * a separate field, so an attachment record written by an agent (which knows
 * the path, not the key) still renders.
 */
export function issueAttachmentUrl(attachment: Pick<IssueAttachment, 'path'>): string {
  const key = attachmentKey(attachment);
  // Parentheses are legal in filenames but delimit Markdown image destinations.
  return `${ISSUE_ATTACHMENT_ROUTE}?key=${encodeURIComponent(key).replace(/\(/g, '%28').replace(/\)/g, '%29')}`;
}

/** Browser-facing URL for `<img>` / `<a>` — includes the session token query param. */
export function issueAttachmentDisplayUrl(attachment: Pick<IssueAttachment, 'path'>): string {
  return withSessionToken(issueAttachmentUrl(attachment));
}

/**
 * True only for a same-origin URL naming the attachment route itself:
 * `/api/issues/attachments` followed by a query string or nothing.
 *
 * A prefix check is not enough. `/api/issues/attachments/../../api/x` starts
 * with the route, but the browser resolves it to `/api/x`, and the session
 * token appended for display would then authenticate a request there instead.
 * Requiring the path to end at the route rules out `..` segments, `%2e%2e`
 * (which browsers fold to `..`) and `\` (which they fold to `/`); control
 * characters and backslashes are refused anywhere because a URL built by
 * `issueAttachmentUrl` never contains them.
 */
export function isIssueAttachmentRouteUrl(src: string): boolean {
  if (typeof src !== 'string' || !src.startsWith(ISSUE_ATTACHMENT_ROUTE)) return false;
  const rest = src.slice(ISSUE_ATTACHMENT_ROUTE.length);
  if (rest !== '' && !rest.startsWith('?')) return false;
  if (/[\u0000- \u007f\\]/.test(src)) return false;
  try {
    const parsed = new URL(src, 'http://localhost');
    return parsed.origin === 'http://localhost' && parsed.pathname === ISSUE_ATTACHMENT_ROUTE;
  } catch {
    return false;
  }
}

/** Add auth params when rendering stored attachment URLs in the DOM. */
export function displayIssueAttachmentSrc(src: string): string {
  if (!isIssueAttachmentRouteUrl(src)) return src;
  return withSessionToken(stripSessionFromUrl(src));
}

/** Canonical attachment URL for markdown persistence (no auth query params). */
export function canonicalIssueAttachmentSrc(src: string): string {
  if (!isIssueAttachmentRouteUrl(src)) return src;
  return stripSessionFromUrl(src);
}

/** The file name an attachment-route URL points at (`?key=<issueId>/<name>`). */
export function issueAttachmentNameFromSrc(src: string): string {
  try {
    const key = new URL(src, 'http://localhost').searchParams.get('key') ?? '';
    return key.split('/').filter(Boolean).pop() || 'attachment';
  } catch {
    return 'attachment';
  }
}

/**
 * Save an attachment through the app's own authenticated `fetch`.
 *
 * Opening the route in a new tab would hand its URL — session token included —
 * to the system browser, where it outlives this page and is readable by the
 * very file being opened. A blob download keeps the token in a request header.
 */
export async function downloadIssueAttachment(
  attachment: Pick<IssueAttachment, 'path' | 'name'>,
): Promise<void> {
  await downloadCanonicalAttachment(issueAttachmentUrl(attachment), attachment.name);
}

/**
 * Download an attachment named by a link in issue text.
 *
 * Only a URL naming the attachment route itself is fetched, and always in its
 * canonical, token-free form; the session token travels in the header the
 * app's `fetch` adds, never in a URL.
 */
export async function downloadIssueAttachmentFromRoute(src: string): Promise<void> {
  if (!isIssueAttachmentRouteUrl(src)) throw new Error('Not an issue attachment link');
  const canonical = canonicalIssueAttachmentSrc(src);
  await downloadCanonicalAttachment(canonical, issueAttachmentNameFromSrc(canonical));
}

async function downloadCanonicalAttachment(url: string, name: string): Promise<void> {
  const response = await fetch(url, { cache: 'no-store' });
  if (!response.ok) {
    if (response.status === 404) throw new Error(`${name} is no longer attached to this issue.`);
    const error = (await response.json().catch(() => null)) as { error?: string } | null;
    throw new Error(error?.error || `Could not download attachment (HTTP ${response.status})`);
  }
  const blobUrl = URL.createObjectURL(await response.blob());
  const anchor = document.createElement('a');
  anchor.href = blobUrl;
  anchor.download = name;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(blobUrl), 1000);
}

/** `<issueId>/<name>` for an attachment record. */
export function attachmentKey(attachment: Pick<IssueAttachment, 'path'>): string {
  const parts = attachment.path.replace(/\\/g, '/').split('/').filter(Boolean);
  return parts.slice(-2).join('/');
}

/** Delete the stored bytes. The state record is removed separately. */
export async function deleteIssueAttachmentBytes(
  attachment: IssueAttachment,
): Promise<boolean> {
  if (!getLocalServerAvailable()) return false;
  const res = await fetch(
    `/api/issues/attachments?key=${encodeURIComponent(attachmentKey(attachment))}`,
    { method: 'DELETE' },
  );
  return res.ok;
}

/** True when an attachment should render as an inline image. */
export function isImageAttachment(attachment: IssueAttachment): boolean {
  if (attachment.mime?.startsWith('image/')) return true;
  return /\.(png|jpe?g|gif|webp|svg)$/i.test(attachment.name);
}

/** Human-readable size for the chip ("284 kB"). */
export function formatAttachmentSize(bytes: number | undefined): string {
  if (!bytes || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} kB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
