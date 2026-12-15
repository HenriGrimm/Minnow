export function repoIdInWorkspace(folderId: string | undefined, id: string): string;
export function repoIdInFolder(folderId: string | undefined, id: string): string;
export function issueMatchesRepo(
  repos: readonly string[] | undefined,
  folderId: string | undefined,
  wanted: string,
): boolean;
