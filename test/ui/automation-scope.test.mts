import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { scopeAutomations } from '../../src/ui/automations/scope.ts';

describe('automation workspace scope (#1472)', () => {
  const jobs = [
    { id: 'a', workspacePath: '/work/app' },
    { id: 'b', workspacePath: '/work/site' },
    { id: 'c', workspacePath: '' },
    { id: 'd', workspacePath: '/work/app/' },
  ];

  it('shows the open workspace and unscoped jobs by default', () => {
    const { shown, elsewhere } = scopeAutomations(jobs, 'workspace', '/work/app');
    assert.deepEqual(shown.map((job) => job.id), ['a', 'c', 'd']);
    assert.equal(elsewhere, 1);
  });

  it('shows everything for All workspaces', () => {
    const { shown, elsewhere } = scopeAutomations(jobs, 'all', '/work/app');
    assert.equal(shown.length, 4);
    assert.equal(elsewhere, 0);
  });

  it('with no workspace open only unscoped jobs show', () => {
    assert.deepEqual(scopeAutomations(jobs, 'workspace', '').shown.map((job) => job.id), ['c']);
  });
});
