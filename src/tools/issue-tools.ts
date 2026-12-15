import {
  addIssue,
  appendIssueLinks,
  collectIssues,
  deleteIssue,
  deleteIssues,
  findIssueById,
  getIssuesSnapshot,
  getNextIssueIdPreview,
  getWorkspaceProjectKey,
  isIssuePriority,
  isIssueRelationKind,
  isIssueStatus,
  isIssueType,
  normalizeIssueCodeRef,
  normalizeIssueGitLink,
  normalizeIssueIssueRef,
  updateIssue,
} from '../state/issues-store.ts';
import { formatAllowedIds } from '../issues/taxonomy.ts';
import { parseKeyedIssueId } from '../issues/project-key.ts';
import {
  projectIssuePage,
  workspaceFolderLabel,
  resolveIncludeClosedIssues,
  resolveIssueFields,
  resolveIssueLimit,
  resolveIssueOffset,
} from './issue-fields.ts';
import { getIssuesTaxonomySync } from '../state/issues-taxonomy-store.ts';
import { getWorkspacePath } from '../state/workspace.ts';
import { folderAtPath, getWorkspaceFolders, type WorkspaceFolder } from '../state/workspace-folders.ts';
import { fetchWorkspaceRepos } from '../state/workspace-repos.ts';
import { repoIdInFolder } from '../lib/issue-folder-repos.mjs';
import { workspacePathsEqual } from '../lib/normalize-workspace-path.ts';
import { normalizeIssueRepoIds } from '../issues/repo-scope.ts';
import type {
  IssueCodeRef,
  IssueGitLink,
  IssueIssueRef,
  IssuePriority,
  IssueStatus,
  IssueType,
} from '../types.ts';

export type ValidateIssueAddResult =
  | {
      ok: true;
      title: string;
      description: string;
      type: IssueType;
      priority: IssuePriority;
      status?: IssueStatus;
      labels: string[];
      repos: string[];
    }
  | { ok: false; error: string };

/** Repo ids from a tool argument (`repos` array). */
function parseRepoIdsArg(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  return Array.isArray(raw) ? normalizeIssueRepoIds(raw) : [];
}

/**
 * Reject repo ids the issue's folder does not have. Accepts anything when the
 * repo list is unavailable (server off), so a slow lookup never blocks filing,
 * and keeps ids the issue already has when their folder has left the workspace.
 */
async function unknownRepoError(
  ids: string[] | undefined,
  home?: Pick<WorkspaceFolder, 'isMain' | 'path'>,
  kept: readonly string[] = [],
): Promise<string | null> {
  if (!ids?.length) return null;
  const repos = await fetchWorkspaceRepos(home && !home.isMain ? { workspacePath: home.path } : undefined);
  if (!repos.length) return null;
  const unknown = ids.filter((id) => !kept.includes(id) && !repos.some((repo) => repo.id === id));
  if (!unknown.length) return null;
  return `Error: unknown repo ${unknown.map((id) => `"${id}"`).join(', ')}; this workspace has: ${repos.map((repo) => repo.id).join(', ')}`;
}

/** The folder named by a tool's `folder` argument: `@api`, its id, name or path. Mirrors `server/brain/folders.js`. */
function findFolderArg(raw: unknown): WorkspaceFolder | undefined {
  const folders = getWorkspaceFolders();
  const wanted = String(raw).trim();
  const lower = wanted.replace(/^@/, '').toLowerCase();
  return folders.find((folder) => !folder.isMain && folder.id.toLowerCase() === lower)
    ?? folders.find((folder) => folder.isMain && (wanted === '.' || lower === folder.name.toLowerCase()))
    ?? folders.find((folder) => folder.name.toLowerCase() === lower)
    ?? folders.find((folder) => workspacePathsEqual(folder.path, wanted))
    ?? (lower === 'main' ? folders.find((folder) => folder.isMain) : undefined);
}

// ── Add ──────────────────────────────────────────────────────────────────────

