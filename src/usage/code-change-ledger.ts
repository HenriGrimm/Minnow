/**
 * Per-chat and per-workspace cumulative line add/delete from agent mutations.
 */

import { normalizeWorkspacePath } from '../lib/normalize-workspace-path';
import type {
  Chat,
  ChatCodeChangeTotals,
  CodeChangeDiffLine,
  CodeChangeStats,
  SessionState,
  ToolResultMessage,
} from '../types';

/** Per-file rollup for the code-change strip panel. */
export interface FileChangeSummary {
  path: string;
  workspacePath?: string;
  gitBranch?: string;
  additions: number;
  deletions: number;
  countsKnown?: boolean;
  /** added: the chat created the file in this range; deleted: the range ends with it removed. */
  status?: 'added' | 'deleted';
  diffChunks: Array<{ lines: CodeChangeDiffLine[]; truncated: boolean }>;
}

export const EMPTY_CODE_CHANGE_TOTALS: ChatCodeChangeTotals = {
  additions: 0,
  deletions: 0,
};

/** Ensure chat has a totals object after session load. */
export function ensureCodeChangeTotals(chat: Chat): ChatCodeChangeTotals {
  if (!chat.codeChangeTotals || typeof chat.codeChangeTotals !== 'object') {
    chat.codeChangeTotals = { ...EMPTY_CODE_CHANGE_TOTALS };
  }
  const totals = chat.codeChangeTotals;
  if (!Number.isFinite(totals.additions)) totals.additions = 0;
  if (!Number.isFinite(totals.deletions)) totals.deletions = 0;
  return totals;
}

/** Reset totals when chat history is cleared. */
export function resetCodeChangeTotals(chat: Chat): void {
  chat.codeChangeTotals = { ...EMPTY_CODE_CHANGE_TOTALS };
  chat.codeChangeBackfillAt = undefined;
}

/**
 * Roll one tool's line stats into the chat total.
 * Skips when both counts are zero.
 */
export function recordCodeChange(chat: Chat, stats: CodeChangeStats): void {
  if (stats.additions === 0 && stats.deletions === 0) return;
  const totals = ensureCodeChangeTotals(chat);
  totals.additions += stats.additions;
  totals.deletions += stats.deletions;
  chat.codeChangeBackfillAt = Date.now();
}

/** Add stats into workspace rollup map on session state. */
export function recordWorkspaceCodeChange(
  state: SessionState,
  workspacePath: string | undefined,
  stats: CodeChangeStats,
): void {
  if (stats.additions === 0 && stats.deletions === 0) return;
  const key = normalizeWorkspacePath(workspacePath ?? '');
  if (!state.codeChangeTotalsByWorkspace) {
    state.codeChangeTotalsByWorkspace = {};
  }
  const bucket = state.codeChangeTotalsByWorkspace[key] ?? {
    ...EMPTY_CODE_CHANGE_TOTALS,
  };
  bucket.additions += stats.additions;
  bucket.deletions += stats.deletions;
  state.codeChangeTotalsByWorkspace[key] = bucket;
}

/** Sum chat totals for one workspace (used after backfill). */
export function sumChatCodeChangeTotalsForWorkspace(
  state: SessionState,
  workspacePath: string,
): ChatCodeChangeTotals {
  const key = normalizeWorkspacePath(workspacePath);
  let additions = 0;
  let deletions = 0;
  for (const chat of state.chats) {
    if (normalizeWorkspacePath(chat.workspacePath) !== key) continue;
    const t = chat.codeChangeTotals;
    if (!t) continue;
    additions += t.additions;
    deletions += t.deletions;
  }
  return { additions, deletions };
}

/** Rebuild workspace rollup from all chats bound to the workspace. */
export function recomputeWorkspaceCodeChangeTotals(
  state: SessionState,
  workspacePath: string | undefined,
): void {
  const key = normalizeWorkspacePath(workspacePath ?? '');
  if (!state.codeChangeTotalsByWorkspace) {
    state.codeChangeTotalsByWorkspace = {};
  }
  state.codeChangeTotalsByWorkspace[key] = sumChatCodeChangeTotalsForWorkspace(
    state,
    key,
  );
}

