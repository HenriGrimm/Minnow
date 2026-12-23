import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { runProcess } from '../process-runner.js';

// External Git processes don't participate in the checkout queue. Wait before
// reading the index, never replay a commit (or its hooks) after a failure.
export async function waitForGitIndex(cwd) {
  const index = await runProcess('git', ['rev-parse', '--git-path', 'index'], { cwd });
  if (index.code !== 0) throw new Error(index.stderr.trim() || 'Cannot locate the Git index');
  const lock = path.resolve(cwd, index.stdout.trimEnd()) + '.lock';
  for (const ms of [0, 25, 50, 100, 200, 300, 325]) {
    if (ms) await delay(ms);
    try {
      await fs.lstat(lock);
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
  }
  throw new Error('Git index is busy (index.lock). Wait for the other Git operation to finish, then retry.');
}
