import { ISSUE_ACTIVITY_CAP, type IssueCard, type IssueComment, type IssueGithubLink } from '../types';

export interface GithubTimelineItem {
  id: string;
  at: number;
  actor: string;
  kind: string;
  data?: Record<string, string>;
  body?: string;
  editedAt?: number;
}

export function timelineKey(link: Pick<IssueGithubLink, 'url' | 'repo' | 'number'>): string {
  return (link.url || `${link.repo ?? ''}#${link.number}`).toLowerCase();
}

// Only new, locally authored comments enter the outbox. Never infer authorship
// from a remote login, a legacy body, or a user-provided display name.
export function nativeBody(comment: IssueComment): string {
  const prefix = comment.authorKind === 'agent' ? '**Minnow agent**\n\n' : '';
  return `${prefix}${comment.githubOriginalBody ?? comment.body}\n\n<!-- minnow-comment:v1:${comment.id} -->`;
}

export function pendingComments(issue: IssueCard, source: string): IssueComment[] {
  return (issue.comments ?? []).filter(comment => !comment.githubSource &&
    Array.isArray(comment.githubPosts) && !comment.githubPosts.includes(source));
}

export function markDelivered(comment: IssueComment, source: string) {
  if (comment.githubPosts && !comment.githubPosts.includes(source)) comment.githubPosts.push(source);
}

// Replace just this repo's imported discussion, so edits and deletions converge
// without turning them into local writes or relaying strangers' posts to replicas.
export function mergeTimeline(issue: IssueCard, source: string, timeline: GithubTimelineItem[]) {
  const comments = (issue.comments ?? []).filter(c => c.githubSource !== source);
  const events = new Map((issue.activity ?? []).map(event => [event.id, event]));
  const local = new Map(comments.filter(c => c.githubPosts).map(c => [c.id, c]));
  const delivered = new Map<string, IssueComment>();
  for (const comment of local.values()) {
    const receipt = comment.githubDeliveries?.find(d => d.source === source);
    if (receipt) delivered.set(receipt.id, comment);
  }
  for (const item of new Map(timeline.map(row => [row.id, row])).values()) {
    const id = 'github:' + item.id;
    const actor = '@' + item.actor;
    if (item.kind !== 'comment') {
      events.set(id, { id, at: item.at, actor, actorKind: 'user', kind: 'GitHub ' + item.kind, data: item.data });
      continue;
    }
    if (!item.body?.trim()) continue;
    const body = item.body.replace(/\r\n/g, '\n').trim();
    const marker = /\n\n<!-- minnow-comment:v1:([\w-]+) -->$/.exec(body);
    const agent = marker && body.startsWith('**Minnow agent**\n\n');
    const content = marker ? body.slice(0, marker.index) : body;
    const message = agent ? content.slice('**Minnow agent**\n\n'.length) : content;
    const sent = delivered.get(item.id) ?? (marker && local.get(marker[1]));
    if (sent) {
      const receipt = sent.githubDeliveries?.find(d => d.source === source);
      const echo = nativeBody(sent).replace(/\r\n/g, '\n') === body;
      // A marker alone is not authority to replace a pending post. Once
      // bound, match the GitHub node even if an edit removes the marker.
      if (receipt ? receipt.id === item.id : echo || sent.githubPosts?.includes(source)) {
        markDelivered(sent, source);
        if (!receipt) (sent.githubDeliveries ??= []).push({ source, id: item.id, actor });
        const editedAt = item.editedAt ?? item.at;
        if ((!echo || item.editedAt) && message.trim() && editedAt >= (sent.editedAt ?? 0)) {
          sent.githubOriginalBody ??= sent.body;
          sent.body = message;
          sent.editedAt = editedAt;
        }
        continue;
      }
    }
    comments.push({
      id, githubSource: source, author: actor, authorKind: agent ? 'agent' : 'user',
      body: message,
      createdAt: item.at, ...(item.editedAt ? { editedAt: item.editedAt } : {}),
    });
  }
  if (issue.comments || comments.length) issue.comments = comments.sort((a, b) => a.createdAt - b.createdAt);
  if (events.size) issue.activity = [...events.values()].sort((a, b) => a.at - b.at).slice(-ISSUE_ACTIVITY_CAP);
}
