/** Current branch per folder for lists that name several folders at once. */

import { fetchWorkspaceRepos, resolveRepoForPath } from '../state/workspace-repos';

const TTL_MS = 15_000;
const cache = new Map<string, { at: number; value: Promise<string> }>();

/** Empty for a folder without Git. */
export function gitBranchForPath(path: string): Promise<string> {
  const hit = cache.get(path);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
  const value = (async () => {
    const repo = resolveRepoForPath(path, await fetchWorkspaceRepos());
    if (!repo) return '';
    const { gitStatus } = await import('../state/git-api');
    const status = await gitStatus(repo.absPath, AbortSignal.timeout(10_000));
    return status.ok ? status.branch ?? '' : '';
  })().catch(() => '');
  cache.set(path, { at: Date.now(), value });
  return value;
}