/** Validate issue_add arguments (exported for tests). */
export function validateIssueAddArgs(args: Record<string, unknown>): ValidateIssueAddResult {
  const title = typeof args.title === 'string' ? args.title.trim() : '';
  if (!title) return { ok: false, error: 'Error: issue_add requires "title"' };
  if (args.issue_id !== undefined) {
    const id = typeof args.issue_id === 'string' ? args.issue_id.trim() : '';
    const parsed = parseKeyedIssueId(id);
    if (!parsed || !Number.isSafeInteger(parsed.number) || parsed.number < 1) {
      return { ok: false, error: 'Error: issue_id must use KEY-number format (e.g. MIN-12); omit it to allocate an ID. Use issue_update to edit an existing issue.' };
    }
    if (findIssueById(id)) {
      return { ok: false, error: `Error: Issue ID ${id} already exists. Use issue_update with this issue_id to change status, priority, or other fields; issue_add only creates new issues. Do not create a replacement ID.` };
    }
  }
  let status: IssueStatus | undefined;
  if (args.status !== undefined) {
    const raw = typeof args.status === 'string' ? args.status.trim() : '';
    if (!isIssueStatus(raw)) {
      return { ok: false, error: `Error: status must be one of: ${formatAllowedIds(getIssuesTaxonomySync().statuses)} (configure in Settings → Issues)` };
    }
    status = raw as IssueStatus;
  }
  const description = typeof args.description === 'string' ? args.description.trim() : '';
  const typeRaw = typeof args.type === 'string' ? args.type.trim() : 'task';
  if (!isIssueType(typeRaw)) {
    const taxonomy = getIssuesTaxonomySync();
    return {
      ok: false,
      error: `Error: type must be one of: ${formatAllowedIds(taxonomy.types)} (configure in Settings → Issues)`,
    };
  }
  const priorityRaw = typeof args.priority === 'string' ? args.priority.trim() : 'none';
  if (!isIssuePriority(priorityRaw)) {
    const taxonomy = getIssuesTaxonomySync();
    return {
      ok: false,
      error: `Error: priority must be one of: ${formatAllowedIds(taxonomy.priorities)} (configure in Settings → Issues)`,
    };
  }
  const labels = Array.isArray(args.labels)
    ? args.labels
        .filter((l): l is string => typeof l === 'string' && l.trim().length > 0)
        .map((l) => l.trim())
    : [];
  return { ok: true, title, description, type: typeRaw, priority: priorityRaw, labels, status, repos: parseRepoIdsArg(args.repos) ?? [] };
}

export type ValidateIssueUpdateResult =
  | { ok: true; issueId: string; patch: Parameters<typeof updateIssue>[1] }
  | { ok: false; error: string };

// ── Update ───────────────────────────────────────────────────────────────────

/** Validate issue_update arguments (exported for tests). */
export function validateIssueUpdateArgs(args: Record<string, unknown>): ValidateIssueUpdateResult {
  const issueId =
    typeof args.issue_id === 'string'
      ? args.issue_id.trim()
      : typeof args.issueId === 'string'
        ? args.issueId.trim()
        : '';
  if (!issueId) return { ok: false, error: 'Error: issue_update requires "issue_id"' };

  const patch: Parameters<typeof updateIssue>[1] = {};
  if (typeof args.title === 'string') patch.title = args.title;
  if (typeof args.description === 'string') patch.description = args.description;
  if (typeof args.notes === 'string') patch.notes = args.notes;
  if (typeof args.plan_path === 'string' && args.plan_path.trim()) {
    patch.planPath = args.plan_path.trim();
  }
  if (typeof args.type === 'string' && args.type.trim()) {
    if (!isIssueType(args.type.trim())) {
      const taxonomy = getIssuesTaxonomySync();
      return {
        ok: false,
        error: `Error: type must be one of: ${formatAllowedIds(taxonomy.types)} (configure in Settings → Issues)`,
      };
    }
    patch.type = args.type.trim() as IssueType;
  }
  if (typeof args.status === 'string' && args.status.trim()) {
    if (!isIssueStatus(args.status.trim())) {
      const taxonomy = getIssuesTaxonomySync();
      return {
        ok: false,
        error: `Error: status must be one of: ${formatAllowedIds(taxonomy.statuses)} (configure in Settings → Issues)`,
      };
    }
    patch.status = args.status.trim() as IssueStatus;
  }
  if (typeof args.priority === 'string' && args.priority.trim()) {
    if (!isIssuePriority(args.priority.trim())) {
      const taxonomy = getIssuesTaxonomySync();
      return {
        ok: false,
        error: `Error: priority must be one of: ${formatAllowedIds(taxonomy.priorities)} (configure in Settings → Issues)`,
      };
    }
    patch.priority = args.priority.trim() as IssuePriority;
  }
  if (Array.isArray(args.labels)) {
    patch.labels = args.labels
      .filter((l): l is string => typeof l === 'string' && l.trim().length > 0)
      .map((l) => l.trim());
  }
  const repos = parseRepoIdsArg(args.repos);
  if (repos !== undefined) patch.repos = repos;

  if (
    patch.repos === undefined &&
    patch.title === undefined &&
    patch.description === undefined &&
    patch.notes === undefined &&
    patch.planPath === undefined &&
    patch.type === undefined &&
    patch.status === undefined &&
    patch.priority === undefined &&
    patch.labels === undefined
  ) {
    return { ok: false, error: 'Error: issue_update requires at least one field to change' };
  }

  return { ok: true, issueId, patch };
}

