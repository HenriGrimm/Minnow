import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readResource, updateIssuesResource } from '../config/store.js';
import { validateIssuesState, normalizeWorkspacePath, normalizeIssueRepoIds } from '../config/validators.js';
import { discoverWorkspaceRepos } from '../workspace/repos.js';
import { getAddedFolders, getWorkspaceFolders } from '../workspace/folders.js';
import { findFolder, folderLabel, unknownFolderMessage } from '../brain/folders.js';
import { issueMatchesRepo, repoIdInFolder } from '../../src/lib/issue-folder-repos.mjs';

const text = { type: 'string', minLength: 1 };
const fields = {
  title: text, description: { type: 'string' }, type: text, status: text, priority: text,
  labels: { type: 'array', items: text }, project_id: { type: ['string', 'null'] },
  repos: { type: 'array', items: text, description: 'Repo ids this issue targets when the workspace folder holds several repos; [] clears.' },
};

const folderField = { ...text, description: 'Added workspace folder to file it in, e.g. "@api" (default: the main folder). Its repos ids are then relative to that folder.' };

/**
 * Reject repo ids the issue's folder does not have (any id passes when discovery
 * finds none). Ids the issue already has stay valid after their folder is gone.
 */
async function validateRepoIds(ids, workspace, kept = []) {
  if (ids.every(id => kept.includes(id))) return;
  const known = (await discoverWorkspaceRepos(workspace, { folders: getAddedFolders(workspace) })).map(repo => repo.id);
  if (!known.length) return;
  const unknown = ids.filter(id => !known.includes(id) && !kept.includes(id));
  if (unknown.length) throw new Error(`Unknown repo ${unknown.join(', ')}; this workspace has: ${known.join(', ')}`);
}
function tool(name, description, properties = {}, required = [], readOnly = true) {
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
    annotations: { readOnlyHint: readOnly, destructiveHint: name === 'issue_edit', openWorldHint: false } };
}
export const issueHubTools = [
  tool('issue_list', 'List/search issues in the connected workspace. Includes closed issues when requested; returns compact rows and pagination.', {
    query: { type: 'string' }, status: text, project_id: text, include_closed: { type: 'boolean' },
    repo: { type: 'string', description: 'Repo id filter; issues with no repo set match every repo.' },
    limit: { type: 'integer', minimum: 1, maximum: 100 }, offset: { type: 'integer', minimum: 0 },
  }),
  tool('issue_get', 'Read one workspace issue, including description, comments and links.', { issue_id: text }, ['issue_id']),
  tool('issue_create', 'Create an issue in the connected workspace. Read issue_taxonomy for valid type/status/priority ids.', { ...fields, folder: folderField }, ['title'], false),
  tool('issue_edit', 'Edit a workspace issue. Optional expected_updated_at rejects stale edits. project_id:null clears its project.', {
    issue_id: text, ...fields, expected_updated_at: { type: 'number' },
  }, ['issue_id'], false),
  tool('issue_comment', 'Append an external agent comment to a workspace issue.', { issue_id: text, body: text, author: text }, ['issue_id', 'body'], false),
  tool('issue_projects', 'List Minnow’s shared issue project catalog.'),
  tool('issue_taxonomy', 'Read configured issue types, statuses and priorities.'),
];

