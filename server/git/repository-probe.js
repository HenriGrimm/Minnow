import fs from 'node:fs/promises';
import path from 'node:path';

// Only rule out Git when every possible discovery location is empty. A .git
// file can point to a linked worktree and a bare repository has HEAD at its
// root. Leave ambiguous layouts, redirects and errors to Git itself. Never
// cache this answer across calls: a tool can initialize a repository.
export async function mayHaveGitRepository(cwd, env = process.env) {
  if (env.GIT_DIR != null || env.GIT_COMMON_DIR != null || env.GIT_WORK_TREE != null) return true;
  try {
    let dir = await fs.realpath(cwd);
    // Workspace keys are lowercased on Windows. A casing difference alone
    // does not redirect discovery to a different parent chain.
    if (path.relative(dir, path.resolve(cwd))) return true;
    for (;;) {
      const markers = await Promise.all(['.git', 'HEAD'].map(name =>
        fs.lstat(path.join(dir, name)).catch(error => {
          if (error.code !== 'ENOENT') throw error;
          return null;
        })));
      if (markers.some(Boolean)) return true;
      const parent = path.dirname(dir);
      if (parent === dir) return false;
      dir = parent;
    }
  } catch {
    return true;
  }
}
