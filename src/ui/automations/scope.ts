/**
 * Which automations the hub shows. By default it shows the ones that run in
 * the open workspace, plus the ones tied to no workspace (they run in Minnow's
 * own automations folder), so each project's automations stay separate (#1472).
 * "All workspaces" shows everything.
 */

import { workspacePathsEqual } from '../../lib/normalize-workspace-path';

export type AutomationScope = 'workspace' | 'all';

const SCOPE_KEY = 'minnow.automations.scope.v1';

export function readAutomationScope(): AutomationScope {
  try { return localStorage.getItem(SCOPE_KEY) === 'all' ? 'all' : 'workspace'; } catch { return 'workspace'; }
}

export function writeAutomationScope(scope: AutomationScope): void {
  try { localStorage.setItem(SCOPE_KEY, scope); } catch { /* Storage-less windows keep the default. */ }
}

export function inWorkspace(job: { workspacePath?: string | null }, workspacePath: string): boolean {
  if (!job.workspacePath) return true;
  return Boolean(workspacePath) && workspacePathsEqual(job.workspacePath, workspacePath);
}

/** Jobs to show, and how many were left out because they belong to another workspace. */
export function scopeAutomations<T extends { workspacePath?: string | null }>(jobs: readonly T[], scope: AutomationScope, workspacePath: string): { shown: T[]; elsewhere: number } {
  if (scope === 'all') return { shown: jobs.slice(), elsewhere: 0 };
  const shown = jobs.filter((job) => inWorkspace(job, workspacePath));
  return { shown, elsewhere: jobs.length - shown.length };
}
