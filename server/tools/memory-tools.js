/**
 * Agent-facing project memory tools: memory_search, memory_read, memory_save
 * and memory_forget. Every call is confined to the current project (keyed by
 * Git repository, shared by worktrees) and the user's cross-project scope. With
 * folders added to the workspace, reads cover each folder's project and say
 * which one a memory is from; a save goes to one, the main folder's by default.
 */

import { loadBrainConfig } from '../brain/store.js';
import { findFolder, folderLabel, resolveFolderProjects, unknownFolderMessage } from '../brain/folders.js';
import { searchMemories } from '../brain/memory/search.js';
import {
  MEMORY_KINDS,
  MemoryError,
  createMemory,
  forgetMemory,
  projectOfMemory,
  readMemory,
  updateMemory,
} from '../brain/memory/store.js';
import { getEffectiveWorkspaceFolders, getToolAbortSignal } from '../runtime/path-access.js';
import { recordBrainUsage } from '../brain/usage.js';

const DISABLED = 'Error: Agent memory is turned off (Brain → Memories). Continue without it.';

/** The folders of this call and the memory projects behind them, the main folder's first. */
async function currentProjects() {
  const folders = getEffectiveWorkspaceFolders();
  const projects = await resolveFolderProjects(folders, { signal: getToolAbortSignal() });
  const of = (folder) => projects.find(project => project.folders.includes(folder)) ?? null;
  return {
    folders, projects, of, main: of(folders[0]),
    /** Which folder a project memory is from; empty while there is only one. */
    folderOf: (path) => (folders.length > 1 ? projectOfMemory(path, projects)?.folders.map(folderLabel).join(', ') ?? '' : ''),
  };
}

async function guarded(work) {
  const brain = await loadBrainConfig();
  if (brain.enabled === false) return DISABLED;
  try {
    return await work(brain);
  } catch (error) {
    if (error instanceof MemoryError) return `Error: ${error.message}`;
    throw error;
  }
}

function stringList(value) {
  if (value === undefined || value === null) return undefined;
  const list = Array.isArray(value) ? value : [value];
  return list.map(item => String(item).trim()).filter(Boolean);
}

/** memory_search — compact matches or an explicit "nothing found". */
export function toolMemorySearch(args) {
  return guarded(async brain => {
    const query = String(args?.query ?? '').trim();
    if (!query) return 'Error: query is required. Use specific words (a component, error text or decision topic).';
    const kind = args?.kind ? String(args.kind).trim().toLowerCase() : undefined;
    if (kind && !MEMORY_KINDS.includes(kind)) return `Error: kind must be one of: ${MEMORY_KINDS.join(', ')}.`;
    const { projects, folderOf } = await currentProjects();
    const hits = await searchMemories({ query, limit: args?.limit, kind, project: projects, signal: getToolAbortSignal() }, { config: brain });
    void recordBrainUsage('agent-read');
    if (!hits.length) return 'No matching memories.';
    const from = hit => (folderOf(hit.path) ? ` (${folderOf(hit.path)})` : '');
    const lines = hits.map(hit => `- ${hit.id} · ${hit.kind} · ${hit.scope}${from(hit)} · ${hit.updated}\n  ${hit.title}\n  ${hit.summary}`);
    return `${hits.length} matching ${hits.length === 1 ? 'memory' : 'memories'} (read one with memory_read before relying on it):\n${lines.join('\n')}`;
  });
}

/** memory_read — full memory with revision. */
export function toolMemoryRead(args) {
  return guarded(async () => {
    const { projects, folderOf } = await currentProjects();
    const memory = await readMemory(args?.id, { project: projects });
    const folder = folderOf(memory.path);
    void recordBrainUsage('agent-read');
    const meta = memory.meta;
    return [
      `# ${meta.title}`,
      `id: ${meta.id}`,
      `revision: ${memory.revision}`,
      `kind: ${meta.kind ?? 'reference'}`,
      `scope: ${memory.scope}${memory.scope === 'project' && meta.projectLabel ? ` (${meta.projectLabel})` : ''}`,
      ...(folder ? [`folder: ${folder}`] : []),
      `updated: ${String(meta.updatedAt ?? '').slice(0, 10)}`,
      ...(meta.evidence ? [`evidence: ${meta.evidence}`] : []),
      ...(meta.supersedes?.length ? [`supersedes: ${meta.supersedes.join(', ')}`] : []),
      '',
      memory.body.trim() || '(empty)',
    ].join('\n');
  });
}

/** memory_save — create, or update when id is given. */
export function toolMemorySave(args, options = {}) {
  return guarded(async () => {
    const { folders, projects, of, main } = await currentProjects();
    const id = String(args?.id ?? '').trim();
    const named = String(args?.folder ?? '').trim();
    const folder = named ? findFolder(named, folders) : null;
    if (named && !folder) return `Error: ${unknownFolderMessage(named, folders)}.`;
    const project = folder ? of(folder) : main;
    if (folder && !project) return `Error: ${folderLabel(folder)} could not be opened, so nothing was saved.`;
    const fields = {
      title: args?.title,
      body: args?.body,
      kind: args?.kind,
      evidence: args?.evidence,
      supersedes: stringList(args?.supersedes),
      scope: args?.scope,
    };
    if (id) {
      if (folder) {
        const current = await readMemory(id, { project: projects });
        const owner = projectOfMemory(current.path, projects);
        if (owner && owner !== project) {
          return `Error: Memory ${id} belongs to ${owner.folders.map(folderLabel).join(', ')}; its folder cannot change. Omit folder to update it there.`;
        }
      }
      const updated = await updateMemory({ ...fields, project: projects, id, expectedRevision: args?.expectedRevision }, { signal: getToolAbortSignal() });
      void recordBrainUsage('agent-write');
      return `Updated ${updated.scope} memory "${updated.meta.title}" (id: ${updated.meta.id}, revision: ${updated.revision}).`;
    }
    if (args?.expectedRevision) return 'Error: expectedRevision needs the id of the memory to update.';
    const created = await createMemory({
      ...fields,
      project,
      visible: projects,
      kind: args?.kind ?? 'reference',
      sourceChatId: typeof options.activityChatId === 'string' ? options.activityChatId : undefined,
    }, { signal: getToolAbortSignal() });
    void recordBrainUsage('agent-write');
    const where = created.scope === 'user' ? 'user memory' : `project memory${project?.label ? ` for ${project.label}` : ''}`;
    return `Saved ${where}: "${created.meta.title}" (id: ${created.meta.id}, revision: ${created.revision}).`;
  });
}

/** memory_forget — delete a wrong or obsolete memory. */
export function toolMemoryForget(args) {
  return guarded(async () => {
    const { projects } = await currentProjects();
    const reason = String(args?.reason ?? '').trim();
    if (!reason) return 'Error: reason is required (why the memory is wrong or no longer applies).';
    const gone = await forgetMemory({ project: projects, id: args?.id, signal: getToolAbortSignal() });
    void recordBrainUsage('agent-write');
    return `Forgot ${gone.scope} memory "${gone.title}" (id: ${gone.id}). Reason: ${reason}`;
  });
}
