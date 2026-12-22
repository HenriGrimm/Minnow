/**
 * Workspace repositories — the git roots inside one workspace folder.
 *
 * A workspace keeps a single root for path safety, but that folder may hold
 * several independent repos (`frontend/`, `backend/`, each with its own remote).
 * Every git, forge and worktree caller resolves one of these instead of assuming
 * the workspace root is the repo. A normal project is the degenerate case: one
 * repo with id `.`.
 *
 * Repo ids are workspace-relative paths with forward slashes (`.`, `frontend`,
 * `apps/web`), or `@folder` and `@folder/path` in a folder added to the
 * workspace. They are what issues, links and board records store — never an
 * absolute path. Added folders are listed only when a caller passes them: moving
 * a project or building a worktree is about the main folder alone.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../process-runner.js';
import { getEffectiveWorkspaceRoot } from '../runtime/path-access.js';
import { normalizePathForComparison } from './safe-path.js';
import { parseRemoteHost } from '../git/remote-url.js';

const CACHE_TTL_MS = 30_000;
const SKIP_DIRS = new Set(['node_modules', 'bower_components', 'vendor', 'dist', 'build', 'target', 'out']);

/** @type {Map<string, { at: number, promise: Promise<WorkspaceRepo[]> }>} */
const cache = new Map();

/**
 * @typedef {{ url: string, host: string, hostname: string, owner: string, name: string, slug: string }} RepoRemote
 * @typedef {{ id: string, relPath: string, absPath: string, isRoot: boolean, remote: RepoRemote | null, folderId?: string, folderName?: string, alsoAt?: string[] }} WorkspaceRepo
 */

async function git(args, cwd) {
  try {
    return await runProcess('git', args, { cwd, timeout: 15_000 });
  } catch {
    return { code: 1, stdout: '', stderr: '' };
  }
}

/** The `origin` of the repository a folder belongs to, else its first remote. */
export async function readRepoRemote(cwd) {
  let result = await git(['remote', 'get-url', 'origin'], cwd);
  let url = result.code === 0 ? String(result.stdout ?? '').trim() : '';
  if (!url) {
    const names = await git(['remote'], cwd);
    const first = String(names.stdout ?? '').split('\n').map((line) => line.trim()).filter(Boolean)[0];
    if (first) {
      result = await git(['remote', 'get-url', first], cwd);
      url = result.code === 0 ? String(result.stdout ?? '').trim() : '';
    }
  }
  if (!url) return null;
  const { host, slug, hostname } = parseRemoteHost(url);
  const parts = slug.split('/').filter(Boolean);
  return {
    url,
    host,
    hostname,
    slug,
    owner: parts.length >= 2 ? parts.slice(0, -1).join('/') : '',
    name: parts.length ? parts[parts.length - 1] : '',
  };
}

async function hasGitMarker(dir) {
  try {
    await fs.lstat(path.join(dir, '.git'));
    return true;
  } catch {
    return false;
  }
}

async function rootIsInsideRepo(root) {
  const result = await git(['rev-parse', '--is-inside-work-tree'], root);
  return result.code === 0 && String(result.stdout ?? '').trim() === 'true';
}

function skipDir(name) {
  return name.startsWith('.') || SKIP_DIRS.has(name.toLowerCase());
}

/** Follow folders down to repo roots without scanning inside them. */
async function scanChildRepos(root) {
  /** @type {string[]} */
  const found = [];
  /** @type {string[]} */
  const pending = [root];
  async function walk(dir) {
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    await Promise.all(entries.map(async (entry) => {
      if (!entry.isDirectory() || skipDir(entry.name)) return;
      const child = path.join(dir, entry.name);
      if (await hasGitMarker(child)) {
        found.push(child);
        return;
      }
      pending.push(child);
    }));
  }
  while (pending.length) await Promise.all(pending.splice(-16).map(walk));
  return found;
}

/** A nested project is independent only if the enclosing repo does not ignore or own it as a gitlink. */
async function isIndependentChildRepo(root, child) {
  const id = repoIdForPath(root, child);
  // Include gitlinks added as embedded repos (no .gitmodules) and all index stages.
  const [ignored, index] = await Promise.all([
    git(['check-ignore', '--no-index', '--quiet', '--', id + '/'], root),
    git(['--literal-pathspecs', 'ls-files', '--stage', '-z', '--', id], root),
  ]);
  if (ignored.code !== 1 || index.code !== 0 || index.accumulationTruncated) return false;
  return !index.stdout.split('\0').some((entry) => entry.startsWith('160000 ') && entry.slice(entry.indexOf('\t') + 1) === id);
}

