/** The run's workspace folders. The server decides what a tool may reach; this is for the prompt and `--add-dir`. */

import { promptPath, foldersPromptBlock } from '../../server/workspace/folders-prompt.js';
import { headlessApiUrl } from './server-context';

interface Folder { id: string; name: string; path: string; isMain: boolean; exists?: boolean }

let added: Folder[] = [];

export async function loadHeadlessFolders(workspace: string): Promise<void> {
  added = [];
  if (!workspace) return;
  const response = await fetch(headlessApiUrl('/api/workspace/folders'));
  // An older server has no folders to offer.
  if (response.status === 404) return;
  const body = await response.json().catch(() => ({})) as { folders?: Folder[]; error?: string };
  if (!response.ok) throw new Error(body.error || `Could not read the workspace folders (HTTP ${response.status})`);
  added = (body.folders ?? []).filter((folder) => !folder.isMain);
}

/** Add `--add-dir` folders to the workspace. One that is already in it is fine. */
export async function addHeadlessFolders(workspace: string, dirs: readonly string[]): Promise<void> {
  for (const path of dirs) {
    const response = await fetch(headlessApiUrl('/api/workspace/folders'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path, workspace }),
    });
    const body = await response.json().catch(() => ({})) as { error?: string; code?: string };
    if (!response.ok && body.code !== 'already-added') {
      throw new Error(`--add-dir ${path}: ${body.error || `HTTP ${response.status}`}`);
    }
  }
}

export function headlessFoldersBlock(workspace: string): string | null {
  return foldersPromptBlock(promptPath(workspace), added.map((folder) => ({
    ...folder, note: folder.exists === false ? ' (not available right now)' : '',
  }))) || null;
}
