/**
 * Delete an assistant once no downloaded model uses it.
 *
 * Runs after a model is deleted. If any remaining model cannot be checked, every
 * assistant is kept: a download too many is better than one that has to be repeated.
 */

import path from 'node:path';
import { listCachedModels } from '../cached.js';
import { listDownloads } from '../download.js';
import { listServes } from '../serve.js';
import { listAssistants, pruneAssistants } from './assistants.js';
import { inspectLocalModel } from './compat.js';
import { getSplashStatus } from './runtime.js';

/** Every loadable checkpoint My Models knows: a path for the first shard, or an MLX folder. */
export function checkpointPaths(models) {
  const paths = [];
  for (const row of models) {
    if (row.is_ollama || row.has_incomplete) continue;
    if (row.mlx_root) { paths.push(row.mlx_root); continue; }
    const hub = !row.is_local_dir && row.status !== 'downloaded';
    const root = hub ? path.join(row.path, `models--${row.repo_id.replace(/\//g, '--')}`, 'snapshots') : row.path;
    for (const file of row.gguf_files ?? []) {
      if (file.role === 'model') paths.push(path.join(root, ...String(file.rel_path).split('/')));
    }
  }
  return paths;
}

const defaults = { status: getSplashStatus, assistants: listAssistants, models: listCachedModels, serves: listServes, downloads: listDownloads, inspect: inspectLocalModel, prune: pruneAssistants };

export async function removeUnusedAssistants(explicitDeps = {}) {
  const deps = { ...defaults, ...explicitDeps };
  const nothing = { removed: [], freedBytes: 0 };
  if (!(await deps.assistants()).length || !(await deps.status()).installed) return nothing;
  const [{ models }, serves, downloads] = await Promise.all([deps.models(), deps.serves(), deps.downloads()]);
  // A download under way may be about to need one.
  if (downloads.some((job) => ['queued', 'running', 'paused', 'interrupted'].includes(job.status))) return nothing;
  const needed = new Set(serves.filter((row) => row.runtime === 'splash' && ['starting', 'running', 'unhealthy'].includes(row.status))
    .map((row) => row.splashSettings?.assistant));
  for (const modelPath of checkpointPaths(models)) {
    try {
      const answer = await deps.inspect(modelPath);
      if (answer.supported) needed.add(answer.facts.draft_repo);
    } catch { return nothing; }
  }
  return deps.prune(needed);
}