export type ValidateIssueDeleteResult =
  | { ok: true; issueIds: string[] }
  | { ok: false; error: string };

// ── Delete ───────────────────────────────────────────────────────────────────

/** Validate issue_delete arguments (exported for tests). */
export function validateIssueDeleteArgs(args: Record<string, unknown>): ValidateIssueDeleteResult {
  const ids: string[] = [];
  const single =
    typeof args.issue_id === 'string'
      ? args.issue_id.trim()
      : typeof args.issueId === 'string'
        ? args.issueId.trim()
        : '';
  if (single) ids.push(single);

  const rawIds = args.issue_ids ?? args.issueIds;
  if (rawIds !== undefined) {
    if (!Array.isArray(rawIds)) {
      return { ok: false, error: 'Error: issue_ids must be an array' };
    }
    for (const item of rawIds) {
      if (typeof item === 'string' && item.trim()) ids.push(item.trim());
    }
  }

  if (ids.length === 0) {
    return { ok: false, error: 'Error: issue_delete requires "issue_id" or "issue_ids"' };
  }

  return { ok: true, issueIds: [...new Set(ids)] };
}

export type ValidateIssueLinkResult =
  | {
      ok: true;
      issueId: string;
      codeRefs: IssueCodeRef[];
      gitLinks: Array<Omit<IssueGitLink, 'addedAt'> & { addedAt?: number }>;
      chatId?: string;
      issueRefs: IssueIssueRef[];
    }
  | { ok: false; error: string };

function parseCodeRefArg(raw: unknown): IssueCodeRef | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const path =
    typeof obj.path === 'string'
      ? obj.path
      : typeof obj.workspacePath === 'string'
        ? obj.workspacePath
        : '';
  if (!path.trim()) return null;
  const startLine =
    typeof obj.start_line === 'number'
      ? obj.start_line
      : typeof obj.startLine === 'number'
        ? obj.startLine
        : undefined;
  const endLine =
    typeof obj.end_line === 'number'
      ? obj.end_line
      : typeof obj.endLine === 'number'
        ? obj.endLine
        : undefined;
  const snippet = typeof obj.snippet === 'string' ? obj.snippet : undefined;
  const note = typeof obj.note === 'string' ? obj.note : undefined;
  return normalizeIssueCodeRef({ path, startLine, endLine, snippet, note });
}

function parseGitLinkArg(
  raw: unknown,
): (Omit<IssueGitLink, 'addedAt'> & { addedAt?: number }) | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const kind = typeof obj.kind === 'string' ? obj.kind : '';
  const ref = typeof obj.ref === 'string' ? obj.ref : '';
  const normalized = normalizeIssueGitLink({
    kind: kind as IssueGitLink['kind'],
    ref,
    url: typeof obj.url === 'string' ? obj.url : undefined,
    title: typeof obj.title === 'string' ? obj.title : undefined,
    repo: typeof obj.repo === 'string' ? obj.repo : undefined,
  });
  return normalized;
}

function parseIssueRefArg(raw: unknown): IssueIssueRef | null {
  if (typeof raw === 'string') {
    return normalizeIssueIssueRef(raw);
  }
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const issueId =
    typeof obj.issue_id === 'string'
      ? obj.issue_id
      : typeof obj.issueId === 'string'
        ? obj.issueId
        : '';
  if (!issueId.trim()) return null;
  const kindRaw = typeof obj.kind === 'string' ? obj.kind.trim() : 'related';
  if (!isIssueRelationKind(kindRaw)) return null;
  return normalizeIssueIssueRef({
    issueId: issueId.trim(),
    kind: kindRaw,
    note: typeof obj.note === 'string' ? obj.note : undefined,
  });
}

/** Count issue refs that can be applied (target exists, not a self-link). */
function countApplicableIssueRefs(sourceId: string, refs: IssueIssueRef[]): number {
  let count = 0;
  for (const ref of refs) {
    if (ref.issueId === sourceId) continue;
    if (!findIssueById(ref.issueId)) continue;
    count += 1;
  }
  return count;
}

// ── Link ─────────────────────────────────────────────────────────────────────

