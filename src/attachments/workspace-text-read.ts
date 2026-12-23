/**
 * Loads workspace text file content via the preview file API (no agent output cap).
 */

import { decodeForDisplay, decodeUtf8Strict, type NonUtf8Encoding } from '../lib/text-encoding.mjs';
import { resolvePreviewLoadUrl } from '../ui/preview-load-url';

/** Parse byte size from get_file_metadata tool output. */
export function parseGetFileMetadataSize(metadata: string): number | null {
  const match = metadata.match(/^size:\s*(\d+)\s*bytes/m);
  if (!match) return null;
  const size = Number(match[1]);
  return Number.isFinite(size) ? size : null;
}

/**
 * Fetches a workspace UTF-8 text file through GET /api/preview/file/…?raw=1.
 * Raw skips HTML `<base>` injection so the file viewer edits the true on-disk bytes.
 * `cacheBust` is sent as `?v=` to skip a stale cached 404 after a just-written file.
 */
export async function readWorkspaceTextFile(
  path: string,
  workspaceRoot?: string,
  cacheBust?: number,
  signal?: AbortSignal,
): Promise<string> {
  return (await fetchWorkspaceFile(path, workspaceRoot, cacheBust, signal)).text();
}

/**
 * Reads a workspace file that may not exist (AGENTS.md and other context
 * documents): `null` when it is missing. Asks with `ifExists=1`, so the server
 * answers 204 instead of a 404 the browser logs as an error on every probe.
 * A 404 still means missing, from a server that predates the flag.
 */
export async function readOptionalWorkspaceTextFile(
  path: string,
  workspaceRoot?: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const url = new URL(resolvePreviewLoadUrl({ kind: 'workspace', path }, undefined, workspaceRoot, { raw: true }));
  url.searchParams.set('ifExists', '1');
  const res = await fetch(url.toString(), signal ? { signal } : undefined);
  if (res.status === 204 || res.status === 404) return null;
  if (!res.ok) throw new Error(`Could not read file (HTTP ${res.status})`);
  return res.text();
}

/** A workspace file read for an editor that may save it back. */
export interface EditableWorkspaceText {
  text: string;
  truncated?: boolean;
  /** Set when the file is not UTF-8: `text` is for display only and saving it would damage the file. */
  nonUtf8: { encoding: NonUtf8Encoding; label: string } | null;
}

/**
 * Like `readWorkspaceTextFile`, but decodes the bytes strictly so a Latin-1,
 * Windows-1252 or UTF-16 file is reported instead of being silently turned
 * into UTF-8 with U+FFFD in place of every character it could not read.
 */
export async function readWorkspaceTextFileForEditing(
  path: string,
  workspaceRoot?: string,
  cacheBust?: number,
  maxBytes?: number,
): Promise<EditableWorkspaceText> {
  // One extra byte detects growth since get_file_metadata. Never save a prefix.
  const res = await fetchWorkspaceFile(path, workspaceRoot, cacheBust, undefined,
    maxBytes === undefined ? undefined : maxBytes + 1);
  const data = new Uint8Array(await res.arrayBuffer());
  const truncated = maxBytes !== undefined && data.length > maxBytes;
  const bytes = truncated ? data.subarray(0, maxBytes) : data;
  // Strip a UTF-8 BOM as Response.text() does; save_file puts it back on disk.
  const decoded = decodeUtf8Strict(bytes, { stripBom: true });
  if (decoded.ok) return { text: decoded.text, nonUtf8: null, truncated };
  if (truncated && decoded.encoding === 'legacy-8bit') {
    // A UTF-8 character may straddle the boundary. Suppress only an incomplete tail.
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: true });
      return { text, nonUtf8: null, truncated };
    } catch { /* Invalid before the boundary; use the legacy decoder below. */ }
  }
  return {
    text: decoded.encoding === 'binary' ? '' : decodeForDisplay(bytes, decoded.encoding),
    truncated,
    nonUtf8: { encoding: decoded.encoding, label: decoded.label },
  };
}

async function fetchWorkspaceFile(
  path: string,
  workspaceRoot?: string,
  cacheBust?: number,
  signal?: AbortSignal,
  prefixBytes?: number,
): Promise<Response> {
  const url = resolvePreviewLoadUrl(
    { kind: 'workspace', path },
    cacheBust,
    workspaceRoot,
    { raw: true },
  );
  const target = new URL(url);
  if (prefixBytes !== undefined) target.searchParams.set('prefixBytes', String(prefixBytes));
  const res = await fetch(target.href, signal ? { signal } : undefined);
  if (!res.ok) {
    throw new Error(`Could not read file (HTTP ${res.status})`);
  }
  return res;
}
