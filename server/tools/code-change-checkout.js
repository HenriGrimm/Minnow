import fs from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from '../process-runner.js';
import { mayHaveGitRepository } from '../git/repository-probe.js';

/** Stamp the checkout at mutation time, never infer it from a chat's later branch. */
export async function withCodeChangeCheckout(change, cwd) {
  if (!change || change.workspacePath) return change;
  const recorded = { ...change, workspacePath: path.resolve(cwd) };
  if (!await mayHaveGitRepository(cwd)) return recorded;
  try {
    const branch = await readHeadBranch(cwd) ?? await gitHeadBranch(cwd);
    if (branch) recorded.gitBranch = branch;
  } catch { /* Non-Git folders still retain their recorded workspace. */ }
  return recorded;
}

/**
 * The branch from `.git/HEAD` without starting Git (a process costs ~25 ms on
 * Windows, once per agent edit). Returns null for anything unusual, so the
 * caller asks Git: GIT_DIR overrides, bare repositories, non-branch refs.
 */
async function readHeadBranch(cwd, env = process.env) {
  if (env.GIT_DIR != null || env.GIT_COMMON_DIR != null || env.GIT_WORK_TREE != null) return null;
  try {
    for (let dir = await fs.realpath(cwd); ; dir = path.dirname(dir)) {
      const marker = path.join(dir, '.git');
      const stat = await fs.stat(marker).catch(error => { if (error.code === 'ENOENT') return null; throw error; });
      if (stat) {
        let gitDir = marker;
        if (stat.isFile()) {
          const link = /^gitdir:\s*(.+?)\s*$/m.exec(await fs.readFile(marker, 'utf8'));
          if (!link) return null;
          gitDir = path.resolve(dir, link[1]);
        }
        const head = (await fs.readFile(path.join(gitDir, 'HEAD'), 'utf8')).trim();
        const ref = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
        if (ref) return ref[1];
        return /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(head) ? 'HEAD' : null;
      }
      if (path.dirname(dir) === dir) return null;
    }
  } catch { return null; }
}

async function gitHeadBranch(cwd) {
  const result = await runProcess('git', ['symbolic-ref', '--quiet', '--short', 'HEAD'], { cwd, timeout: 5_000 });
  if (result.code === 0) return result.stdout.trim() || null;
  const head = await runProcess('git', ['rev-parse', '--verify', 'HEAD'], { cwd, timeout: 5_000 });
  return head.code === 0 ? 'HEAD' : null;
}