/** Validate issue_link arguments (append-only; exported for tests). */
export function validateIssueLinkArgs(args: Record<string, unknown>): ValidateIssueLinkResult {
  const issueId =
    typeof args.issue_id === 'string'
      ? args.issue_id.trim()
      : typeof args.issueId === 'string'
        ? args.issueId.trim()
        : '';
  if (!issueId) return { ok: false, error: 'Error: issue_link requires "issue_id"' };

  const codeRefs: IssueCodeRef[] = [];
  const codeRaw = args.code_refs ?? args.codeRefs;
  if (codeRaw !== undefined) {
    if (!Array.isArray(codeRaw)) {
      return { ok: false, error: 'Error: code_refs must be an array' };
    }
    for (const item of codeRaw) {
      const ref = parseCodeRefArg(item);
      if (!ref) {
        return {
          ok: false,
          error: 'Error: each code_ref needs path (and optional start_line/end_line)',
        };
      }
      codeRefs.push(ref);
    }
  }

  const gitLinks: Array<Omit<IssueGitLink, 'addedAt'> & { addedAt?: number }> = [];
  const gitRaw = args.git_links ?? args.gitLinks;
  if (gitRaw !== undefined) {
    if (!Array.isArray(gitRaw)) {
      return { ok: false, error: 'Error: git_links must be an array' };
    }
    for (const item of gitRaw) {
      const link = parseGitLinkArg(item);
      if (!link) {
        return {
          ok: false,
          error:
            'Error: each git_link needs kind (commit|branch|pr|github-issue) and ref',
        };
      }
      gitLinks.push(link);
    }
  }

  const chatId =
    typeof args.chat_id === 'string'
      ? args.chat_id.trim()
      : typeof args.chatId === 'string'
        ? args.chatId.trim()
        : '';

  const issueRefs: IssueIssueRef[] = [];
  const issueRaw = args.issue_refs ?? args.issueRefs;
  if (issueRaw !== undefined) {
    if (!Array.isArray(issueRaw)) {
      return { ok: false, error: 'Error: issue_refs must be an array' };
    }
    for (const item of issueRaw) {
      if (typeof item === 'string') {
        const ref = normalizeIssueIssueRef(item);
        if (!ref) {
          return { ok: false, error: 'Error: each issue_ref must be an issue id or object' };
        }
        issueRefs.push(ref);
        continue;
      }
      if (!item || typeof item !== 'object') {
        return { ok: false, error: 'Error: each issue_ref must be an issue id or object' };
      }
      const obj = item as Record<string, unknown>;
      const targetId =
        typeof obj.issue_id === 'string'
          ? obj.issue_id.trim()
          : typeof obj.issueId === 'string'
            ? obj.issueId.trim()
            : '';
      if (!targetId) {
        return { ok: false, error: 'Error: each issue_ref object needs issue_id' };
      }
      const kindRaw = typeof obj.kind === 'string' ? obj.kind.trim() : 'related';
      if (typeof obj.kind === 'string' && obj.kind.trim() && !isIssueRelationKind(kindRaw)) {
        return {
          ok: false,
          error: `Error: issue_ref kind must be one of: related, blocks, blocked-by, duplicate-of, parent, sub-issue`,
        };
      }
      const ref = parseIssueRefArg(item);
      if (!ref) {
        return { ok: false, error: 'Error: each issue_ref must be an issue id or object' };
      }
      issueRefs.push(ref);
    }
  }

  if (codeRefs.length === 0 && gitLinks.length === 0 && !chatId && issueRefs.length === 0) {
    return {
      ok: false,
      error: 'Error: issue_link requires code_refs, git_links, chat_id, and/or issue_refs',
    };
  }

  return {
    ok: true,
    issueId,
    codeRefs,
    gitLinks,
    chatId: chatId || undefined,
    issueRefs,
  };
}

// ── Execute ──────────────────────────────────────────────────────────────────

