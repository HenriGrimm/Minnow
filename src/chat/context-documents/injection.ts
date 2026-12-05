import { readWorkspaceTextFile } from '../../attachments/workspace-text-read';
import { parseListDirectoryResult } from '../../lib/list-directory-parse';
import { executeTool } from '../../tools/client';
import { resolveContextDocumentsBlock } from './resolve-block';
import type { ContextDocumentsConfig } from './config';

export interface RetrieveContextDocumentsBlockOptions {
  repoPath: string;
  documents: ContextDocumentsConfig;
  signal?: AbortSignal;
}

// The renderer only reads these to estimate the context ring, and every chat
// switch re-estimates: remember a missing file briefly so it is not re-fetched
// (and logged as a 404) several times per switch.
const MISS_TTL_MS = 30_000;
const recentMisses = new Map<string, number>();

/** Test hook: forget remembered missing files. */
export function resetContextDocumentMissesForTests(): void {
  recentMisses.clear();
}

/** Build sections through the same pure resolver used by the server host. */
export async function retrieveContextDocumentsBlock(options: RetrieveContextDocumentsBlockOptions): Promise<string> {
  const workspaceRoot = options.repoPath.trim();
  if (!workspaceRoot) return '';
  return resolveContextDocumentsBlock(options.documents, {
    async readText(path) {
      options.signal?.throwIfAborted();
      const key = JSON.stringify([workspaceRoot, path]);
      const missedAt = recentMisses.get(key);
      if (missedAt !== undefined && Date.now() - missedAt < MISS_TTL_MS) return null;
      try {
        const text = await readWorkspaceTextFile(path, workspaceRoot, undefined, options.signal);
        recentMisses.delete(key);
        return text;
      } catch (error) {
        options.signal?.throwIfAborted();
        if (error instanceof Error && /\(HTTP 404\)/.test(error.message)) {
          recentMisses.set(key, Date.now());
          if (recentMisses.size > 64) recentMisses.delete(recentMisses.keys().next().value!);
        }
        return null;
      }
    },
    async listFiles(path) {
      options.signal?.throwIfAborted();
      const result = await executeTool('list_directory', { path }, { workspaceRoot, signal: options.signal });
      const parsed = parseListDirectoryResult(result.content ?? '');
      return 'error' in parsed ? [] : parsed.files;
    },
  });
}
