import { normalizeViewerDocText } from './file-viewer-tab-store';
import { sha256Hex } from '../lib/sha256-hex';

/** Revision used by save_file's conditional write. EOL normalization matches CodeMirror. */
export async function viewerDocumentRevision(content: string): Promise<string> {
  return sha256Hex(new TextEncoder().encode(normalizeViewerDocText(content)));
}
