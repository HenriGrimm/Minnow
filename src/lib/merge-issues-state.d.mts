import type { IssuesState } from '../types';
export function mergeIssuesState(base: IssuesState, local: IssuesState, remote: IssuesState): IssuesState;
export function trimIssuesSaveToChanges(
  base: IssuesState,
  local: IssuesState,
): { base: IssuesState; local: IssuesState } | null;
