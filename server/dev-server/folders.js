/**
 * Dev servers across a workspace's folders.
 *
 * Each folder keeps its own registry, so its servers stay with it when it is
 * added or removed. Here they are read as one list: a server in an added folder
 * is called `<id>@<folder>`, which every route and the agent tool accept back.
 */

import { getEffectiveAddedFolders, getEffectiveWorkspaceRoot } from '../runtime/path-access.js';
import { listDevServerStatuses } from './manager.js';
import { getDevServerDefinition } from './registry.js';

/** @typedef {import('../workspace/folders.js').WorkspaceFolder} WorkspaceFolder */

/**
 * The registry a server id belongs to. Ids without a folder are the main folder's.
 * @param {string} ref
 * @returns {Promise<{ root: string, id: string, folder: WorkspaceFolder | null }>}
 */
export async function resolveDevServerRef(ref) {
  const root = getEffectiveWorkspaceRoot();
  const at = ref.lastIndexOf('@');
  const folder = at > 0 ? getEffectiveAddedFolders().find((candidate) => candidate.id === ref.slice(at + 1)) : undefined;
  if (!folder || await getDevServerDefinition(root, ref)) return { root, id: ref, folder: null };
  return { root: folder.path, id: ref.slice(0, at), folder };
}

/**
 * Where a new server goes: `folder` is a folder id (or `@id`), empty for the main one.
 * @param {unknown} value
 * @returns {{ root: string, folder: WorkspaceFolder | null }}
 */
export function resolveDevServerFolder(value) {
  const root = getEffectiveWorkspaceRoot();
  const id = typeof value === 'string' ? value.trim().replace(/^@/, '') : '';
  if (!id || id === '.') return { root, folder: null };
  const folders = getEffectiveAddedFolders();
  const folder = folders.find((candidate) => candidate.id === id.toLowerCase());
  if (!folder) {
    const known = folders.map((candidate) => candidate.id).join(', ');
    throw new Error(`No folder "${id}" in this workspace.${known ? ` Folders: ${known}.` : ''}`);
  }
  return { root: folder.path, folder };
}

/** @param {string} id @param {WorkspaceFolder | null} folder */
export function devServerRef(id, folder) {
  return folder ? `${id}@${folder.id}` : id;
}

/** Every folder's servers, main first. A folder that cannot be read never hides the others. */
export async function listWorkspaceDevServers() {
  const listed = await listDevServerStatuses(getEffectiveWorkspaceRoot());
  const added = await Promise.all(getEffectiveAddedFolders().map(async (folder) => {
    try {
      const { servers } = await listDevServerStatuses(folder.path);
      // A folder with nothing configured has only a placeholder row; one for the main folder is enough.
      return servers.filter((server) => server.def).map((server) => ({
        ...server,
        id: devServerRef(server.id, folder),
        folder: { id: folder.id, name: folder.name, path: folder.path },
      }));
    } catch {
      return [];
    }
  }));
  const extra = added.flat();
  return { servers: [...(extra.length ? listed.servers.filter((server) => server.def) : listed.servers), ...extra] };
}
