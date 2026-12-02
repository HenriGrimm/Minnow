import { normalizeViewerDocText } from './file-viewer-tab-store';

/** Revision used by save_file's conditional write. EOL normalization matches CodeMirror. */
export async function viewerDocumentRevision(content: string): Promise<string> {
  const bytes = new TextEncoder().encode(normalizeViewerDocText(content));
  let digest: Uint8Array;
  if (globalThis.crypto?.subtle) {
    digest = new Uint8Array(await globalThis.crypto.subtle.digest('SHA-256', bytes));
  } else {
    // Paired LAN views can run on an HTTP origin where SubtleCrypto is unavailable.
    const { sha256 } = await import('@noble/hashes/sha2.js');
    digest = sha256(bytes);
  }
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
}