/** Workspace rollup for the active workspace path string. */
export function getWorkspaceCodeChangeTotals(
  state: SessionState | null,
  workspacePath: string,
): ChatCodeChangeTotals {
  if (!state?.codeChangeTotalsByWorkspace) return { ...EMPTY_CODE_CHANGE_TOTALS };
  const key = normalizeWorkspacePath(workspacePath);
  const row = state.codeChangeTotalsByWorkspace[key];
  if (!row) return { ...EMPTY_CODE_CHANGE_TOTALS };
  return {
    additions: Number.isFinite(row.additions) ? row.additions : 0,
    deletions: Number.isFinite(row.deletions) ? row.deletions : 0,
  };
}

/** Plain-text +/− for the composer strip (no HTML). */
export function formatCodeChangeTotalsText(totals: ChatCodeChangeTotals): string {
  return `+${totals.additions} −${totals.deletions}`;
}

/** True when the strip should be visible. */
export function hasCodeChangeTotals(totals: ChatCodeChangeTotals | undefined): boolean {
  if (!totals) return false;
  return totals.additions > 0 || totals.deletions > 0;
}

/**
 * Canonical viewers receive tool changes, not the legacy client's running total.
 * Derive display counts from recorded results without dirtying the chat or
 * estimating edits from tool arguments. Lazy sidebar shells must stay lazy.
 */
export function getChatCodeChangeTotals(chat: Chat, derived?: ChatCodeChangeTotals): ChatCodeChangeTotals {
  if (!isChatHistoryReady(chat) || (!(chat.chatCommandVersion === 1 || chat.agentConversation) && chat.codeChangeTotals)) {
    return chat.codeChangeTotals ?? { ...EMPTY_CODE_CHANGE_TOTALS };
  }
  // The same rows the edited-files card lists: no temporary files, no commit re-counts.
  return derived ?? summarizeChanges(chat.history, 0).totals;
}

/** Resolve file paths from a single codeChange payload. */
function pathsFromCodeChange(stats: CodeChangeStats): string[] {
  if (stats.path) return [stats.path];
  if (stats.paths?.length) return stats.paths;
  return [];
}

/**
 * Listing-safe: omitted/`true` means the transcript is in memory.
 * `false` is a summary placeholder — do not read `chat.history` (MIN-734).
 */
function isChatHistoryReady(chat: Chat): boolean {
  return chat.historyLoaded !== false;
}

/**
 * Aggregate per-file line stats and diff chunks from tool history.
 * Sorted by total changes descending (most-changed first).
 */
export function getPerFileChangeSummary(chat: Chat, start = 0, end?: number): FileChangeSummary[] {
  if (!isChatHistoryReady(chat)) return [];
  return getPerFileChangeSummaryForMessages(chat.history, start, end);
}

/** A chat's file rows and display totals in one pass (sidebar rows need both). */
export function summarizeChatChanges(chat: Chat): { rows: FileChangeSummary[]; totals: ChatCodeChangeTotals } {
  if (!isChatHistoryReady(chat)) return { rows: [], totals: getChatCodeChangeTotals(chat) };
  const summary = summarizeChanges(chat.history, 0);
  return { rows: summary.rows, totals: getChatCodeChangeTotals(chat, summary.totals) };
}

/** {@link getPerFileChangeSummary} over a bare transcript, such as a sub-agent run's messages. */
export function getPerFileChangeSummaryForMessages(messages: readonly unknown[], start = 0, end?: number): FileChangeSummary[] {
  return summarizeChanges(messages, start, end).rows;
}

/** +/− for a range: its listed rows, plus multi-file changes recorded without a per-file split. */
export function getChangeTotalsForMessages(messages: readonly unknown[], start = 0, end?: number): ChatCodeChangeTotals {
  return summarizeChanges(messages, start, end).totals;
}

type ChangeCounts = NonNullable<CodeChangeStats['files']>[number] | CodeChangeStats;

/**
 * Created / deleted for one recorded change to one file. The server stamps it;
 * older rows are read from the diff (only additions with no context lines is a
 * new file, only removals is a deleted one).
 */
function chunkLifecycle(counts: ChangeCounts | undefined): 'added' | 'deleted' | 'modified' | undefined {
  if (!counts) return undefined;
  if (counts.status) return counts.status;
  const lines = counts.diffLines;
  if (!lines?.length) return undefined;
  if (counts.deletions === 0 && lines.every((line) => line.type === 'add')) return 'added';
  if (counts.additions === 0 && lines.every((line) => line.type === 'remove')) return 'deleted';
  return 'modified';
}

