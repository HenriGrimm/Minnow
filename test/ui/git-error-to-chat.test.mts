import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  boundGitErrorForChat,
  buildGitErrorFixSeedMessage,
} from '../../src/ui/git-error-to-chat.ts';

describe('buildGitErrorFixSeedMessage', () => {
  it('keeps a huge error within the 24 KB chat message limit (MIN-1102)', () => {
    const lines = Array.from({ length: 3000 }, (_, i) => `MIN-${i}: Could not resolve to an Issue with the number of ${1000 + i}. é`);
    const error = lines.join('\n');
    const seed = buildGitErrorFixSeedMessage('github', error, {
      title: 'Git operation failed', summary: lines[0], conflictedFiles: Array.from({ length: 1000 }, (_, i) => `src/f${i}.ts`),
    });
    assert.ok(new TextEncoder().encode(seed).length <= 24_000);
    assert.match(seed, /MIN-0: Could not resolve/);
    assert.match(seed, /MIN-2999: Could not resolve/);
    assert.match(seed, /KB of error output omitted/);
    assert.match(seed, /and 800 more/);
    assert.equal(boundGitErrorForChat('short'), 'short');
  });

  it('stays under the limit when the parsed summary repeats a huge error (#1505)', () => {
    const error = Array.from({ length: 2000 }, (_, i) => `Could not resolve to an Issue with the number of ${i}.`).join('\n');
    const seed = buildGitErrorFixSeedMessage('github', error, {
      title: 'GitHub sync failed', summary: error, cwd: `/${'deep/'.repeat(3000)}repo`, branch: 'main',
    });
    assert.ok(new TextEncoder().encode(seed).length <= 24_000);
    assert.match(seed, /GitHub sync failed/);
    assert.match(seed, /Could not resolve to an Issue with the number of 0\./);
  });

  it('includes commit failure context and error text', () => {
    const seed = buildGitErrorFixSeedMessage('commit', 'error: pathspec did not match', {
      branch: 'feature/test',
    });
    assert.match(seed, /commit failed in Source Control/i);
    assert.match(seed, /pathspec did not match/);
    assert.match(seed, /feature\/test/);
    assert.match(seed, /git_status/);
  });

  it('includes worktree path when cwd differs from workspace', () => {
    const seed = buildGitErrorFixSeedMessage('merge', 'CONFLICT (content): file.ts', {
      cwd: '/repo/.worktrees/task-a',
      branch: 'main',
    });
    assert.match(seed, /merge failed in Source Control/i);
    assert.match(seed, /CONFLICT \(content\): file\.ts/);
    assert.match(seed, /\/repo\/\.worktrees\/task-a/);
    assert.match(seed, /Do not run `git merge --abort`/);
  });

  it('includes push failure context and parsed title', () => {
    const seed = buildGitErrorFixSeedMessage('push', 'error: failed to push some refs', {
      branch: 'feature/x',
      title: 'Push rejected',
      summary: 'The remote has commits you do not have locally.',
    });
    assert.match(seed, /push failed in Source Control/i);
    assert.match(seed, /Parsed as: Push rejected/);
    assert.match(seed, /failed to push some refs/);
    assert.match(seed, /Do not force-push/);
  });

  it('tells the agent to use gh for pull request failures', () => {
    const seed = buildGitErrorFixSeedMessage('pr', 'GraphQL: Resource not accessible by integration', {
      branch: 'main',
    });
    assert.match(seed, /pull request action failed/i);
    assert.match(seed, /local `gh` CLI/);
    assert.match(seed, /Do not scrape github.com/);
  });

  it('tells the agent to use gh for GitHub sync failures', () => {
    const seed = buildGitErrorFixSeedMessage('github', 'gh: Not Found (HTTP 404)', {
      title: 'Permission denied',
    });
    assert.match(seed, /GitHub operation failed in Minnow/i);
    assert.match(seed, /local `gh` CLI/);
    assert.match(seed, /HTTP 404/);
  });
});