/** Execute issue_add / issue_update / issue_link / issue_get_state / issue_delete. */
export async function executeIssueTool(
  name: string,
  args: Record<string, unknown>,
): Promise<string> {
  if (name === 'issue_add') {
    const validated = validateIssueAddArgs(args);
    if (validated.ok === false) return validated.error;
    const issueId =
      typeof args.issue_id === 'string' && args.issue_id.trim()
        ? args.issue_id.trim()
        : undefined;
    const parentId = typeof args.parent_id === 'string' ? args.parent_id.trim() : '';
    const projectId = typeof args.project_id === 'string' ? args.project_id.trim() : '';
    const named = args.folder != null && String(args.folder).trim() !== '';
    const home = named ? findFolderArg(args.folder) : undefined;
    if (named && !home) {
      return `Error: unknown folder "${String(args.folder).trim()}"; this workspace has: ${getWorkspaceFolders().map(workspaceFolderLabel).join(', ')}`;
    }
    const repos = validated.repos.map((id) => repoIdInFolder(home?.id, id));
    const repoError = await unknownRepoError(repos, home);
    if (repoError) return repoError;
    let card;
    try {
      card = addIssue(
        {
          title: validated.title,
          description: validated.description,
          type: validated.type,
          priority: validated.priority,
          status: validated.status,
          labels: validated.labels,
          workspacePath: home && !home.isMain ? home.path : getWorkspacePath(),
          source: 'agent',
          ...(parentId ? { parentId } : {}),
          ...(projectId ? { projectId } : {}),
          ...(repos.length ? { repos } : {}),
        },
        issueId,
      );
    } catch (err) {
      return `Error: ${err instanceof Error ? err.message : String(err)}`;
    }
    return JSON.stringify(card, null, 2);
  }

  if (name === 'issue_update') {
    const validated = validateIssueUpdateArgs(args);
    if (validated.ok === false) return validated.error;
    const existing = findIssueById(validated.issueId);
    const home = folderAtPath(existing?.workspacePath);
    if (validated.patch.repos) validated.patch.repos = validated.patch.repos.map((id) => repoIdInFolder(home?.id, id));
    const repoError = await unknownRepoError(validated.patch.repos, home, existing?.repos);
    if (repoError) return repoError;
    const updated = updateIssue(validated.issueId, validated.patch);
    if (!updated) return `Error: unknown issue_id "${validated.issueId}"`;
    return JSON.stringify(updated, null, 2);
  }

  if (name === 'issue_link') {
    const validated = validateIssueLinkArgs(args);
    if (validated.ok === false) return validated.error;
    if (
      validated.issueRefs.length > 0 &&
      countApplicableIssueRefs(validated.issueId, validated.issueRefs) === 0
    ) {
      return `Error: no valid issue_refs for "${validated.issueId}" (unknown target or self-link)`;
    }
    const updated = appendIssueLinks(validated.issueId, {
      codeRefs: validated.codeRefs,
      gitLinks: validated.gitLinks,
      chatId: validated.chatId,
      issueRefs: validated.issueRefs,
    });
    if (!updated) return `Error: unknown issue_id "${validated.issueId}"`;
    return JSON.stringify(updated, null, 2);
  }

  if (name === 'issue_get_state') {
    const scope =
      args.workspace_scope === 'all' || args.scope === 'all' ? 'all' : 'current_workspace';
    const statusRaw = typeof args.status === 'string' ? args.status.trim() : 'all';
    const status =
      statusRaw === 'all' || !isIssueStatus(statusRaw) ? 'all' : (statusRaw as IssueStatus);
    const resolved = resolveIssueFields(args.fields);
    if (resolved.ok === false) return resolved.error;
    const { fields } = resolved;
    const limit = resolveIssueLimit(args.limit);
    const offset = resolveIssueOffset(args.offset);

    const matches = collectIssues({
      scope,
      workspacePath: getWorkspacePath(),
      status,
      hideDone: !resolveIncludeClosedIssues(args, status),
    });
    const page = matches.slice(offset, offset + limit);
    const snap = getIssuesSnapshot();
    const workspacePath = getWorkspacePath();
    return JSON.stringify(
      {
        version: snap.version,
        nextId: snap.nextId,
        workspaceProjectKey: getWorkspaceProjectKey(workspacePath),
        nextIssuePreview: getNextIssueIdPreview(workspacePath),
        scope,
        status,
        total: matches.length,
        offset,
        limit,
        hasMore: offset + page.length < matches.length,
        fields,
        issues: projectIssuePage(page, fields),
      },
      null,
      2,
    );
  }

  if (name === 'issue_delete') {
    const validated = validateIssueDeleteArgs(args);
    if (validated.ok === false) return validated.error;
    if (validated.issueIds.length === 1) {
      const issueId = validated.issueIds[0];
      const removed = deleteIssue(issueId);
      if (!removed) return `Error: unknown issue_id "${issueId}"`;
      return JSON.stringify({ deleted: true, issue_id: issueId }, null, 2);
    }
    const removed = deleteIssues(validated.issueIds);
    if (removed === 0) return 'Error: no matching issues found';
    return JSON.stringify(
      { deleted: removed, issue_ids: validated.issueIds },
      null,
      2,
    );
  }

  return `Error: unknown issue tool "${name}"`;
}