/** Forward-slash, case-folded on Windows. */
function comparable(fsPath) {
  const norm = normalizePathForComparison(fsPath);
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

/** @param {string} root @param {string} abs */
export function repoIdForPath(root, abs) {
  const rel = path.relative(root, abs).split(path.sep).join('/');
  return rel === '' ? '.' : rel;
}

async function scan(root) {
  const [rootRepo, children] = await Promise.all([rootIsInsideRepo(root), scanChildRepos(root)]);
  const independent = rootRepo
    ? (await Promise.all(children.map(async (child) => await isIndependentChildRepo(root, child) ? child : null))).filter(Boolean)
    : children;
  const dirs = [...(rootRepo ? [root] : []), ...independent];
  const repos = await Promise.all(dirs.map(async (absPath) => {
    const id = repoIdForPath(root, absPath);
    return { id, relPath: id, absPath, isRoot: id === '.', remote: await readRepoRemote(absPath) };
  }));
  return repos.sort((a, b) => (a.isRoot ? -1 : b.isRoot ? 1 : a.id.localeCompare(b.id)));
}

function scanCached(root, refresh) {
  const key = comparable(root);
  const hit = cache.get(key);
  if (!refresh && hit && Date.now() - hit.at < CACHE_TTL_MS) return hit.promise;
  const promise = scan(root);
  cache.set(key, { at: Date.now(), promise });
  promise.catch(() => cache.delete(key));
  return promise;
}

/** Where a folder's own repo starts; a folder may be a directory inside a larger one. */
async function repoTop(cwd) {
  const result = await git(['rev-parse', '--show-toplevel'], cwd);
  return result.code === 0 ? comparable(result.stdout.trim()) : '';
}

/**
 * Discover the repos in a workspace. Cached per folder for 30 s.
 * @param {string} [workspaceRoot]
 * @param {{ refresh?: boolean, folders?: Array<{ id: string, name: string, path: string }> }} [options]
 * @returns {Promise<WorkspaceRepo[]>}
 */
export async function discoverWorkspaceRepos(workspaceRoot = getEffectiveWorkspaceRoot(), options = {}) {
  const main = path.resolve(workspaceRoot);
  const folders = options.folders ?? [];
  if (!folders.length) return scanCached(main, options.refresh);
  const lists = await Promise.all([main, ...folders.map((folder) => folder.path)].map((root) => scanCached(root, options.refresh)));
  /** @type {WorkspaceRepo[]} */
  const repos = [...lists[0]];
  const tops = new Map();
  for (const repo of repos) if (repo.isRoot) tops.set(await repoTop(repo.absPath), 0);
  for (const [index, folder] of folders.entries()) {
    for (const repo of lists[index + 1]) {
      if (repo.isRoot) {
        // Two folders of one repo share its branch, index and history: list it once.
        const top = await repoTop(repo.absPath);
        const first = tops.get(top);
        if (first !== undefined) {
          repos[first] = { ...repos[first], alsoAt: [...(repos[first].alsoAt ?? []), repo.absPath] };
          continue;
        }
        tops.set(top, repos.length);
      }
      const id = repo.isRoot ? `@${folder.id}` : `@${folder.id}/${repo.id}`;
      repos.push({ ...repo, id, relPath: id, isRoot: false, folderId: folder.id, folderName: folder.name });
    }
  }
  return repos;
}

/** Drop the cached repo list for one workspace (or all when omitted). */
export function invalidateWorkspaceRepos(workspaceRoot) {
  if (!workspaceRoot) {
    cache.clear();
    return;
  }
  cache.delete(comparable(path.resolve(workspaceRoot)));
}

/**
 * The deepest repo containing `absPath`, or null.
 * @param {string} absPath
 * @param {WorkspaceRepo[]} repos
 */
export function findRepoForPath(absPath, repos) {
  const target = comparable(path.resolve(absPath));
  let best = null;
  let bestLen = -1;
  for (const repo of repos) {
    for (const at of [repo.absPath, ...(repo.alsoAt ?? [])]) {
      const base = comparable(at).replace(/\/+$/, '');
      const inside = target === base || target.startsWith(`${base}/`);
      if (inside && base.length > bestLen) {
        best = repo;
        bestLen = base.length;
      }
    }
  }
  return best;
}

/** `owner/name` for a repo's remote, or ''. */
export function repoRemoteSlug(repo) {
  return repo?.remote?.owner && repo.remote.name ? `${repo.remote.owner}/${repo.remote.name}` : '';
}

/**
 * The system-prompt repo map. Empty unless the workspace holds two or more
 * repos, so single-repo prompts are byte-for-byte unchanged. Branches are left
 * out on purpose: the block stays stable across turns (prompt-cache friendly).
 * @param {WorkspaceRepo[]} repos
 */
export function renderWorkspaceReposBlock(repos) {
  if (!Array.isArray(repos) || repos.length < 2) return '';
  const lines = repos.map((repo) => {
    const remote = repo.remote ? `${repo.remote.hostname || repo.remote.host}/${repo.remote.slug}` : 'no remote';
    return `- \`${repo.id}\` — ${remote}${repo.folderId ? `, at ${repo.absPath.split(path.sep).join('/')}` : ''}`;
  });
  const spansFolders = repos.some((repo) => repo.folderId);
  return [
    '## Workspace repositories',
    `This workspace ${spansFolders ? '' : 'folder '}holds several independent git repositories. Each has its own branches, history and remote.`,
    ...lines,
    `Pass \`repo\` (the id above) to git tools when no file path identifies the repo. Commit, push and open PRs once per repo. Run \`gh\` and other repo-scoped commands from inside the repo directory, ${spansFolders ? 'with `cwd` set to it' : 'e.g. `cd backend && gh pr create`'}.`,
  ].join('\n');
}
