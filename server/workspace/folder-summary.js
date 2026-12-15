/**
 * What a folder brings with it when it joins a workspace: its repository,
 * issues, memories, the chats that stay behind, and its instruction files.
 * Read only, and every part is optional: a summary never blocks adding.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { listMemories } from '../brain/memory/store.js';
import { resolveMemoryProject } from '../brain/memory/scope.js';
import { getSessionsDb } from '../config/sessions-db.js';
import { readResource } from '../config/store.js';
import { normalizeWorkspacePathKey } from './safe-path.js';
import { runProcess } from '../process-runner.js';
import { discoverWorkspaceRepos } from './repos.js';

const INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md', '.cursorrules'];

async function branchOf(cwd) {
  const result = await runProcess('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd, timeout: 10_000 });
  return result.code === 0 ? String(result.stdout ?? '').trim() : '';
}

async function repositories(folder) {
  const repos = await discoverWorkspaceRepos(folder);
  return Promise.all(repos.slice(0, 8).map(async (repo) => ({
    name: repo.remote?.slug || (repo.isRoot ? path.basename(folder) : repo.relPath),
    branch: await branchOf(repo.absPath),
  })));
}

async function issues(folder) {
  const key = normalizeWorkspacePathKey(folder);
  const state = await readResource('issues');
  const rows = (state?.issues ?? []).filter((issue) => issue.workspacePath && normalizeWorkspacePathKey(issue.workspacePath) === key);
  const open = rows.filter((issue) => !issue.archived && !['done', 'cancelled', 'canceled', 'duplicate'].includes(issue.status));
  const prefix = /^([A-Za-z][A-Za-z0-9]*)-\d+$/.exec(String(rows[0]?.key ?? rows[0]?.id ?? ''))?.[1];
  return { open: open.length, total: rows.length, ...(prefix ? { prefix } : {}) };
}

async function memories(folder) {
  const project = await resolveMemoryProject(folder);
  return project ? (await listMemories({ project, scope: 'project' })).length : 0;
}

function chats(folder) {
  const key = normalizeWorkspacePathKey(folder);
  return getSessionsDb().prepare('SELECT workspace_path AS path, COUNT(*) AS n FROM chats GROUP BY workspace_path').all()
    .filter((row) => row.path && normalizeWorkspacePathKey(row.path) === key)
    .reduce((total, row) => total + Number(row.n), 0);
}

async function instructions(folder) {
  const found = await Promise.all(INSTRUCTION_FILES.map((name) => fs.access(path.join(folder, name)).then(() => name, () => null)));
  return found.filter(Boolean);
}

/** @param {string} folder absolute path, already validated */
export async function summarizeFolder(folder) {
  const part = async (read, fallback) => { try { return await read(folder); } catch { return fallback; } };
  const [repos, issueCounts, memoryCount, chatCount, files] = await Promise.all([
    part(repositories, []), part(issues, { open: 0, total: 0 }), part(memories, 0), part(chats, 0), part(instructions, []),
  ]);
  return { repositories: repos, issues: issueCounts, memories: memoryCount, chats: chatCount, instructions: files };
}
