import type { IssueCard } from '../types';
import { readWorkspaceTextFile } from '../attachments/workspace-text-read';
import { findLastPlanSavePath } from '../chat/plans/plan-from-history';
import { ensureChatHistoryLoaded } from '../state/sessions';
import { linkedIssueChats } from './work-state';
import { inferIssuePlanPath } from './plan-attach';
import { issueAddedFolder, issueFilePath } from './workspace-scope';
import { workspacePathsEqual } from '../lib/normalize-workspace-path';
import { getWorkspacePath } from '../state/workspace';

export interface SavedIssuePlan { path: string; markdown: string; workspaceRoot: string }

function planChat(issue: IssueCard) {
  const chats = linkedIssueChats(issue);
  return chats.find(c => c.id === issue.agent?.chatId)
    ?? [...chats].reverse().find(c => c.pinnedSkill?.id === 'plan' || c.modeId === 'plan');
}

/**
 * Where an issue's plan opens. A chat in this workspace saves its plan in the
 * main folder, also for an added folder's issue; an older plan is in that folder.
 */
export function issuePlanLocation(issue: IssueCard, path: string): { path: string; workspacePath: string } {
  if (!issueAddedFolder(issue)) return { path, workspacePath: issue.workspacePath };
  const workspacePath = getWorkspacePath();
  const savedHere = workspacePathsEqual(planChat(issue)?.workspacePath ?? '', workspacePath);
  return { path: savedHere ? path : issueFilePath(issue, path), workspacePath };
}

/** Resolve previews and approval actions against the same planning checkout. */
export async function readSavedIssuePlan(issue: IssueCard): Promise<SavedIssuePlan> {
  const chat = planChat(issue);
  if (chat) await ensureChatHistoryLoaded(chat.id);
  const path = inferIssuePlanPath(issue) || (chat && findLastPlanSavePath(chat.history));
  if (!path) throw new Error('No saved plan is linked yet. Open the planning conversation to locate the plan.');
  const workspaceRoot = chat?.worktreeRoot || issue.agent?.worktreePath ||
    (issueAddedFolder(issue) && chat?.workspacePath || issue.workspacePath);
  const markdown = await readWorkspaceTextFile(path, workspaceRoot, Date.now());
  return { path, markdown, workspaceRoot };
}
