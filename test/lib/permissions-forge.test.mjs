/**
 * `gh` / `glab` listing and viewing forms run wherever read-only git runs
 * (Manual, /ask, /plan); everything that may change the forge asks in Auto.
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { classifyToolCall, decidePermission } from '../../src/lib/permissions.mjs';

const WS = '/Users/me/project';
const opts = { workspaceRoots: [WS], homeDir: '/Users/me', minnowHome: '/Users/me/.minnow' };
const action = (command) => classifyToolCall('execute_command', { command }, opts);
const decide = (level, command, ctx) => decidePermission(level, action(command), ctx).decision;

const READS = [
  'gh pr view 12',
  'gh pr view 12 --json title,body --jq .title',
  'gh pr checks 12 --watch',
  'gh pr diff 12',
  'gh pr list --state open --limit 20',
  'gh pr status',
  'gh issue view 40 --comments',
  'gh run list --branch main',
  'gh run view 123 --log-failed',
  'gh run watch 123',
  'gh workflow view ci.yml --yaml',
  'gh release list',
  'gh repo view',
  'gh search prs --author @me',
  'gh status',
  'gh api repos/o/r/pulls/1/comments',
  'gh api repos/o/r/pulls/1/comments --paginate --jq ".[].body"',
  'gh api -X GET search/issues -f q=repo:o/r',
  'GH_PAGER=cat gh pr view 12',
  'glab mr view 3',
  'glab mr diff 3',
  'glab ci status',
  'glab ci trace 99',
  'glab api projects/1/merge_requests',
];

describe('read-only gh and glab', () => {
  test('listing and viewing forms run in Manual', () => {
    for (const command of READS) {
      const a = action(command);
      assert.equal(a.kind, 'read', command);
      assert.equal(a.risk, 'low', command);
      assert.equal(decide('manual', command), 'allow', command);
    }
    // Browser, pager, output-file and checkout forms are not read-only.
    for (const command of [
      'gh pr view 12 --web',
      'gh pr view 12 -cw',
      'gh run view 5 -w',
      'GH_PAGER=less gh pr view 12',
      'gh pr view 12 > pr.txt',
      'gh pr checkout 12',
      'glab mr view 3 --web',
    ]) {
      assert.equal(decide('manual', command), 'ask', command);
    }
    assert.equal(decide('auto', 'gh pr checkout 12'), 'allow');
    assert.equal(decide('auto', 'gh pr view 12 --web'), 'allow');
  });

  test('they also run in /ask and /plan turns', () => {
    for (const command of ['gh pr view 12', 'gh pr checks 12', 'gh run view 5 --log-failed', 'glab mr view 3']) {
      for (const clamp of ['read-only', 'plans']) assert.equal(decide('auto', command, { clamp }), 'allow', `${clamp}: ${command}`);
    }
    assert.equal(decide('auto', 'gh pr merge 12', { clamp: 'read-only' }), 'deny');
  });
});

describe('gh and glab writes ask in Auto', () => {
  test('API calls that send a body or a non-GET method', () => {
    for (const command of [
      'gh api --method POST repos/o/r/issues',
      'gh api --method=PATCH repos/o/r/issues/1',
      'gh api -XDELETE repos/o/r/labels/x',
      'gh api repos/o/r/issues -f title=x',
      'gh api repos/o/r/issues -F title=@notes.md',
      'gh api repos/o/r/issues --input body.json',
      'gh api graphql -f query="query{viewer{login}}"',
      'gh api -H "X-HTTP-Method-Override: DELETE" repos/o/r/labels/x',
      'glab api --method POST projects/1/issues',
    ]) {
      const a = action(command);
      assert.equal(a.risk, 'elevated', command);
      assert.equal(a.external, true, command);
      assert.equal(decide('auto', command), 'ask', command);
    }
  });

  test('verbs that change the forge, including ones gh adds later', () => {
    for (const command of ['gh pr ready 12', 'gh pr reopen 12', 'gh workflow run ci.yml', 'gh run rerun 5',
      'gh run cancel 5', 'gh secret set TOKEN', 'gh variable set X', 'gh label create bug', 'gh repo fork',
      'gh release upload v1 a.zip', 'gh some-new-command do', 'glab mr merge 3', 'glab ci retry 9']) {
      assert.equal(decide('auto', command), 'ask', command);
      assert.match(action(command).reasons.join(' '), /Writes to (GitHub|GitLab)/, command);
    }
  });

  test('a grant names the verb, so allowing one write does not allow another', () => {
    assert.equal(action('gh pr ready 12').grant?.key, 'shell:gh pr ready');
    assert.equal(decide('auto', 'gh pr ready 12', { grants: ['shell:gh pr ready'] }), 'allow');
    assert.equal(decide('auto', 'gh workflow run ci.yml', { grants: ['shell:gh pr ready'] }), 'ask');
  });

  test('reading a stored forge token through config always asks', () => {
    for (const command of ['gh config get -h github.com oauth_token', 'glab config get token --host gitlab.com']) {
      assert.equal(action(command).risk, 'high', command);
      assert.equal(decide('auto', command, { grants: [action(command).grant?.key] }), 'ask', command);
    }
  });
});
