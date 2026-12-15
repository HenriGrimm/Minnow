import type { IssuesState } from '../types';
import {
  mergeIssuesState as merge,
  trimIssuesSaveToChanges as trim,
} from '../lib/merge-issues-state.mjs';

/** Shared three-way merge used by renderer and server transactions. */
export function mergeIssuesState(base: IssuesState, local: IssuesState, remote: IssuesState): IssuesState {
  return merge(base, local, remote);
}

/** Both sides of a save, reduced to the cards that changed; null means send everything. */
export function trimIssuesSaveToChanges(
  base: IssuesState,
  local: IssuesState,
): { base: IssuesState; local: IssuesState } | null {
  return trim(base, local);
}
