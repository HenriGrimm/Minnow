/**
 * Repo ids on issues, in a workspace with several folders.
 *
 * An issue's repo ids are relative to the folder it is stored in: `.` on an
 * issue of `api` is api's own repo. The workspace calls that same repo `@api`.
 * Shared by the issue tools (renderer) and the MCP hub (server).
 */

const MAIN = '.';

/** `.` of folder `api` → `@api`; `services/auth` → `@api/services/auth`. */
export function repoIdInWorkspace(folderId, id) {
  if (!folderId || folderId === MAIN || id.startsWith('@')) return id;
  return id === MAIN ? `@${folderId}` : `@${folderId}/${id}`;
}

/** The reverse. An id in another folder comes back unchanged. */
export function repoIdInFolder(folderId, id) {
  if (!folderId || folderId === MAIN) return id;
  const own = `@${folderId}`;
  if (id === own) return MAIN;
  return id.startsWith(`${own}/`) ? id.slice(own.length + 1) : id;
}

/**
 * Whether an issue stored in `folderId` concerns a repo of the workspace. An
 * issue that names no repo concerns every repo of its own folder.
 */
export function issueMatchesRepo(repos, folderId, wanted) {
  if (repos?.length) return repos.some((id) => repoIdInWorkspace(folderId, id) === wanted);
  if (!folderId || folderId === MAIN) return !wanted.startsWith('@');
  return wanted === `@${folderId}` || wanted.startsWith(`@${folderId}/`);
}