function normalize(value) {
  const result = String(value ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[a-z]:/i.test(result) ? result.toLowerCase() : result;
}

function markSyncedChange(issue) {
  if (issue.github) {
    issue.updatedAt = Math.max(issue.updatedAt,
      (issue.github.localChangedAt ?? 0) + 1, (issue.github.localUpdatedAt ?? 0) + 1);
    issue.github.localChangedAt = issue.updatedAt;
  }
}

export async function callIssueHubTool(name, args, workspace) {
  const taxonomy = await readResource('issues-taxonomy');
  // Issues stay in their own folder; the workspace shows those of all its folders.
  const folders = getWorkspaceFolders(workspace);
  const homes = new Map([[normalize(workspace), folders.find(folder => folder.isMain)],
    ...folders.filter(folder => !folder.isMain).map(folder => [normalize(folder.path), folder])]);
  const homeOf = row => homes.get(normalize(row.workspacePath));
  const belongs = row => homes.has(normalize(row.workspacePath));
  const find = state => {
    const issue = state.issues.find(row => row.id === args.issue_id && belongs(row));
    if (!issue) throw new Error('Issue not found in the connected workspace.');
    return issue;
  };
  if (name === 'issue_taxonomy') return taxonomy;
  if (['issue_list', 'issue_get', 'issue_projects'].includes(name)) {
    const state = validateIssuesState(await readResource('issues'));
    if (name === 'issue_get') return find(state);
    if (name === 'issue_projects') return state.projects ?? [];
    const closed = new Set(taxonomy.statuses.filter(row => row.isClosed).map(row => row.id));
    const query = (args.query ?? '').toLowerCase();
    const rows = state.issues.filter(row => belongs(row)
      && (!args.status || row.status === args.status)
      && (!args.project_id || row.projectId === args.project_id)
      && (!args.repo || issueMatchesRepo(row.repos, homeOf(row)?.id, args.repo))
      && (args.include_closed || args.status || !closed.has(row.status))
      && (!query || `${row.id} ${row.title} ${row.description}`.toLowerCase().includes(query)))
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
    const offset = args.offset ?? 0, limit = args.limit ?? 30;
    return { total: rows.length, offset, limit, issues: rows.slice(offset, offset + limit).map(
      ({ id, title, status, type, priority, labels, projectId, repos, updatedAt, workspacePath }) => ({ id, title, status, type, priority, labels, projectId, ...(repos?.length ? { repos } : {}),
        ...(folders.length > 1 ? { folder: folderLabel(homeOf({ workspacePath })) } : {}), updatedAt }),
    ) };
  }
  let home = folders.find(folder => folder.isMain);
  if (args.folder !== undefined) {
    home = findFolder(args.folder, folders);
    if (!home) throw new Error(unknownFolderMessage(args.folder, folders));
  }
  let kept;
  if (name === 'issue_edit' && args.repos !== undefined) {
    const issue = find(validateIssuesState(await readResource('issues')));
    home = homeOf(issue);
    kept = issue.repos;
  }
  const homePath = !home || home.isMain ? workspace : home.path;
  const repoIds = args.repos === undefined ? undefined
    : normalizeIssueRepoIds(args.repos).map(id => repoIdInFolder(home?.id, id));
  if (repoIds) await validateRepoIds(repoIds, homePath, kept);
  let result;
  await updateIssuesResource(state => {
    const now = Date.now();
    if (name === 'issue_comment') {
      const issue = find(state);
      if (!args.body.trim()) throw new Error('Comment body must not be blank.');
      const comment = { id: randomUUID(), authorKind: 'agent', body: args.body.trim(), author: args.author ?? 'External agent', createdAt: now };
      if (!comment.body.includes('/api/issues/attachments')) comment.githubPosts = [];
      issue.comments = [...(issue.comments ?? []), comment];
      issue.updatedAt = Math.max(now, issue.updatedAt + 1);
      markSyncedChange(issue);
      result = comment;
      return state;
    }
    const patch = {};
    for (const [field, group] of [['type', 'types'], ['status', 'statuses'], ['priority', 'priorities']]) {
      if (args[field] !== undefined) {
        if (!taxonomy[group].some(row => row.id === args[field])) throw new Error(`Invalid ${field}; use issue_taxonomy to discover valid ids.`);
        patch[field] = args[field];
      }
    }
    if (args.title !== undefined) {
      if (!args.title.trim()) throw new Error('Title must not be blank.');
      patch.title = args.title.trim();
    }
    if (args.description !== undefined) patch.description = args.description;
    if (args.labels !== undefined) patch.labels = [...new Set(args.labels.map(label => label.trim()).filter(Boolean))];
    if (args.project_id !== undefined) {
      if (args.project_id !== null && !(state.projects ?? []).some(row => row.id === args.project_id)) throw new Error('Project not found.');
      patch.projectId = args.project_id ?? undefined;
    }
    if (repoIds) patch.repos = repoIds.length ? repoIds : undefined;
    if (name === 'issue_create') {
      const key = normalizeWorkspacePath(homePath);
      const existingKey = Object.keys(state.workspaces).find(value => normalize(value) === normalize(key)) ?? key;
      const segments = path.basename(homePath).replace(/([a-z])([A-Z])/g, '$1 $2').split(/[-_.\s]+/).filter(Boolean);
      const suggested = (segments.length > 1
        ? segments.map(segment => segment.replace(/[^a-z0-9]/gi, '')[0] ?? '').join('')
        : (segments[0] ?? '').replace(/[^a-z0-9]/gi, '').slice(0, 3)).toUpperCase().slice(0, 10);
      const config = state.workspaces[existingKey] ?? { projectKey: suggested.length >= 2 ? suggested : 'ISS', nextId: 1 };
      let id;
      do { id = `${config.projectKey}-${config.nextId++}`; } while (state.issues.some(row => row.id === id));
      state.workspaces[existingKey] = config;
      const status = taxonomy.statuses.find(row => row.role === 'backlog')?.id;
      if (!status && !patch.status) throw new Error('Configure a backlog status in Settings → Issues.');
      result = { id, title: args.title.trim(), description: '', type: taxonomy.types.find(row => row.id === 'task')?.id ?? taxonomy.types[0].id,
        priority: taxonomy.priorities.find(row => row.id === 'none')?.id ?? taxonomy.priorities[0].id,
        status, labels: [], workspacePath: homePath, source: 'agent', createdAt: now, updatedAt: now, ...patch };
      state.issues.push(result);
    } else if (name === 'issue_edit') {
      const issue = find(state);
      if (args.expected_updated_at !== undefined && args.expected_updated_at !== issue.updatedAt) throw new Error('Issue changed; read it again before editing.');
      if (!Object.keys(patch).length) throw new Error('Provide at least one field to edit.');
      const changed = Object.entries(patch).some(([field, value]) =>
        JSON.stringify(issue[field]) !== JSON.stringify(value));
      Object.assign(issue, patch, { updatedAt: Math.max(now, issue.updatedAt + 1) });
      if (changed) markSyncedChange(issue);
      result = issue;
    } else throw new Error('Unknown issue tool.');
    return state;
  });
  return result;
}
