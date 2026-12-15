/**
 * Naming and grouping the folders of a workspace for memory, code search and
 * issues. Records always stay with the folder they belong to; these helpers only
 * say which folders to look in and what to call them.
 */

import { getEffectiveWorkspaceFolders } from '../runtime/path-access.js';
import { normalizeWorkspacePathKey } from '../workspace/safe-path.js';
import { resolveMemoryProject } from './memory/scope.js';

/** @typedef {import('../workspace/folders.js').WorkspaceFolder} WorkspaceFolder */

/** What agents call a folder: `@id`, or the main folder's name. */
export function folderLabel(folder) {
  return folder.isMain ? folder.name : `@${folder.id}`;
}

/**
 * The folder a person or agent named: `@api`, its id, name or path. The main
 * folder also answers to `.` and `main`. An id wins over a same-named folder.
 * @param {unknown} input
 * @param {WorkspaceFolder[]} folders
 * @returns {WorkspaceFolder | null}
 */
export function findFolder(input, folders) {
  const wanted = String(input ?? '').trim();
  if (!wanted) return null;
  const lower = wanted.replace(/^@/, '').toLowerCase();
  const added = folders.filter((folder) => !folder.isMain);
  return added.find((folder) => folder.id.toLowerCase() === lower)
    ?? folders.find((folder) => folder.isMain && (wanted === '.' || lower === folder.name.toLowerCase()))
    ?? folders.find((folder) => folder.name.toLowerCase() === lower)
    ?? folders.find((folder) => normalizeWorkspacePathKey(folder.path) === normalizeWorkspacePathKey(wanted))
    ?? (lower === 'main' ? folders.find((folder) => folder.isMain) ?? null : null);
}

/** The refusal for a folder that is not there. */
export function unknownFolderMessage(input, folders) {
  return `Unknown folder "${String(input ?? '').trim()}"; this workspace has: ${folders.map(folderLabel).join(', ')}`;
}

/**
 * The memory projects behind a set of folders, the main folder's first. Folders
 * of one repository share a project, so they come back as one entry. A folder
 * that cannot be resolved (unplugged, a Git timeout) is left out.
 * @param {WorkspaceFolder[]} [folders]
 * @param {{ signal?: AbortSignal }} [options]
 * @returns {Promise<Array<{ key: string, label: string, root: string, folders: WorkspaceFolder[] }>>}
 */
export async function resolveFolderProjects(folders = getEffectiveWorkspaceFolders(), options = {}) {
  const resolved = await Promise.all(folders.map((folder) =>
    resolveMemoryProject(folder.path, options).catch((error) => {
      options.signal?.throwIfAborted();
      if (error?.name === 'AbortError') throw error;
      return null;
    })));
  const projects = new Map();
  for (const [index, project] of resolved.entries()) {
    if (!project) continue;
    const known = projects.get(project.key);
    if (known) known.folders.push(folders[index]);
    else projects.set(project.key, { ...project, folders: [folders[index]] });
  }
  return [...projects.values()];
}
