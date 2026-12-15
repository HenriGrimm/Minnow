/**
 * An empty repository reads as its branch with no commits yet, never as a
 * branch called "No commits yet on main".
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { clearRepoStatuses, describeRepoStatus, getRepoStatus, recordRepoStatus } from '../../src/ui/scc-repo-status.ts';
import { gitStatusRenderKey } from '../../src/ui/git-status-render-key.ts';

test('an unborn repository says it has no commits yet after its branch', () => {
  clearRepoStatuses();
  const repo = { absPath: 'C:/work/empty' };
  recordRepoStatus(repo, { ok: true, branch: 'main', unborn: true, untracked: [{ path: 'a', status: '?' }, { path: 'b', status: '?' }, { path: 'c', status: '?' }] });
  assert.equal(getRepoStatus(repo)?.unborn, true);
  assert.equal(describeRepoStatus(getRepoStatus(repo)), 'main · No commits yet · 3 changes');

  recordRepoStatus(repo, { ok: true, branch: 'main', staged: [], unstaged: [] });
  assert.equal(describeRepoStatus(getRepoStatus(repo)), 'main · No changes');
  clearRepoStatuses();
});

test('the first commit re-renders the change list', () => {
  const files = { staged: [], unstaged: [], untracked: [] };
  assert.notEqual(
    gitStatusRenderKey('C:/work/empty', { ok: true, branch: 'main', unborn: true, ...files }),
    gitStatusRenderKey('C:/work/empty', { ok: true, branch: 'main', ...files }),
  );
});
