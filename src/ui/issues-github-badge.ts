import type { IssueCard } from '../types';
import { issueNeedsGithubPush } from '../issues/github-sync-plan';
import { issueGithubSlug } from '../issues/repo-scope';

/** Local sync watermarks; remote changes become known when synchronization runs. */
export function createIssueGithubSyncBadge(
  issue: IssueCard,
  mirrorEnabled: boolean,
  hasConflict = false,
): HTMLElement | null {
  const caption = hasConflict ? 'Conflict'
    : issueNeedsGithubPush(issue) ? 'Needs push'
    : !issue.github && mirrorEnabled ? 'Not synced' : '';
  const links = issue.github ? [issue.github, ...(issue.githubReplicas ?? [])] : [];
  const different = links.length > 1 || (issue.github && !issue.id.endsWith('-' + issue.github.number));
  if (!caption && !different) return null;
  const badge = document.createElement('span');
  if (different) {
    const reference = document.createElement('span');
    reference.className = 'issues-github-reference';
    reference.textContent = links.map(link => '#' + link.number).join(' · ');
    reference.title = links.map(github => issueGithubSlug({ github }) + '#' + github.number).join(', ');
    reference.setAttribute('aria-label', 'GitHub ' + reference.title);
    if (!caption) return reference;
    const group = document.createElement('span');
    group.append(reference, document.createTextNode(' '), badge);
  }
  badge.className = 'issues-github-sync-badge';
  badge.textContent = `GitHub · ${caption}`;
  badge.title = hasConflict ? 'GitHub sync conflict — open the issue to resolve'
    : issue.github ? 'Local changes have not been synced to GitHub'
    : 'This issue has not been synced to GitHub';
  badge.setAttribute('aria-label', badge.title);
  return badge.parentElement ?? badge;
}