interface FileLifecycle {
  createdByChat: boolean;
  endsDeleted: boolean;
}

function summarizeChanges(
  messages: readonly unknown[],
  start: number,
  end?: number,
): { rows: FileChangeSummary[]; totals: ChatCodeChangeTotals } {
  const last = end ?? messages.length - 1;
  const changes: Array<{ index: number; change: CodeChangeStats; paths: string[] }> = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i] as Chat['history'][number] | undefined;
    if (msg?.role !== 'tool') continue;
    const change = (msg as ToolResultMessage).codeChange;
    if (!change) continue;
    const paths = pathsFromCodeChange(change);
    if (paths.length) changes.push({ index: i, change, paths });
  }

  // A file the chat created and later removed (a scratch PR body) never reached
  // the repository: judged over the whole transcript so every card agrees.
  const lifecycle = new Map<string, FileLifecycle>();
  for (const { change, paths } of changes) {
    for (const path of paths) {
      const key = fileKey(path, change);
      if (change.source === 'git-commit') {
        // Committed: deleting it afterwards is a real change.
        lifecycle.set(key, { createdByChat: false, endsDeleted: false });
        continue;
      }
      const state = chunkLifecycle(countsFor(change, path, paths));
      const seen = lifecycle.get(key);
      lifecycle.set(key, {
        createdByChat: seen ? seen.createdByChat : state === 'added',
        endsDeleted: state === 'deleted',
      });
    }
  }

  const byPath = new Map<string, FileChangeSummary>();
  const rowEnds = new Map<FileChangeSummary, { first?: string; last?: string }>();
  const edited = new Set<string>();
  const totals = { ...EMPTY_CODE_CHANGE_TOTALS };
  for (const { index, change, paths } of changes) {
    if (index > last) break;
    const commit = change.source === 'git-commit';
    const inRange = index >= start;
    let unattributed = false;
    for (const path of paths) {
      const key = fileKey(path, change);
      // A commit of the chat's own edits is the same lines a second time.
      if (commit && edited.has(key)) continue;
      if (!commit) edited.add(key);
      const life = lifecycle.get(key);
      if (!inRange || (life?.createdByChat && life.endsDeleted)) continue;
      const rowKey = JSON.stringify([path, normalizeWorkspacePath(change.workspacePath ?? ''), change.gitBranch ?? '']);
      let row = byPath.get(rowKey);
      if (!row) {
        row = { path, additions: 0, deletions: 0, diffChunks: [] };
        if (change.workspacePath) row.workspacePath = change.workspacePath;
        if (change.gitBranch) row.gitBranch = change.gitBranch;
        byPath.set(rowKey, row);
      }
      const counts = countsFor(change, path, paths);
      const state = commit ? 'modified' : chunkLifecycle(counts);
      const ends = rowEnds.get(row);
      if (ends) ends.last = state;
      else rowEnds.set(row, { first: state, last: state });
      row.countsKnown = (row.countsKnown ?? true) && Boolean(counts);
      row.additions += counts?.additions ?? 0;
      row.deletions += counts?.deletions ?? 0;
      if (!counts) unattributed = true;
      // Multi-file mutations must not copy one file's diff into every row.
      if (counts?.diffLines?.length) {
        row.diffChunks.push({ lines: counts.diffLines, truncated: Boolean(counts.diffTruncated) });
      }
    }
    if (unattributed) {
      totals.additions += Math.max(0, change.additions);
      totals.deletions += Math.max(0, change.deletions);
    }
  }

  const rows = [...byPath.values()].sort((a, b) => {
    const totalA = a.additions + a.deletions;
    const totalB = b.additions + b.deletions;
    if (totalB !== totalA) return totalB - totalA;
    return a.path.localeCompare(b.path);
  });
  for (const row of rows) {
    const ends = rowEnds.get(row);
    if (ends?.last === 'deleted') row.status = 'deleted';
    else if (ends?.first === 'added') row.status = 'added';
    totals.additions += row.additions;
    totals.deletions += row.deletions;
  }
  return { rows, totals };
}

function fileKey(path: string, change: CodeChangeStats): string {
  return JSON.stringify([path, normalizeWorkspacePath(change.workspacePath ?? '')]);
}

function countsFor(change: CodeChangeStats, path: string, paths: string[]): ChangeCounts | undefined {
  return change.files?.find((file) => file.path === path) ?? (paths.length === 1 ? change : undefined);
}
