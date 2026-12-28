import { readChatLeadProjection } from '../chats/lead-schema.js';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { disposeCodexSessions } from '../generations/codex-app-server/lifecycle.js';
import { defaultSessionStateJson } from './home.js';
import {
  getSessionsDb,
  readSessionMeta,
  writeSessionMeta,
} from './sessions-db.js';
import {
  hashPayload,
  insertBoardLogRow,
  messageTextContent,
  trimBoardLog,
  upsertBoardTaskRow,
  upsertChatLoopRow,
  upsertChatRow,
  upsertChatRunRow,
  upsertGroupRow,
  upsertMessageRow,
  upsertSubAgentRunRow,
  upsertTerminalHistoryRow,
} from './sessions-import.js';
import {
  migrateChatRowV5ToV6,
  normalizeChatRow,
  normalizeGroupRow,
  normalizeSessionScalars,
  normalizeWorkspacePath,
  SESSION_SCHEMA_VERSION,
  validateSessionState,
} from './validators.js';

import { CHAT_DETAIL_META_KEYS, isRunStub, mergeRunOverStored, RUN_DETAIL_KEYS, slimChatSummary } from './chat-detail.js';
import { runSessionsMaintenance } from './sessions-maintenance.js';
import { isDeletedManagedConversation, isManagedConversation, readAgentConversationProjection } from '../chats/schema.js';
import { ChatContractError } from '../chats/contracts.js';
import { readChatActivity } from '../chats/activity.js';
import { exportChatArchive } from '../chats/archive.js';
import { readChatPresentationRevision, readChatPresentationRevisions, advanceChatPresentationRevision, hasChatPresentationChanges } from '../chats/presentation-revision.js';
import { ensureActiveGoal } from '../../src/state/session-schema.mjs';

const MAX_TERMINAL_HISTORY = 50;

const PRUNE_GUARD_MIN_CHATS = 5;
const PRUNE_GUARD_MAX_RATIO = 0.5;

export function readSessionRevision(db = getSessionsDb()) {
  const value = readSessionMeta(db, 'revision');
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function bumpSessionRevision(db = getSessionsDb()) {
  const current = readSessionMeta(db, 'revision');
  const next = (typeof current === 'number' && Number.isFinite(current) ? current : 0) + 1;
  writeSessionMeta(db, 'revision', next);
  return next;
}

/**
 * @param {unknown} baseRevision
 */
function assertSessionRevision(baseRevision, db = getSessionsDb()) {
  if (baseRevision === undefined || baseRevision === null) return;
  const expected = Number(baseRevision);
  if (!Number.isFinite(expected)) return;
  const current = readSessionRevision(db);
  if (expected === current) return;
  const err = new Error('Session state changed in another window');
  /** @type {Error & { statusCode?: number, revision?: number }} */ (err).statusCode = 409;
  /** @type {Error & { revision?: number }} */ (err).revision = current;
  throw err;
}

/** Reject a write composed from an older version of any chat it changes. */
function assertChatRevisions(db, ids, bases, { allowRequestChanges = false } = {}) {
  if (!bases || typeof bases !== 'object' || Array.isArray(bases)) return;
  const read = db.prepare('SELECT revision, write_revision FROM chat_revisions WHERE chat_id = ?');
  for (const id of ids) {
    const expected = bases[id];
    if (!Number.isSafeInteger(expected) || expected < 0) {
      const err = new Error(`Missing chat revision for ${id}`);
      err.statusCode = 409;
      err.revision = readSessionRevision(db);
      err.conflictingChatIds = [id];
      throw err;
    }
    const row = read.get(id);
    const current = row?.revision ?? 0;
    if (current === expected) continue;
    if (allowRequestChanges && !isManagedConversation(db, id) && expected >= (row?.write_revision ?? current) && expected < current) continue;
    const err = new Error(`Chat ${id} changed in another window; reload before saving`);
    err.statusCode = 409;
    err.revision = readSessionRevision(db);
    err.conflictingChatIds = [id];
    throw err;
  }
}

/** Preserve the version displaced by an automatic save recovery, in the same transaction. */
function preserveConflictingChat(db, row) {
  const meta = parseJson(row.meta_json, {});
  const id = randomUUID();
  // A recovery is a passive transcript, never a second owner of agents, loops or a worktree.
  const chat = normalizeChatRow({
    id, name: `${row.name || 'Chat'} (recovered)`, workspacePath: row.workspace_path,
    providerId: row.provider_id, modelId: row.model_id, modeId: row.mode_id,
    composerDraft: meta.composerDraft, archivedAt: Date.now(), subAgentAutoResumeBlocked: true,
    history: db.prepare('SELECT payload_json FROM messages WHERE chat_id=? ORDER BY seq').all(row.id)
      .map(message => JSON.parse(message.payload_json)),
    updatedAt: row.updated_at, lastMessageAt: row.last_message_at,
  });
  const sortIndex = db.prepare('SELECT COALESCE(MAX(sort_index), -1) + 1 AS next FROM chats').get().next;
  upsertChatWithOptionalHistory(db, chat, sortIndex, true);
  return id;
}

/** Only explicit user edits opt in; whole-state boot descriptions retain strict CAS. */
function recoverSessionPatchConflicts(db, body) {
  if (body.recoverConflicts !== true) return [];
  const recovered = [];
  const bases = { ...body.chatBaseRevisions }, presentationBases = { ...body.chatBasePresentationRevisions };
  for (const raw of Array.isArray(body.chats) ? body.chats : []) {
    const id = raw?.id, expected = bases[id];
    if (!Number.isSafeInteger(expected) || expected < 0) continue;
    const row = db.prepare('SELECT * FROM chats WHERE id=?').get(id);
    if (!row) continue;
    const revision = db.prepare('SELECT revision,write_revision FROM chat_revisions WHERE chat_id=?').get(id);
    const presentation = readChatPresentationRevision(db, id);
    const expectedPresentation = presentationBases[id];
    const usesPresentation = presentation !== null && Number.isSafeInteger(expectedPresentation) && expectedPresentation >= 0;
    const conflict = usesPresentation ? expectedPresentation < presentation
      : expected < (revision?.revision ?? 0) && (isManagedConversation(db, id) || expected < (revision?.write_revision ?? 0));
    if (!conflict) continue;
    const meta = parseJson(row.meta_json, {});
    // Only a genuine legacy transcript conflict needs message bodies. Managed
    // metadata and history-omitted writes must remain independent of transcript size.
    let historyChanged = false;
    if (!isManagedConversation(db, id) && wireChatIncludesHistory(raw)) {
      const storedHistory = db.prepare('SELECT payload_json FROM messages WHERE chat_id=? ORDER BY seq').all(id)
        .map(message => JSON.parse(message.payload_json));
      historyChanged = JSON.stringify(raw.history) !== JSON.stringify(storedHistory);
    }
    if (historyChanged || hasChatPresentationChanges({ ...meta, name: row.name, groupId: row.group_id }, raw)) {
      recovered.push(preserveConflictingChat(db, row));
    }
    bases[id] = revision?.revision ?? 0;
    if (usesPresentation) presentationBases[id] = presentation;
  }
  for (const id of Array.isArray(body.deleteChatIds) ? body.deleteChatIds : []) {
    const expected = bases[id];
    if (!Number.isSafeInteger(expected) || expected < 0 || isManagedConversation(db, id)) continue;
    const revision = db.prepare('SELECT revision FROM chat_revisions WHERE chat_id=?').get(id)?.revision ?? 0;
    if (expected >= revision) continue;
    const row = db.prepare('SELECT * FROM chats WHERE id=?').get(id);
    if (row) recovered.push(preserveConflictingChat(db, row));
    bases[id] = revision;
  }
  body.chatBaseRevisions = bases;
  if (body.chatBasePresentationRevisions !== undefined) body.chatBasePresentationRevisions = presentationBases;
  return recovered;
}

/** New clients fence managed safe metadata independently of canonical activity. */
function assertChatPresentationBases(db, ids, bases) {
  if (bases === undefined) return new Set();
  if (!bases || typeof bases !== 'object' || Array.isArray(bases)) throw new ChatContractError('invalid_request', 'Invalid conversation presentation revisions');
  for (const [id, expected] of Object.entries(bases)) {
    if (!Number.isSafeInteger(expected) || expected < 0) throw new ChatContractError('invalid_request', 'Invalid conversation presentation revision');
    const current = readChatPresentationRevision(db, id);
    if (current === null) throw new ChatContractError('invalid_request', 'Presentation revisions apply only to existing managed conversations');
  }
  const protectedIds = new Set();
  for (const id of ids) {
    if (!Object.hasOwn(bases, id)) continue;
    const current = readChatPresentationRevision(db, id);
    if (current === null) continue;
    const expected = bases[id];
    if (current !== expected) {
      const err = new Error(`Chat ${id} presentation changed in another window; reload before saving`);
      err.statusCode = 409; err.revision = readSessionRevision(db); err.conflictingChatIds = [id];
      err.chatPresentationRevisions = { [id]: current };
      err.presentationConflict = { chatId: id, expectedRevision: expected ?? null, currentRevision: current };
      throw err;
    }
    protectedIds.add(id);
  }
  return protectedIds;
}

export function readSessionChatPresentationRevisions(ids, db = getSessionsDb()) {
  return readChatPresentationRevisions(db, ids);
}

function stampChatRevisions(db, ids, revision) {
  const write = db.prepare(`INSERT INTO chat_revisions (chat_id, revision, write_revision) VALUES (?, ?, ?)
    ON CONFLICT(chat_id) DO UPDATE SET revision = excluded.revision, write_revision = excluded.write_revision`);
  for (const id of ids) write.run(id, revision, revision);
}

function readChatRevisions(db, ids) {
  const read = db.prepare('SELECT revision FROM chat_revisions WHERE chat_id = ?');
  return Object.fromEntries(ids.map((id) => [id, read.get(id)?.revision ?? 0]));
}

/** @type {WeakMap<import('better-sqlite3').Database, Record<string, import('better-sqlite3').Statement>>} */
const readStmtsByDb = new WeakMap();

const RUN_STUB_PAYLOAD_SQL = `json_remove(payload_json, ${RUN_DETAIL_KEYS.map((key) => `'$.${key}'`).join(', ')})`;

/**
 * @param {import('better-sqlite3').Database} db
 */
function getReadStmts(db) {
  let stmts = readStmtsByDb.get(db);
  if (stmts) return stmts;
  stmts = {
    chats: db.prepare('SELECT * FROM chats ORDER BY sort_index ASC, id ASC'),
    messages: db.prepare(
      'SELECT chat_id, seq, payload_json FROM messages ORDER BY chat_id ASC, seq ASC',
    ),
    terminal: db.prepare(
      'SELECT * FROM chat_terminal_history ORDER BY chat_id ASC, seq ASC',
    ),
    runs: db.prepare(
      'SELECT chat_id, run_id, payload_json FROM chat_runs ORDER BY chat_id ASC, run_id ASC',
    ),
    subAgentRuns: db.prepare(
      'SELECT chat_id, run_id, payload_json FROM chat_sub_agent_runs ORDER BY chat_id ASC, run_id ASC',
    ),
    loops: db.prepare(
      'SELECT chat_id, loop_id, payload_json FROM chat_loops ORDER BY chat_id ASC, loop_id ASC',
    ),
    groups: db.prepare('SELECT * FROM groups ORDER BY sort_order ASC, id ASC'),
    boardTasks: db.prepare(
      'SELECT group_id, task_id, payload_json FROM board_tasks ORDER BY group_id ASC, task_id ASC',
    ),
    boardLog: db.prepare(
      'SELECT * FROM board_log ORDER BY group_id ASC, seq ASC',
    ),
    sessionMeta: db.prepare('SELECT key, value FROM session_meta'),
    chatIds: db.prepare('SELECT id FROM chats ORDER BY sort_index ASC, id ASC'),
    chatsSinceRevision: db.prepare(
      `SELECT c.* FROM chats c JOIN chat_revisions r ON r.chat_id = c.id
       WHERE r.revision > ? ORDER BY c.sort_index ASC, c.id ASC`,
    ),
    terminalForChat: db.prepare(
      'SELECT * FROM chat_terminal_history WHERE chat_id = ? ORDER BY seq ASC',
    ),
    runsForChat: db.prepare(
      'SELECT payload_json FROM chat_runs WHERE chat_id = ? ORDER BY run_id ASC',
    ),
    subAgentRunsForChat: db.prepare(
      'SELECT payload_json FROM chat_sub_agent_runs WHERE chat_id = ? ORDER BY run_id ASC',
    ),
    loopsForChat: db.prepare(
      'SELECT payload_json FROM chat_loops WHERE chat_id = ? ORDER BY loop_id ASC',
    ),
    // Summaries carry run stubs; SQLite drops the heavy fields before they are parsed.
    runStubs: db.prepare(
      `SELECT chat_id, run_id, ${RUN_STUB_PAYLOAD_SQL} AS payload_json FROM chat_runs ORDER BY chat_id ASC, run_id ASC`,
    ),
    runStubsForChat: db.prepare(
      `SELECT ${RUN_STUB_PAYLOAD_SQL} AS payload_json FROM chat_runs WHERE chat_id = ? ORDER BY run_id ASC`,
    ),
    runForChat: db.prepare('SELECT payload_json FROM chat_runs WHERE chat_id = ? AND run_id = ?'),
    lastChatProfile: db.prepare(`SELECT profile_id, profile_version,
      CASE WHEN json_valid(payload_json) THEN json_type(payload_json, '$.modelSelection') END AS selection_type,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.modelSelection.options.reasoningEffort') END AS reasoning_effort,
      CASE WHEN json_valid(payload_json) THEN json_extract(payload_json, '$.modelSelection.options.thinkingMode') END AS thinking_mode
      FROM chat_execution_profiles WHERE chat_id=? ORDER BY rowid DESC LIMIT 1`),
    managedWorkspaceFlags: db.prepare(`SELECT
      json_extract(meta_json,'$.explicitOrdinaryRoot') AS explicit,
      json_extract(meta_json,'$.worktreeEnabled') AS enabled,
      json_extract(meta_json,'$.worktreeSetupRequired') AS required,
      json_extract(meta_json,'$.chatWorktreeManaged') AS owned,
      json_extract(meta_json,'$.movedTo') AS moved_to,
      json_extract(meta_json,'$.movedFrom') AS moved_from,
      json_extract(meta_json,'$.linked.source') AS linked_source,
      json_extract(meta_json,'$.linked.name') AS linked_name,
      json_extract(meta_json,'$.todos') AS todos,
      json_extract(meta_json,'$.todosUpdatedAt') AS todos_updated_at
      FROM chat_conversation_state WHERE chat_id=?`),
  };
  readStmtsByDb.set(db, stmts);
  return stmts;
}

function parseJson(raw, fallback) {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/**
 * @template T
 * @param {T[]} rows
 * @param {(row: T) => string} keyFn
 */
function bucketBy(rows, keyFn) {
  /** @type {Map<string, T[]>} */
  const map = new Map();
  for (const row of rows) {
    const key = keyFn(row);
    const list = map.get(key);
    if (list) list.push(row);
    else map.set(key, [row]);
  }
  return map;
}

function terminalRowToRecord(row) {
  /** @type {Record<string, unknown>} */
  const record = {
    id: typeof row.id === 'string' ? row.id : '',
    command: typeof row.command === 'string' ? row.command : '',
    cwd: typeof row.cwd === 'string' ? row.cwd : '',
    source: row.source === 'user' ? 'user' : 'agent',
    startedAt: typeof row.started_at === 'number' ? row.started_at : 0,
    finishedAt: typeof row.finished_at === 'number' ? row.finished_at : 0,
    timedOut: row.timed_out === 1,
    logPath: typeof row.log_path === 'string' ? row.log_path : '',
  };
  if (typeof row.tool_call_id === 'string' && row.tool_call_id) {
    record.toolCallId = row.tool_call_id;
  }
  if (typeof row.exit_code === 'number') {
    record.exitCode = row.exit_code;
  }
  return record;
}

function boardLogRowToEvent(row) {
  const detail = parseJson(row.detail_json, {});
  /** @type {Record<string, unknown>} */
  const event = {
    id: typeof row.event_id === 'string' ? row.event_id : '',
    ts: typeof row.ts === 'number' ? row.ts : 0,
    type: typeof row.type === 'string' ? row.type : '',
    level: typeof row.level === 'string' ? row.level : 'info',
    message: typeof row.message === 'string' ? row.message : '',
  };
  if (typeof row.task_id === 'string' && row.task_id) {
    event.taskId = row.task_id;
  }
  if (detail && typeof detail === 'object' && Object.keys(detail).length > 0) {
    event.detail = detail;
  }
  return event;
}

/**
 * @param {Record<string, any>} row
 * @param {{ messages: unknown[], terminalHistory: Record<string, unknown>[], runs: unknown[], subAgentRuns: unknown[], activeLoops: unknown[], }} children
 */
function stitchChat(row, children) {
  const meta = parseJson(row.meta_json, {});
  /** @type {Record<string, unknown>} */
  const chat = {
    ...(meta && typeof meta === 'object' ? meta : {}),
    id: row.id,
    name: row.name ?? '',
    history: children.messages,
    updatedAt: typeof row.updated_at === 'number' ? row.updated_at : 0,
    lastMessageAt: typeof row.last_message_at === 'number' ? row.last_message_at : 0,
  };
  // Relations are server-owned rows, never claims supplied in a generic save.
  delete chat.agentConversation;
  delete chat.chatCommandVersion;
  delete chat.explicitOrdinaryRoot;
  delete chat.profileReference;
  for (const key of ['agentExecution', 'agentPendingCommand', 'agentActivityCursor', 'agentRequestSummary', 'agentRequests',
    'agentTaskAttention', 'agentModelSelection', 'agentAuthority', 'agentPresentationRevision']) delete chat[key];
  const db = getSessionsDb();
  const agentConversation = readAgentConversationProjection(db, row.id);
  if (agentConversation) chat.agentConversation = agentConversation;
  // The Lead role and "started by the Lead" are server-owned rows too.
  delete chat.lead; delete chat.startedByLead; delete chat.leadElsewhere;
  delete chat.movedTo; delete chat.movedFrom; delete chat.linked;
  Object.assign(chat, readChatLeadProjection(db, row.id));
  if (isManagedConversation(db, row.id)) {
    chat.chatCommandVersion = 1;
    const flags = getReadStmts(db).managedWorkspaceFlags.get(row.id);
    if (row.message_count === 0 && flags?.explicit === 1) chat.explicitOrdinaryRoot = true;
    // Legacy row metadata is only a fallback until the canonical owner writes
    // a choice. In particular, a saved false must override a stale true.
    for (const [field, value] of Object.entries({
      worktreeEnabled: flags?.enabled, worktreeSetupRequired: flags?.required, chatWorktreeManaged: flags?.owned,
    })) {
      if (value === 1) chat[field] = true;
      else if (value === 0) chat[field] = false;
    }
    for (const [field, value] of [['movedTo', flags?.moved_to], ['movedFrom', flags?.moved_from]]) {
      const moved = parseJson(value, null);
      if (moved) chat[field] = moved;
    }
    if (flags?.linked_source && !chat.lead) chat.linked = { source: flags.linked_source, name: flags.linked_name };
    // todo_write saves the checklist in the conversation state, as chat frames
    // read it. Project it so a sessions refresh cannot drop a live checklist
    // (or bring back a stale one) until the next frame (#1506).
    const todos = typeof flags?.todos === 'string' ? parseJson(flags.todos, null) : null;
    if (Array.isArray(todos) && todos.length) {
      chat.todos = todos;
      if (typeof flags?.todos_updated_at === 'number') chat.todosUpdatedAt = flags.todos_updated_at;
      else delete chat.todosUpdatedAt;
    } else {
      delete chat.todos;
      delete chat.todosUpdatedAt;
    }
  }
  const profile = getReadStmts(db).lastChatProfile.get(row.id);
  if (profile) chat.profileReference = { profileId: profile.profile_id, profileVersion: profile.profile_version };
  // A managed chat's reasoning lives in its execution profile; the row's meta copy
  // is whatever a window last saved and can trail a configure. Project the profile,
  // as chat frames do, so a sessions refresh cannot revert the composer's choice.
  if (chat.chatCommandVersion === 1 && profile?.selection_type === 'object') {
    for (const [field, value] of [['reasoningEffort', profile.reasoning_effort], ['thinkingMode', profile.thinking_mode]]) {
      if (typeof value === 'string' && value) chat[field] = value;
      else delete chat[field];
    }
  }

  if (row.kind) chat.kind = row.kind;
  // Stored app_scope calendar/email (removed apps) is dropped.
  if (row.expert_id) chat.expertId = row.expert_id;
  if (row.workspace_path) chat.workspacePath = row.workspace_path;
  else chat.workspacePath = '';
  if (row.provider_id) chat.providerId = row.provider_id;
  chat.modelId = typeof row.model_id === 'string' ? row.model_id : '';
  if (row.mode_id) chat.modeId = row.mode_id;
  if (row.group_id) chat.groupId = row.group_id;
  if (row.board_group_id) chat.boardGroupId = row.board_group_id;
  if (row.board_task_id) chat.boardTaskId = row.board_task_id;
  if (row.worktree_root) chat.worktreeRoot = row.worktree_root;
  if (row.git_branch) chat.gitBranch = row.git_branch;
  if (row.unread === 1) chat.unread = true;
  if (row.turn_error === 1) chat.turnError = true;
  if (typeof row.last_assistant_at === 'number' && row.last_assistant_at > 0) {
    chat.lastAssistantAt = row.last_assistant_at;
  }

  if (children.terminalHistory.length) {
    chat.terminalHistory = children.terminalHistory;
  }
  if (children.runs.length) chat.runs = children.runs;
  if (children.subAgentRuns.length) chat.subAgentRuns = children.subAgentRuns;
  if (children.activeLoops.length) chat.activeLoops = children.activeLoops;

  if (chat.chatCommandVersion === 1) {
    Object.assign(chat, readChatActivity(db, row.id), readManagedHistoryVersion(db, row.id, row.history_digest));
  }

  return chat;
}

/**
 * @param {Record<string, any>} row
 * @param {unknown[]} tasks
 * @param {Record<string, unknown>[]} log
 */
function stitchGroup(row, tasks, log) {
  const payload = parseJson(row.payload_json, {});
  const boardState = parseJson(row.board_state_json, {});
  /** @type {Record<string, unknown>} */
  const group = {
    ...(payload && typeof payload === 'object' ? payload : {}),
    id: row.id,
    name: row.name ?? '',
    workspacePath: row.workspace_path ?? '',
    collapsed: row.collapsed === 1,
    order: typeof row.sort_order === 'number' ? row.sort_order : 0,
    createdAt: typeof row.created_at === 'number' ? row.created_at : 0,
  };
  if (row.orchestrate_plan_path) {
    group.orchestratePlanPath = row.orchestrate_plan_path;
  }
  if (row.view_mode) group.viewMode = row.view_mode;
  if (row.planner_chat_id) group.plannerChatId = row.planner_chat_id;

  const hasBoard =
    (boardState && typeof boardState === 'object' && Object.keys(boardState).length > 0) ||
    tasks.length > 0 ||
    log.length > 0;
  if (hasBoard) {
    group.orchestrateBoard = {
      ...(boardState && typeof boardState === 'object' ? boardState : {}),
      tasks,
      log,
    };
  }
  return group;
}

export function readWholeSessionState() {
  const db = getSessionsDb();
  const stmts = getReadStmts(db);

  const chatRows = stmts.chats.all();
  if (!chatRows.length) {
    return defaultSessionStateJson();
  }

  const messageRows = stmts.messages.all();
  const terminalRows = stmts.terminal.all();
  const runRows = stmts.runs.all();
  const subAgentRows = stmts.subAgentRuns.all();
  const loopRows = stmts.loops.all();
  const groupRows = stmts.groups.all();
  const boardTaskRows = stmts.boardTasks.all();
  const boardLogRows = stmts.boardLog.all();
  void stmts.sessionMeta.all();

  const messagesByChat = bucketBy(messageRows, (r) => r.chat_id);
  const terminalByChat = bucketBy(terminalRows, (r) => r.chat_id);
  const runsByChat = bucketBy(runRows, (r) => r.chat_id);
  const subAgentsByChat = bucketBy(subAgentRows, (r) => r.chat_id);
  const loopsByChat = bucketBy(loopRows, (r) => r.chat_id);
  const tasksByGroup = bucketBy(boardTaskRows, (r) => r.group_id);
  const logByGroup = bucketBy(boardLogRows, (r) => r.group_id);

  const chats = chatRows.map((row) => {
    const messages = (messagesByChat.get(row.id) ?? []).map((m) =>
      parseJson(m.payload_json, null),
    ).filter((m) => m && typeof m === 'object');
    const terminalHistory = (terminalByChat.get(row.id) ?? []).map(terminalRowToRecord);
    const runs = (runsByChat.get(row.id) ?? []).map((r) => parseJson(r.payload_json, null)).filter(
      (r) => r && typeof r === 'object',
    );
    const subAgentRuns = (subAgentsByChat.get(row.id) ?? [])
      .map((r) => parseJson(r.payload_json, null))
      .filter((r) => r && typeof r === 'object');
    const activeLoops = (loopsByChat.get(row.id) ?? [])
      .map((r) => parseJson(r.payload_json, null))
      .filter((r) => r && typeof r === 'object');
    return stitchChat(row, {
      messages,
      terminalHistory,
      runs,
      subAgentRuns,
      activeLoops,
    });
  });

  const groups = groupRows.map((row) => {
    const tasks = (tasksByGroup.get(row.id) ?? [])
      .map((t) => parseJson(t.payload_json, null))
      .filter((t) => t && typeof t === 'object');
    const log = (logByGroup.get(row.id) ?? []).map(boardLogRowToEvent);
    return stitchGroup(row, tasks, log);
  });
  const chatPresentationRevisions = readChatPresentationRevisions(db, chatRows.map(row => row.id));

  /** @type {Record<string, unknown>} */
  const raw = {
    revision: readSessionRevision(),
    chatRevisions: readChatRevisions(db, chatRows.map((row) => row.id)),
    ...(Object.keys(chatPresentationRevisions).length ? { chatPresentationRevisions } : {}),
    version: readSessionMeta(db, 'schemaVersion') ?? 6,
    activeId: readSessionMeta(db, 'activeId') ?? '',
    sidebarCollapsed: !!readSessionMeta(db, 'sidebarCollapsed'),
    lastActiveChatIdByWorkspace: readSessionMeta(db, 'lastActiveChatIdByWorkspace') ?? {},
    lastActiveChatIdByApp: readSessionMeta(db, 'lastActiveChatIdByApp') ?? {},
    groups,
    chats,
  };

  const sidebarWidth = readSessionMeta(db, 'sidebarWidth');
  if (typeof sidebarWidth === 'number') raw.sidebarWidth = sidebarWidth;
  const activeBoardGroupId = readSessionMeta(db, 'activeBoardGroupId');
  if (typeof activeBoardGroupId === 'string' && activeBoardGroupId) {
    raw.activeBoardGroupId = activeBoardGroupId;
  }
  const lastBoardGroupId = readSessionMeta(db, 'lastBoardGroupId');
  if (typeof lastBoardGroupId === 'string' && lastBoardGroupId) {
    raw.lastBoardGroupId = lastBoardGroupId;
  }
  const codeChangeTotalsByWorkspace = readSessionMeta(db, 'codeChangeTotalsByWorkspace');
  if (codeChangeTotalsByWorkspace && typeof codeChangeTotalsByWorkspace === 'object') {
    raw.codeChangeTotalsByWorkspace = codeChangeTotalsByWorkspace;
  }

  return {
    ...validateSessionState(raw),
    revision: raw.revision,
    chatRevisions: raw.chatRevisions,
    ...(raw.chatPresentationRevisions ? { chatPresentationRevisions: raw.chatPresentationRevisions } : {}),
  };
}

/**
 * @param {unknown} raw
 */
function wireChatIncludesHistory(raw) {
  return (
    raw &&
    typeof raw === 'object' &&
    Object.prototype.hasOwnProperty.call(raw, 'history')
  );
}

/**
 * @param {unknown[]} rawChats
 * @returns {Map<string, Record<string, unknown>>}
 */
function indexRawWireChats(rawChats) {
  /** @type {Map<string, Record<string, unknown>>} */
  const map = new Map();
  if (!Array.isArray(rawChats)) return map;
  for (const raw of rawChats) {
    if (!raw || typeof raw !== 'object') continue;
    const id = /** @type {Record<string, unknown>} */ (raw).id;
    if (typeof id === 'string' && id) {
      map.set(id, /** @type {Record<string, unknown>} */ (raw));
    }
  }
  return map;
}

/**
 * @param {import('better-sqlite3').Database} db
 * @param {string} chatId
 */
function readChatMessageDerived(db, chatId) {
  const row = db
    .prepare(
      'SELECT message_count, last_message_preview, history_digest FROM chats WHERE id = ?',
    )
    .get(chatId);
  if (!row) {
    return { messageCount: 0, lastMessagePreview: '', historyDigest: '' };
  }
  return {
    messageCount: row.message_count ?? 0,
    lastMessagePreview: row.last_message_preview ?? '',
    historyDigest: row.history_digest ?? '',
  };
}

/**
 * @param {import('better-sqlite3').Database} db
 * @param {Record<string, any>} chat
 * @param {number} sortIndex
 * @param {boolean} syncHistory
 * @returns {boolean}
 */
function upsertChatWithOptionalHistory(db, chat, sortIndex, syncHistory, { replacePresentation = false, rawChat = chat } = {}) {
  const chatId = String(chat.id);
  if (isDeletedManagedConversation(db, chatId)) {
    throw new ChatContractError('stale_revision', 'A deleted managed chat cannot be recreated by a session save');
  }
  if (isManagedConversation(db, chatId)) {
    if (replacePresentation) {
      for (const key of ['name', 'groupId', 'composerDraft']) if (rawChat[key] !== undefined && typeof rawChat[key] !== 'string') throw new ChatContractError('invalid_request', 'Invalid conversation presentation field ' + key);
      if (rawChat.pinnedAt !== undefined && (!Number.isFinite(rawChat.pinnedAt) || rawChat.pinnedAt <= 0)) throw new ChatContractError('invalid_request', 'Invalid conversation pinned timestamp');
      if (rawChat.archivedAt !== undefined && (!Number.isFinite(rawChat.archivedAt) || rawChat.archivedAt <= 0)) throw new ChatContractError('invalid_request', 'Invalid conversation archive timestamp');
    }
    const stored = db.prepare('SELECT name,group_id,meta_json FROM chats WHERE id = ?').get(chatId);
    const meta = parseJson(stored?.meta_json, {});
    const presentationBefore = { ...meta, name: stored.name, groupId: stored.group_id };
    // Legacy viewers can still save presentation state without owning the
    // transcript, captured model, workspace, profile, or execution records.
    for (const key of ['pinnedAt', 'archivedAt', 'composerDraft']) {
      if (Object.prototype.hasOwnProperty.call(chat, key)) {
        meta[key] = chat[key];
      } else if (replacePresentation) delete meta[key];
    }
    // /goal loop state is renderer-owned controller metadata, not a presentation
    // edit: it never advances the presentation revision. Explicit null clears it.
    if (Object.prototype.hasOwnProperty.call(rawChat, 'activeGoal')) {
      const goal = ensureActiveGoal(rawChat.activeGoal);
      if (goal) meta.activeGoal = goal;
      else delete meta.activeGoal;
    }
    if (replacePresentation && !Number.isFinite(meta.pinnedAt)) delete meta.pinned;
    db.prepare('UPDATE chats SET name = ?, group_id = ?, updated_at = MAX(updated_at, ?), meta_json = ? WHERE id = ?')
      .run(chat.name ?? '', chat.groupId ?? '',
        Number.isFinite(chat.updatedAt) ? chat.updatedAt : 0, JSON.stringify(meta), chatId);
    if (hasChatPresentationChanges(presentationBefore, { ...meta, name: chat.name, groupId: chat.groupId })) advanceChatPresentationRevision(db, chatId);
    return true;
  }
  // Nothing clears these on purpose, and a client that never fetched a chat's
  // detail (or predates it) omits them: keep what is stored.
  const keep = { keepPriorMetaKeys: CHAT_DETAIL_META_KEYS };
  if (syncHistory) {
    const history = Array.isArray(chat.history) ? chat.history : [];
    upsertChatRow(db, chat, sortIndex, readChatMessageDerived(db, chatId), keep);
    const derived = syncMessages(db, chatId, history);
    upsertChatRow(db, chat, sortIndex, derived, keep);
  } else {
    const existing = db.prepare('SELECT id FROM chats WHERE id = ?').get(chatId);
    if (!existing) {
      console.warn(
        `[sessions] refusing to create chat ${chatId} from a history-omitting write`,
      );
      return false;
    }
    const derived = readChatMessageDerived(db, chatId);
    upsertChatRow(db, chat, sortIndex, derived, keep);
  }
  // Without history the runs and sub-agent runs are partial: update, never prune.
  syncChatRuns(db, chatId, Array.isArray(chat.runs) ? chat.runs : [], { prune: syncHistory });
  syncSubAgentRuns(db, chatId, Array.isArray(chat.subAgentRuns) ? chat.subAgentRuns : [], { prune: syncHistory });
  syncChatLoops(db, chatId, Array.isArray(chat.activeLoops) ? chat.activeLoops : []);
  return true;
}

/**
 * A deleted chat's screen recordings go with it. Loaded lazily and run after
 * the surrounding transaction: the store deletes only once the row is gone,
 * so a rolled-back delete keeps them.
 * @param {string} chatId
 */
function scheduleFluidCleanup(chatId) {
  void import('../fluid/store.js')
    .then(store => store.scheduleClipCleanupForChat(chatId))
    .catch(() => {});
}

/** A deleted chat's agent browsers close and their saved sign-ins are deleted. */
function scheduleAgentBrowserCleanup(chatId) {
  void import('../browser-agent-api.js')
    .then(api => api.forgetChatAgentBrowsers(chatId))
    .catch(() => {});
}

/**
 * @param {import('better-sqlite3').Database} db
 * @param {string[]} chatIds
 * @returns {number}
 */
function deleteChatRows(db, chatIds, { deferCleanup = false } = {}) {
  const delFts = db.prepare('DELETE FROM messages_fts WHERE chat_id = ?');
  const delChat = db.prepare('DELETE FROM chats WHERE id = ?');
  let removed = 0;
  for (const rawId of chatIds) {
    const id = typeof rawId === 'string' ? rawId.trim() : '';
    if (!id) continue;
    const active = db.prepare(
      "WITH RECURSIVE family(id) AS (SELECT ? UNION SELECT r.chat_id FROM chat_relations r JOIN family f ON r.parent_chat_id = f.id) SELECT 1 FROM chat_executions e JOIN family f ON e.chat_id = f.id WHERE e.status NOT IN ('completed','failed','stopped') UNION ALL SELECT 1 FROM chat_commands c JOIN family f ON c.chat_id=f.id WHERE c.state IN ('accepted','queued','waiting_for_host') UNION ALL SELECT 1 FROM chat_requests q JOIN family f ON q.chat_id=f.id WHERE q.state='pending' LIMIT 1",
    ).get(id);
    if (active) throw new ChatContractError('ownership_conflict', 'Resolve active work, queued inputs and pending questions before deleting this conversation');
    if (isManagedConversation(db, id)) {
      db.prepare('INSERT OR IGNORE INTO chat_conversation_tombstones (chat_id,deleted_at) VALUES (?,?)').run(id, Date.now());
    }
    delFts.run(id);
    const result = delChat.run(id);
    if (result.changes > 0) {
      removed += 1;
      if (!deferCleanup) void disposeCodexSessions(session => session.chatId === id, { forget: true, reason: 'The chat was deleted.' }).catch(() => {});
      scheduleFluidCleanup(id);
      scheduleAgentBrowserCleanup(id);
    }
  }
  return removed;
}

/**
 * @param {import('better-sqlite3').Database} db
 * @param {string} chatId
 * @param {Record<string, unknown>[]} history
 * @returns {{ messageCount: number, lastMessagePreview: string, historyDigest: string }}
 */
export function syncMessages(db, chatId, history) {
  const messages = Array.isArray(history) ? history : [];
  const hashes = messages.map((message) => hashPayload(JSON.stringify(message)));
  const historyDigest = hashPayload(hashes.join('\n'));
  const last = messages.length ? messages[messages.length - 1] : null;
  const lastMessagePreview = last ? messageTextContent(last).slice(0, 240) : '';
  const derived = {
    messageCount: messages.length,
    lastMessagePreview,
    historyDigest,
  };

  const chatRow = db
    .prepare('SELECT message_count, history_digest FROM chats WHERE id = ?')
    .get(chatId);
  if (
    chatRow &&
    chatRow.message_count === messages.length &&
    chatRow.history_digest === historyDigest
  ) {
    return derived;
  }

  const before = chatRow?.message_count ?? 0;
  if (before > 0 && messages.length < before) {
    console.warn(
      `[sessions] chat ${chatId} history ${before} → ${messages.length} messages`,
    );
  }

  const existing = db
    .prepare('SELECT seq, row_hash FROM messages WHERE chat_id = ? ORDER BY seq ASC')
    .all(chatId);

  if (existing.some(row => row.seq >= messages.length)) {
    db.prepare('DELETE FROM messages WHERE chat_id = ? AND seq >= ?').run(
      chatId,
      messages.length,
    );
    db.prepare('DELETE FROM messages_fts WHERE chat_id = ? AND seq >= ?').run(
      chatId,
      messages.length,
    );
  }

  // Settling an earlier assistant's stats must not rewrite its unchanged tail.
  const existingHashes = new Map(existing.map(row => [row.seq, row.row_hash]));
  for (let seq = 0; seq < messages.length; seq += 1) {
    if (existingHashes.get(seq) !== hashes[seq]) upsertMessageRow(db, chatId, seq, messages[seq]);
  }

  return derived;
}

/**
 * @param {import('better-sqlite3').Database} db
 * @param {string} chatId
 * @param {Record<string, any>[]} runs
 * @param {{ prune?: boolean }} [opts] `prune: false` keeps stored runs the write did not list.
 */
function syncChatRuns(db, chatId, runs, { prune = true } = {}) {
  const list = Array.isArray(runs) ? runs : [];
  const keep = [];
  for (const run of list) {
    const runId = typeof run?.runId === 'string' ? run.runId : '';
    if (!runId) continue;
    keep.push(runId);
    // A stub (from summaries) must not erase the stored message copy and snapshot.
    const stored = isRunStub(run)
      ? parseJson(getReadStmts(db).runForChat.get(chatId, runId)?.payload_json, null)
      : null;
    upsertChatRunRow(db, chatId, mergeRunOverStored(stored, run));
  }
  if (!prune) return;
  if (keep.length === 0) {
    db.prepare('DELETE FROM chat_runs WHERE chat_id = ?').run(chatId);
    return;
  }
  const placeholders = keep.map(() => '?').join(', ');
  db.prepare(
    `DELETE FROM chat_runs WHERE chat_id = ? AND run_id NOT IN (${placeholders})`,
  ).run(chatId, ...keep);
}

/**
 * @param {import('better-sqlite3').Database} db
 * @param {string} chatId
 * @param {Record<string, any>[]} runs
 * @param {{ prune?: boolean }} [opts] `prune: false` keeps stored runs the write did not list.
 */
function syncSubAgentRuns(db, chatId, runs, { prune = true } = {}) {
  const list = Array.isArray(runs) ? runs : [];
  const keep = [];
  for (const run of list) {
    const runId = typeof run?.runId === 'string' ? run.runId : '';
    if (!runId) continue;
    keep.push(runId);
    upsertSubAgentRunRow(db, chatId, run);
  }
  if (!prune) return;
  if (keep.length === 0) {
    db.prepare('DELETE FROM chat_sub_agent_runs WHERE chat_id = ?').run(chatId);
    return;
  }
  const placeholders = keep.map(() => '?').join(', ');
  db.prepare(
    `DELETE FROM chat_sub_agent_runs WHERE chat_id = ? AND run_id NOT IN (${placeholders})`,
  ).run(chatId, ...keep);
}

/**
 * @param {import('better-sqlite3').Database} db
 * @param {string} chatId
 * @param {Record<string, any>[]} loops
 */
function syncChatLoops(db, chatId, loops) {
  const list = Array.isArray(loops) ? loops : [];
  const keep = [];
  for (const loop of list) {
    const loopId = typeof loop?.id === 'number' ? loop.id : Number(loop?.id);
    if (!Number.isFinite(loopId)) continue;
    keep.push(loopId);
    upsertChatLoopRow(db, chatId, loop);
  }
  if (keep.length === 0) {
    db.prepare('DELETE FROM chat_loops WHERE chat_id = ?').run(chatId);
    return;
  }
  const placeholders = keep.map(() => '?').join(', ');
  db.prepare(
    `DELETE FROM chat_loops WHERE chat_id = ? AND loop_id NOT IN (${placeholders})`,
  ).run(chatId, ...keep);
}

/**
 * @param {import('better-sqlite3').Database} db
 * @param {string} groupId
 * @param {Record<string, any>[]} tasks
 */
function syncBoardTasks(db, groupId, tasks) {
  const list = Array.isArray(tasks) ? tasks : [];
  const keep = [];
  for (const task of list) {
    const taskId = typeof task?.id === 'string' ? task.id : '';
    if (!taskId) continue;
    keep.push(taskId);
    upsertBoardTaskRow(db, groupId, task);
  }
  if (keep.length === 0) {
    db.prepare('DELETE FROM board_tasks WHERE group_id = ?').run(groupId);
    return;
  }
  const placeholders = keep.map(() => '?').join(', ');
  db.prepare(
    `DELETE FROM board_tasks WHERE group_id = ? AND task_id NOT IN (${placeholders})`,
  ).run(groupId, ...keep);
}

/**
 * @param {import('better-sqlite3').Database} db
 * @param {string} groupId
 * @param {Record<string, any>[]} log
 */
function syncBoardLog(db, groupId, log) {
  db.prepare('DELETE FROM board_log WHERE group_id = ?').run(groupId);
  const list = Array.isArray(log) ? log : [];
  for (const event of list) {
    insertBoardLogRow(db, groupId, event);
  }
  trimBoardLog(db, groupId);
}

function writeScalars(db, state) {
  writeSessionMeta(db, 'schemaVersion', state.version ?? 6);
  writeSessionMeta(db, 'activeId', state.activeId ?? '');
  writeSessionMeta(db, 'sidebarCollapsed', !!state.sidebarCollapsed);
  if (typeof state.sidebarWidth === 'number') {
    writeSessionMeta(db, 'sidebarWidth', state.sidebarWidth);
  } else {
    writeSessionMeta(db, 'sidebarWidth', null);
  }
  if (typeof state.activeBoardGroupId === 'string') {
    writeSessionMeta(db, 'activeBoardGroupId', state.activeBoardGroupId);
  } else {
    writeSessionMeta(db, 'activeBoardGroupId', null);
  }
  if (typeof state.lastBoardGroupId === 'string') {
    writeSessionMeta(db, 'lastBoardGroupId', state.lastBoardGroupId);
  } else {
    writeSessionMeta(db, 'lastBoardGroupId', null);
  }
  writeSessionMeta(db, 'lastActiveChatIdByWorkspace', state.lastActiveChatIdByWorkspace ?? {});
  writeSessionMeta(db, 'lastActiveChatIdByApp', state.lastActiveChatIdByApp ?? {});
  if (state.codeChangeTotalsByWorkspace) {
    writeSessionMeta(db, 'codeChangeTotalsByWorkspace', state.codeChangeTotalsByWorkspace);
  } else {
    writeSessionMeta(db, 'codeChangeTotalsByWorkspace', null);
  }
}

/**
 * @param {Record<string, any>} state
 * @param {{ rawChats?: unknown[], deleteChatIds?: string[], deleteGroupIds?: string[], pruneMissingChats?: boolean, baseRevision?: number, chatBaseRevisions?: Record<string, number>, chatBasePresentationRevisions?: Record<string, number> }} [options]
 */
export function writeWholeSessionState(state, options = {}) {
  if (state?.conversationArchive || state?.kind === 'minnow.conversation-archive') throw new ChatContractError('invalid_request', 'Import a versioned conversation archive through /api/chats/archive/import');
  const db = getSessionsDb();
  const chats = Array.isArray(state.chats) ? state.chats : [];
  const groups = Array.isArray(state.groups) ? state.groups : [];
  const rawById = indexRawWireChats(options.rawChats);
  const pruneMissing = options.pruneMissingChats === true;
  const deleteChatIds = Array.isArray(options.deleteChatIds) ? options.deleteChatIds : [];
  const deleteGroupIds = Array.isArray(options.deleteGroupIds) ? options.deleteGroupIds : [];

  const tx = db.transaction(() => {
    assertSessionRevision(options.baseRevision);
    const changedIds = chats.map((chat) => String(chat?.id ?? '')).filter(Boolean);
    const presentationIds = assertChatPresentationBases(db, changedIds, options.chatBasePresentationRevisions);
    const chatBases = options.chatBasePresentationRevisions === undefined ? options.chatBaseRevisions : options.chatBaseRevisions ?? {};
    assertChatRevisions(db, changedIds.filter(id => !presentationIds.has(id)), chatBases, { allowRequestChanges: true });
    assertChatRevisions(db, deleteChatIds, chatBases);
    const prunedChatIds = [];
    writeScalars(db, state);

    deleteChatRows(db, deleteChatIds);
    for (const rawId of deleteGroupIds) {
      const id = typeof rawId === 'string' ? rawId.trim() : '';
      if (id) db.prepare('DELETE FROM groups WHERE id = ?').run(id);
    }

    const groupIds = [];
    for (const group of groups) {
      if (!group?.id) continue;
      groupIds.push(String(group.id));
      upsertGroupRow(db, group);
      const board = group.orchestrateBoard;
      syncBoardTasks(db, group.id, Array.isArray(board?.tasks) ? board.tasks : []);
      syncBoardLog(db, group.id, Array.isArray(board?.log) ? board.log : []);
    }
    if (pruneMissing) {
      if (groupIds.length === 0) {
        db.prepare('DELETE FROM groups').run();
      } else {
        const placeholders = groupIds.map(() => '?').join(', ');
        db.prepare(`DELETE FROM groups WHERE id NOT IN (${placeholders})`).run(...groupIds);
      }
    }

    const chatIds = [];
    chats.forEach((chat, sortIndex) => {
      if (!chat?.id) return;
      const chatId = String(chat.id);
      const hasHistoryKey =
        rawById.size === 0 || wireChatIncludesHistory(rawById.get(chatId) ?? {});

      if (upsertChatWithOptionalHistory(db, chat, sortIndex, hasHistoryKey, { replacePresentation: presentationIds.has(chatId), rawChat: rawById.get(chatId) ?? chat })) {
        chatIds.push(chatId);
      }
    });

    if (pruneMissing) {
      const keep = new Set(chatIds);
      const stored = db.prepare('SELECT id FROM chats').all().map((row) => String(row.id));
      const doomed = stored.filter((id) => !keep.has(id) && !isManagedConversation(db, id));
      assertChatRevisions(db, doomed, options.chatBaseRevisions);
      assertPruneIsSane(db, stored.length, doomed);
      deleteChatRows(db, doomed);
      prunedChatIds.push(...doomed);
    }

    const revision = bumpSessionRevision();
    stampChatRevisions(db, [...chatIds, ...deleteChatIds, ...prunedChatIds], revision);
    return { revision, chatPresentationRevisions: readChatPresentationRevisions(db, chatIds) };
  });
  return tx();
}

/**
 * @param {import('better-sqlite3').Database} db
 * @param {number} storedCount
 * @param {string[]} doomed
 */
function assertPruneIsSane(db, storedCount, doomed) {
  if (doomed.length === 0) return;
  const ratio = storedCount > 0 ? doomed.length / storedCount : 0;
  if (storedCount >= PRUNE_GUARD_MIN_CHATS && ratio > PRUNE_GUARD_MAX_RATIO) {
    const err = new Error(
      `Refusing to prune ${doomed.length} of ${storedCount} chats from one write`,
    );
    /** @type {Error & { statusCode?: number }} */ (err).statusCode = 409;
    throw err;
  }
  const messages = db
    .prepare(
      `SELECT COALESCE(SUM(message_count), 0) AS n FROM chats WHERE id IN (${doomed
        .map(() => '?')
        .join(', ')})`,
    )
    .get(...doomed);
  if ((messages?.n ?? 0) > 0) {
    console.warn(
      `[sessions] prune removing ${doomed.length} chats holding ${messages.n} messages`,
    );
  }
}

/**
 * @param {string} chatId
 * @param {Record<string, any>} record
 */
export function appendTerminalRun(chatId, record) {
  const trimmed = typeof chatId === 'string' ? chatId.trim() : '';
  if (!trimmed || !record || typeof record !== 'object') return;

  const db = getSessionsDb();
  const tx = db.transaction(() => {
    const chat = db.prepare('SELECT id FROM chats WHERE id = ?').get(trimmed);
    if (!chat) return;

    const countRow = db
      .prepare('SELECT COUNT(*) AS n FROM chat_terminal_history WHERE chat_id = ?')
      .get(trimmed);
    let count = countRow?.n ?? 0;
    while (count >= MAX_TERMINAL_HISTORY) {
      db.prepare(
        `DELETE FROM chat_terminal_history
         WHERE chat_id = ? AND seq = (
           SELECT MIN(seq) FROM chat_terminal_history WHERE chat_id = ?
         )`,
      ).run(trimmed, trimmed);
      count -= 1;
    }

    const maxRow = db
      .prepare(
        'SELECT COALESCE(MAX(seq), -1) AS m FROM chat_terminal_history WHERE chat_id = ?',
      )
      .get(trimmed);
    const nextSeq = (maxRow?.m ?? -1) + 1;
    upsertTerminalHistoryRow(db, trimmed, nextSeq, record);
    db.prepare('UPDATE chats SET updated_at = ? WHERE id = ?').run(Date.now(), trimmed);
  });
  tx();
}

/**
 * @param {string} chatId
 * @returns {Record<string, unknown>[]}
 */
export function readTerminalHistory(chatId) {
  const trimmed = typeof chatId === 'string' ? chatId.trim() : '';
  if (!trimmed) return [];
  const db = getSessionsDb();
  const rows = db
    .prepare(
      'SELECT * FROM chat_terminal_history WHERE chat_id = ? ORDER BY seq ASC',
    )
    .all(trimmed);
  return rows.map(terminalRowToRecord);
}

/**
 * @param {string} chatId
 * @returns {{ worktreeRoot: string | undefined, groupId: string | undefined }}
 */
export function resolveChatWorktreeContext(chatId) {
  const trimmed = typeof chatId === 'string' ? chatId.trim() : '';
  if (!trimmed) return { worktreeRoot: undefined, groupId: undefined };

  const db = getSessionsDb();
  const chat = db
    .prepare(
      `SELECT worktree_root, board_group_id, board_task_id
       FROM chats WHERE id = ?`,
    )
    .get(trimmed);
  if (!chat) return { worktreeRoot: undefined, groupId: undefined };

  const groupId = chat.board_group_id?.trim() || undefined;
  const direct = chat.worktree_root?.trim();
  if (direct) return { worktreeRoot: direct, groupId };

  const taskId = chat.board_task_id?.trim();
  const gId = chat.board_group_id?.trim();
  if (!taskId || !gId) return { worktreeRoot: undefined, groupId };

  const task = db
    .prepare(
      `SELECT worktree_path FROM board_tasks
       WHERE group_id = ? AND task_id = ?`,
    )
    .get(gId, taskId);
  return {
    worktreeRoot: task?.worktree_path?.trim() || undefined,
    groupId,
  };
}

/**
 * @param {{ chatId?: string, cwd?: string }} params
 * @returns {{ devPort: number, apiPort: number } | undefined}
 */
export function resolveBoardTaskPorts({ chatId, cwd } = {}) {
  const db = getSessionsDb();
  const API_PORT_OFFSET = 100;
  const trimmedChatId = typeof chatId === 'string' ? chatId.trim() : '';
  let resolvedCwd = typeof cwd === 'string' && cwd.trim() ? path.resolve(cwd.trim()) : '';

  if (trimmedChatId) {
    const ctx = resolveChatWorktreeContext(trimmedChatId);
    if (ctx.worktreeRoot) resolvedCwd = path.resolve(ctx.worktreeRoot);
  }
  if (!resolvedCwd) return undefined;

  const normalize = (p) => path.resolve(p).replace(/\\/g, '/').toLowerCase();
  const target = normalize(resolvedCwd);

  if (trimmedChatId) {
    const chat = db
      .prepare('SELECT board_group_id, board_task_id FROM chats WHERE id = ?')
      .get(trimmedChatId);
    const taskId = chat?.board_task_id?.trim();
    const groupId = chat?.board_group_id?.trim();
    if (taskId && groupId) {
      const task = db
        .prepare(
          `SELECT worktree_path, dev_port, api_port
           FROM board_tasks WHERE group_id = ? AND task_id = ?`,
        )
        .get(groupId, taskId);
      const wt = task?.worktree_path?.trim();
      if (
        task &&
        wt &&
        normalize(wt) === target &&
        typeof task.dev_port === 'number' &&
        Number.isFinite(task.dev_port) &&
        task.dev_port > 0
      ) {
        const apiPort =
          typeof task.api_port === 'number' && Number.isFinite(task.api_port) && task.api_port > 0
            ? task.api_port
            : task.dev_port + API_PORT_OFFSET;
        return { devPort: task.dev_port, apiPort };
      }
    }
  }

  const rows = db
    .prepare(
      `SELECT worktree_path, dev_port, api_port FROM board_tasks
       WHERE worktree_path != '' AND dev_port > 0`,
    )
    .all();
  for (const row of rows) {
    const wt = row.worktree_path?.trim();
    if (!wt || normalize(wt) !== target) continue;
    const apiPort =
      typeof row.api_port === 'number' && Number.isFinite(row.api_port) && row.api_port > 0
        ? row.api_port
        : row.dev_port + API_PORT_OFFSET;
    return { devPort: row.dev_port, apiPort };
  }
  return undefined;
}

/**
 * @returns {{ chatId: string, providerId: string, modelId: string } | null}
 */
export function readActiveChatModelBinding() {
  return readChatModelBinding(readSessionMeta(getSessionsDb(), 'activeId'));
}

export function readChatWorkspacePath(chatId) {
  return getSessionsDb().prepare('SELECT workspace_path FROM chats WHERE id = ?').get(chatId)?.workspace_path || '';
}

export function readChatModelBinding(activeId) {
  const db = getSessionsDb();
  if (typeof activeId !== 'string' || !activeId) return null;
  const chat = db
    .prepare('SELECT id, provider_id, model_id FROM chats WHERE id = ?')
    .get(activeId);
  if (!chat) return null;
  return {
    chatId: chat.id,
    providerId: typeof chat.provider_id === 'string' ? chat.provider_id : '',
    modelId: typeof chat.model_id === 'string' ? chat.model_id : '',
  };
}

export function readAllChatIds() {
  const db = getSessionsDb();
  return getReadStmts(db).chatIds.all().map((row) => row.id);
}

/**
 * @param {Record<string, any>} row
 * @param {{ runs?: unknown[], activeLoops?: unknown[], }} [children] `runs` are stubs.
 */
function chatRowToSummary(row, children = {}, compact = false) {
  const stitched = stitchChat(row, {
    messages: [],
    terminalHistory: [],
    runs: children.runs ?? [],
    subAgentRuns: [],
    activeLoops: children.activeLoops ?? [],
  });
  const { history: _history, ...rest } = slimChatSummary(stitched, { compact });
  void _history;
  /** @type {Record<string, unknown>} */
  const summary = {
    ...rest,
    messageCount: typeof row.message_count === 'number' ? row.message_count : 0,
    lastMessagePreview:
      typeof row.last_message_preview === 'string' ? row.last_message_preview : '',
  };
  if (typeof row.sort_index === 'number') summary.sortIndex = row.sort_index;
  if (typeof row.history_digest === 'string' && row.history_digest) {
    summary.historyDigest = row.history_digest;
  }
  if (compact && row.token_ledger_totals) summary.tokenLedgerTotals = parseJson(row.token_ledger_totals, undefined);
  if (compact && row.token_ledger_preview) summary.tokenLedgerPreview = parseJson(row.token_ledger_preview, undefined);
  return summary;
}

const COMPACT_CHAT_SUMMARY_COLUMNS = `
  c.id, c.name, c.sort_index, c.kind, c.expert_id, c.workspace_path, c.provider_id, c.model_id, c.mode_id,
  c.group_id, c.board_group_id, c.board_task_id, c.worktree_root, c.git_branch, c.updated_at, c.last_message_at,
  c.last_assistant_at, c.unread, c.turn_error, c.message_count, c.last_message_preview, c.history_digest,
  CASE WHEN json_valid(c.meta_json) THEN json_remove(c.meta_json, '$.tokenLedger') ELSE '{}' END AS meta_json,
  CASE WHEN json_valid(c.meta_json) THEN json_extract(c.meta_json, '$.tokenLedger.totals') END AS token_ledger_totals,
  CASE WHEN (CASE WHEN json_valid(c.meta_json) THEN json_type(c.meta_json, '$.tokenLedger.totals') END) = 'object' THEN json_object(
    'bySource', json_extract(c.meta_json, '$.tokenLedger.bySource'),
    'latest', json_extract(c.meta_json, '$.tokenLedger.entries[#-1]')
  ) END AS token_ledger_preview
`;

/** @param {{ payload_json: string }[]} rows */
function parsePayloadRows(rows) {
  return rows.map((r) => parseJson(r.payload_json, null)).filter((r) => r && typeof r === 'object');
}

/**
 * @param {{ workspace?: string, sinceRevision?: number, compact?: boolean }} [filter]
 *   `sinceRevision` limits the result to chats stamped after that session revision.
 * @returns {Record<string, unknown>[]}
 */
export function readChatSummaries(filter = {}) {
  const db = getSessionsDb();
  const stmts = getReadStmts(db);
  const workspaceRaw = typeof filter.workspace === 'string' ? filter.workspace : '';
  const workspace = normalizeWorkspacePath(workspaceRaw);
  const since = Number.isSafeInteger(filter.sinceRevision) ? filter.sinceRevision : null;
  const compact = filter.compact === true;
  if (since != null) {
    // A delta is a handful of chats: read only their children, never every chat's runs.
    const rows = compact ? db.prepare(
      `SELECT ${COMPACT_CHAT_SUMMARY_COLUMNS} FROM chats c JOIN chat_revisions r ON r.chat_id = c.id
        WHERE r.revision > ? ORDER BY c.sort_index ASC, c.id ASC`,
    ).all(since) : stmts.chatsSinceRevision.all(since);
    return rows
      .filter((row) => !workspace || row.workspace_path === workspace)
      .map((row) =>
        chatRowToSummary(row, {
          runs: parsePayloadRows(stmts.runStubsForChat.all(row.id)),
          activeLoops: parsePayloadRows(stmts.loopsForChat.all(row.id)),
        }, compact),
      );
  }
  const rows = compact
    ? db.prepare(
      `SELECT ${COMPACT_CHAT_SUMMARY_COLUMNS} FROM chats c ${workspace ? 'WHERE c.workspace_path = ?' : ''}
        ORDER BY c.sort_index ASC, c.id ASC`,
    ).all(...(workspace ? [workspace] : []))
    : workspace
    ? db
        .prepare(
          'SELECT * FROM chats WHERE workspace_path = ? ORDER BY sort_index ASC, id ASC',
        )
        .all(workspace)
    : stmts.chats.all();

  const runsByChat = bucketBy(stmts.runStubs.all(), (r) => r.chat_id);
  const loopsByChat = bucketBy(stmts.loops.all(), (r) => r.chat_id);

  return rows.map((row) =>
    chatRowToSummary(row, {
      runs: parsePayloadRows(runsByChat.get(row.id) ?? []),
      activeLoops: parsePayloadRows(loopsByChat.get(row.id) ?? []),
    }, compact),
  );
}

/** Read ledgers for Usage without assembling any chat or transcript projections. */
export function readSessionTokenLedgers(chatId) {
  const db = getSessionsDb();
  const rows = db.prepare(
    `SELECT id, json_extract(meta_json, '$.tokenLedger') AS ledger FROM chats
      WHERE (CASE WHEN json_valid(meta_json) THEN json_type(meta_json, '$.tokenLedger') END) = 'object'${chatId ? ' AND id = ?' : ''}`,
  ).all(...(chatId ? [chatId] : []));
  return Object.fromEntries(rows.map(({ id, ledger }) => [id, parseJson(ledger, null)]));
}

export function toSessionsFtsQuery(raw) {
  const terms = String(raw ?? '')
    .split(/\s+/)
    .map((term) => term.replace(/["*]/g, '').trim())
    .filter(Boolean);
  if (!terms.length) return '';
  return terms.map((term) => `"${term}"*`).join(' AND ');
}

/**
 * @param {{ q: string, workspace?: string, limit?: number }} opts
 * @returns {{ results: Array<Record<string, unknown>> }}
 */
export function searchSessionChats(opts) {
  const q = typeof opts?.q === 'string' ? opts.q.trim() : '';
  const limitRaw = typeof opts?.limit === 'number' ? opts.limit : 30;
  const limit = Math.min(100, Math.max(1, Math.floor(limitRaw) || 30));
  if (!q) return { results: [] };

  const db = getSessionsDb();
  const workspaceRaw = typeof opts?.workspace === 'string' ? opts.workspace : '';
  const workspace = normalizeWorkspacePath(workspaceRaw);
  const ftsQuery = toSessionsFtsQuery(q);
  const qLower = q.toLowerCase();
  const tokens = qLower.split(/\s+/).filter(Boolean);

  /** @type {Map<string, Record<string, unknown>>} */
  const byChatId = new Map();

  const titleRows = workspace
    ? db
        .prepare(
          `SELECT id, name, workspace_path, last_message_at, last_message_preview
           FROM chats WHERE workspace_path = ?`,
        )
        .all(workspace)
    : db
        .prepare(
          `SELECT id, name, workspace_path, last_message_at, last_message_preview
           FROM chats`,
        )
        .all();

  for (const row of opts?.match === 'message' ? [] : titleRows) {
    const name = typeof row.name === 'string' ? row.name : '';
    const lower = name.toLowerCase();
    if (!tokens.every((t) => lower.includes(t))) continue;
    const preview =
      typeof row.last_message_preview === 'string' ? row.last_message_preview : '';
    byChatId.set(row.id, {
      chatId: row.id,
      name,
      workspacePath: row.workspace_path ?? '',
      lastMessageAt: typeof row.last_message_at === 'number' ? row.last_message_at : 0,
      score: 280,
      matchedIn: 'title',
      snippet: preview.slice(0, 110),
    });
  }

  if (ftsQuery && opts?.match !== 'title') {
    const params = [ftsQuery];
    let workspaceClause = '';
    if (workspace) {
      workspaceClause = 'AND c.workspace_path = ?';
      params.push(workspace);
    }
    const msgRows = db
      .prepare(
        `SELECT f.chat_id AS chatId, f.seq AS messageIndex, f.role AS role, f.body AS body,
                c.name AS name, c.workspace_path AS workspacePath,
                c.last_message_at AS lastMessageAt,
                bm25(messages_fts) AS rank
         FROM messages_fts f
         JOIN chats c ON c.id = f.chat_id
         WHERE messages_fts MATCH ? ${workspaceClause}
         ORDER BY bm25(messages_fts) ASC, c.last_message_at DESC`,
      )
      .all(...params);

    for (const row of msgRows) {
      const chatId = row.chatId;
      const body = typeof row.body === 'string' ? row.body : '';
      const firstIdx = Math.max(
        0,
        ...tokens.map((t) => {
          const i = body.toLowerCase().indexOf(t);
          return i >= 0 ? i : 0;
        }),
      );
      const start = Math.max(0, firstIdx - 32);
      const snippet = `${start > 0 ? '…' : ''}${body
        .slice(start, start + 110)
        .replace(/\s+/g, ' ')
        .trim()}${start + 110 < body.length ? '…' : ''}`;
      const bm25 = typeof row.rank === 'number' ? row.rank : 0;
      const score = Math.max(1, 200 - bm25 * 10);
      const existing = byChatId.get(chatId);
      if (existing && existing.score >= score) continue;
      const role =
        row.role === 'user' || row.role === 'assistant' ? row.role : undefined;
      byChatId.set(chatId, {
        chatId,
        name: row.name ?? '',
        workspacePath: row.workspacePath ?? '',
        lastMessageAt: typeof row.lastMessageAt === 'number' ? row.lastMessageAt : 0,
        score,
        matchedIn: 'message',
        ...(Number.isSafeInteger(row.messageIndex) ? { messageIndex: row.messageIndex } : {}),
        role,
        snippet,
      });
    }
  }

  const results = [...byChatId.values()].sort((a, b) => {
    if (a.score !== b.score) return /** @type {number} */ (b.score) - /** @type {number} */ (a.score);
    return (
      (/** @type {number} */ (b.lastMessageAt) || 0) -
      (/** @type {number} */ (a.lastMessageAt) || 0)
    );
  });

  return { results: results.slice(0, limit) };
}

/**
 * @param {string} chatId
 * @param {{ offset?: number, limit?: number }} [opts]
 * @returns {Record<string, unknown>[]}
 */
export function readChatHistory(chatId, opts = {}) {
  const trimmed = typeof chatId === 'string' ? chatId.trim() : '';
  if (!trimmed) return [];

  const db = getSessionsDb();
  const offset =
    typeof opts.offset === 'number' && Number.isFinite(opts.offset) && opts.offset > 0
      ? Math.floor(opts.offset)
      : 0;
  const limit =
    typeof opts.limit === 'number' && Number.isFinite(opts.limit) && opts.limit > 0
      ? Math.floor(opts.limit)
      : null;

  let sql =
    'SELECT payload_json FROM messages WHERE chat_id = ? ORDER BY seq ASC';
  /** @type {unknown[]} */
  const params = [trimmed];
  if (limit != null) {
    sql += ' LIMIT ?';
    params.push(limit);
    if (offset > 0) {
      sql += ' OFFSET ?';
      params.push(offset);
    }
  } else if (offset > 0) {
    sql += ' LIMIT -1 OFFSET ?';
    params.push(offset);
  }

  const rows = db.prepare(sql).all(...params);
  return rows
    .map((row) => parseJson(row.payload_json, null))
    .filter((message) => message && typeof message === 'object');
}

/**
 * Everything summaries leave out of one chat; sent with its history.
 * @param {string} chatId
 * @returns {Record<string, unknown>}
 */
export function readChatDetail(chatId) {
  const id = typeof chatId === 'string' ? chatId.trim() : '';
  const db = getSessionsDb();
  const stmts = getReadStmts(db);
  const row = id ? db.prepare('SELECT meta_json,history_digest FROM chats WHERE id = ?').get(id) : null;
  /** @type {Record<string, unknown>} */
  const detail = {
    runs: id ? parsePayloadRows(stmts.runsForChat.all(id)) : [],
    subAgentRuns: id ? parsePayloadRows(stmts.subAgentRunsForChat.all(id)) : [],
    terminalHistory: id ? stmts.terminalForChat.all(id).map(terminalRowToRecord) : [],
  };
  const meta = parseJson(row?.meta_json, {});
  for (const key of CHAT_DETAIL_META_KEYS) {
    if (meta && meta[key] !== undefined) detail[key] = meta[key];
  }
  if (row) Object.assign(detail, readManagedHistoryVersion(db, id, row.history_digest));
  return detail;
}

function readManagedHistoryVersion(db, id, historyDigest) {
  const state = db.prepare("SELECT json_extract(meta_json,'$.historyRewrite.revision') AS revision FROM chat_conversation_state WHERE chat_id=?").get(id);
  return state ? { historyDigest, historyRewriteRevision: state.revision ?? 0 } : {};
}

/**
 * @param {{ workspace?: string, sinceRevision?: number, compact?: boolean }} [filter]
 */
export function readSessionSummariesState(filter = {}) {
  const db = getSessionsDb();
  const stmts = getReadStmts(db);
  const workspaceRaw = typeof filter.workspace === 'string' ? filter.workspace : '';
  const workspace = normalizeWorkspacePath(workspaceRaw);
  const since = Number.isSafeInteger(filter.sinceRevision) && filter.sinceRevision >= 0
    ? filter.sinceRevision
    : null;
  /*
   * Live sync polls this every few seconds, and a full answer carries every chat's
   * runs, ledgers and sub-agent records — ~100 MB on a long-lived home. A poller
   * names the revision it already holds and gets `unchanged`, or a `delta`: only
   * the chats stamped after it, plus the full id → revision map so it can still
   * see deletions.
   */
  if (since != null && readSessionRevision() === since) {
    return { revision: since, unchanged: true };
  }

  const groupRows = stmts.groups.all();
  const boardTaskRows = stmts.boardTasks.all();
  const boardLogRows = stmts.boardLog.all();
  const tasksByGroup = bucketBy(boardTaskRows, (r) => r.group_id);
  const logByGroup = bucketBy(boardLogRows, (r) => r.group_id);

  let groups = groupRows.map((row) => {
    const tasks = (tasksByGroup.get(row.id) ?? [])
      .map((t) => parseJson(t.payload_json, null))
      .filter((t) => t && typeof t === 'object');
    const log = (logByGroup.get(row.id) ?? []).map(boardLogRowToEvent);
    return stitchGroup(row, tasks, log);
  });
  if (workspace) {
    groups = groups.filter(
      (g) => normalizeWorkspacePath(String(g.workspacePath ?? '')) === workspace,
    );
  }

  const chats = readChatSummaries({ workspace: workspaceRaw, sinceRevision: since ?? undefined, compact: filter.compact });
  const listedIds = since == null
    ? chats.map((chat) => chat.id)
    : (workspace
        ? db.prepare('SELECT id FROM chats WHERE workspace_path = ?').all(workspace)
        : stmts.chatIds.all()
      ).map((row) => row.id);
  const chatPresentationRevisions = readChatPresentationRevisions(db, listedIds);

  /** @type {Record<string, unknown>} */
  const raw = {
    revision: readSessionRevision(),
    chatRevisions: readChatRevisions(db, listedIds),
    ...(Object.keys(chatPresentationRevisions).length ? { chatPresentationRevisions } : {}),
    version: readSessionMeta(db, 'schemaVersion') ?? SESSION_SCHEMA_VERSION,
    activeId: readSessionMeta(db, 'activeId') ?? '',
    sidebarCollapsed: !!readSessionMeta(db, 'sidebarCollapsed'),
    lastActiveChatIdByWorkspace: readSessionMeta(db, 'lastActiveChatIdByWorkspace') ?? {},
    lastActiveChatIdByApp: readSessionMeta(db, 'lastActiveChatIdByApp') ?? {},
    groups,
    chats,
  };
  if (since != null) raw.delta = true;

  const sidebarWidth = readSessionMeta(db, 'sidebarWidth');
  if (typeof sidebarWidth === 'number') raw.sidebarWidth = sidebarWidth;
  const activeBoardGroupId = readSessionMeta(db, 'activeBoardGroupId');
  if (typeof activeBoardGroupId === 'string' && activeBoardGroupId) {
    raw.activeBoardGroupId = activeBoardGroupId;
  }
  const lastBoardGroupId = readSessionMeta(db, 'lastBoardGroupId');
  if (typeof lastBoardGroupId === 'string' && lastBoardGroupId) {
    raw.lastBoardGroupId = lastBoardGroupId;
  }
  const codeChangeTotalsByWorkspace = readSessionMeta(db, 'codeChangeTotalsByWorkspace');
  if (codeChangeTotalsByWorkspace && typeof codeChangeTotalsByWorkspace === 'object') {
    raw.codeChangeTotalsByWorkspace = codeChangeTotalsByWorkspace;
  }

  return raw;
}

/** Keep the initial projection and JSON encoding off the host for large session catalogs. */
export async function serializeSessionSummaries(filter) {
  // An index-only probe keeps the common small-catalog and delta paths on their
  // existing fast connection without paying worker startup cost.
  if (filter.compact && filter.sinceRevision === undefined
    && getSessionsDb().prepare('SELECT 1 FROM chats LIMIT 1 OFFSET 255').get()) {
    return runSessionsMaintenance('read-summaries', { filter });
  }
  return JSON.stringify(readSessionSummariesState(filter));
}

export function exportSessionStateToJson() {
  const db = getSessionsDb();
  return { ...readWholeSessionState(), conversationArchive: exportChatArchive(db) };
}

/**
 * @param {unknown} delta
 * @returns {{ ok: true, applied: { chats: number, deletedChats: number, groups: number, deletedGroups: number, scalars: boolean } }}
 */
export function patchSessionState(delta, { db: suppliedDb, deferDeleteCleanup = false } = {}) {
  if (!delta || typeof delta !== 'object') {
    const err = new Error('Invalid session patch');
    /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
    throw err;
  }

  const body = /** @type {Record<string, unknown>} */ ({ ...delta });
  if (body.conversationArchive || body.kind === 'minnow.conversation-archive') throw new ChatContractError('invalid_request', 'Import a versioned conversation archive through /api/chats/archive/import');
  const baseVersion = body.baseVersion;
  if (
    baseVersion !== undefined &&
    baseVersion !== 1 &&
    baseVersion !== 2 &&
    baseVersion !== 3 &&
    baseVersion !== 4 &&
    baseVersion !== 5 &&
    baseVersion !== 6
  ) {
    const err = new Error('Invalid session baseVersion');
    /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
    throw err;
  }
  void SESSION_SCHEMA_VERSION;

  const applied = {
    chats: 0,
    deletedChats: 0,
    groups: 0,
    deletedGroups: 0,
    scalars: false,
  };

  const db = suppliedDb ?? getSessionsDb();
  let revision = 0;
  let chatPresentationRevisions = {};
  const tx = db.transaction(() => {
    // The outer revision still fences groups/scalars. A failed transaction rolls
    // recovery copies back too, so retries never leave duplicate archives.
    const recoveredChatIds = recoverSessionPatchConflicts(db, body);
    const changedIds = Array.isArray(body.chats) ? body.chats.map(chat => String(chat?.id ?? '')).filter(Boolean) : [];
    const deletedIds = Array.isArray(body.deleteChatIds) ? body.deleteChatIds.filter(id => typeof id === 'string') : [];
    const presentationIds = assertChatPresentationBases(db, changedIds, body.chatBasePresentationRevisions);
    const presentationOnly = changedIds.length > 0 && changedIds.every(id => presentationIds.has(id)) && !deletedIds.length &&
      !(Array.isArray(body.groups) && body.groups.length) && !(Array.isArray(body.deleteGroupIds) && body.deleteGroupIds.length) &&
      !(body.scalars && typeof body.scalars === 'object' && Object.keys(body.scalars).length);
    if (!presentationOnly) assertSessionRevision(body.baseRevision, db);
    const chatBases = body.chatBasePresentationRevisions === undefined ? body.chatBaseRevisions : body.chatBaseRevisions ?? {};
    assertChatRevisions(db, changedIds.filter(id => !presentationIds.has(id)), chatBases, { allowRequestChanges: true });
    assertChatRevisions(db, deletedIds, chatBases);

    const changedChatIds = [];

    if (Array.isArray(body.deleteChatIds)) {
      applied.deletedChats += deleteChatRows(db, body.deleteChatIds, { deferCleanup: deferDeleteCleanup });
      changedChatIds.push(...body.deleteChatIds.filter((id) => typeof id === 'string'));
    }

    if (Array.isArray(body.deleteGroupIds)) {
      const delGroup = db.prepare('DELETE FROM groups WHERE id = ?');
      for (const id of body.deleteGroupIds) {
        if (typeof id !== 'string' || !id.trim()) continue;
        const result = delGroup.run(id.trim());
        if (result.changes > 0) applied.deletedGroups += 1;
      }
    }

    if (Array.isArray(body.chats)) {
      for (const raw of body.chats) {
        if (!raw || typeof raw !== 'object') continue;
        const chat = normalizeChatRow(raw);
        migrateChatRowV5ToV6(chat);
        const chatId = String(chat.id);
        const existing = db
          .prepare('SELECT sort_index FROM chats WHERE id = ?')
          .get(chatId);
        let sortIndex;
        if (existing && typeof existing.sort_index === 'number') {
          sortIndex = existing.sort_index;
        } else {
          const maxRow = db
            .prepare('SELECT COALESCE(MAX(sort_index), -1) AS m FROM chats')
            .get();
          sortIndex = (maxRow?.m ?? -1) + 1;
        }

        const hasHistoryKey = wireChatIncludesHistory(raw);
        if (upsertChatWithOptionalHistory(db, chat, sortIndex, hasHistoryKey, { replacePresentation: presentationIds.has(chatId), rawChat: raw })) {
          applied.chats += 1;
          changedChatIds.push(chatId);
        }
      }
    }

    if (Array.isArray(body.groups)) {
      for (const raw of body.groups) {
        const group = normalizeGroupRow(raw);
        if (!group?.id) continue;
        upsertGroupRow(db, group);
        const board = group.orchestrateBoard;
        syncBoardTasks(db, group.id, Array.isArray(board?.tasks) ? board.tasks : []);
        syncBoardLog(db, group.id, Array.isArray(board?.log) ? board.log : []);
        applied.groups += 1;
      }
    }

    if (body.scalars && typeof body.scalars === 'object') {
      const scalars = normalizeSessionScalars(body.scalars, { mode: 'partial' });
      applyPartialScalars(db, scalars);
      applied.scalars = Object.keys(scalars).length > 0;
    }

    const countRow = db.prepare('SELECT COUNT(*) AS n FROM chats').get();
    if (!countRow?.n) {
      const err = new Error('Session must have at least one chat');
      /** @type {Error & { statusCode?: number }} */ (err).statusCode = 400;
      throw err;
    }

    const activeId = readSessionMeta(db, 'activeId');
    const activeOk =
      typeof activeId === 'string' &&
      activeId &&
      db.prepare('SELECT id FROM chats WHERE id = ?').get(activeId);
    if (!activeOk) {
      const first = db
        .prepare('SELECT id FROM chats ORDER BY sort_index ASC, id ASC')
        .get();
      if (first?.id) writeSessionMeta(db, 'activeId', first.id);
    }

    writeSessionMeta(db, 'schemaVersion', SESSION_SCHEMA_VERSION);
    revision = bumpSessionRevision(db);
    stampChatRevisions(db, [...changedChatIds, ...recoveredChatIds], revision);
    chatPresentationRevisions = readChatPresentationRevisions(db, changedChatIds);
  });
  tx();
  return { ok: true, applied, revision, ...(Object.keys(chatPresentationRevisions).length ? { chatPresentationRevisions } : {}) };
}

/**
 * Save settings on a chat the server engine has not adopted yet, without a
 * window. `reasoningEffort: null` returns to the model's own default.
 * Returns the changed fields in the shape a live chat frame carries, where null
 * clears a field, or null when the chat is gone.
 *
 * @param {string} chatId
 * @param {{ name?: string, pinned?: boolean, archived?: boolean, modeId?: string, cliFastMode?: boolean,
 *   selection?: { providerId?: string, modelId: string, reasoningEffort: string | null } }} patch
 * @returns {Record<string, unknown> | null}
 */
export function configureUnstartedChat(chatId, patch) {
  const db = getSessionsDb();
  return db.transaction(() => {
    const row = db.prepare('SELECT name,provider_id,model_id,mode_id,updated_at,meta_json FROM chats WHERE id = ?').get(chatId);
    if (!row) return null;
    if (isManagedConversation(db, chatId)) throw new ChatContractError('stale_revision', 'This chat has started. Reload Minnow before changing it.');
    const meta = parseJson(row.meta_json, {}) ?? {};
    const next = { name: row.name, providerId: row.provider_id, modelId: row.model_id, modeId: row.mode_id };
    /** @type {Record<string, unknown>} */
    const fields = {};
    const setMeta = (key, value) => {
      if (value === null) delete meta[key];
      else meta[key] = value;
      fields[key] = value;
    };
    if (patch.name?.trim()) fields.name = next.name = patch.name.trim();
    if (patch.modeId !== undefined) fields.modeId = next.modeId = patch.modeId;
    if (patch.pinned !== undefined) setMeta('pinnedAt', patch.pinned ? meta.pinnedAt || Date.now() : null);
    if (patch.archived !== undefined) setMeta('archivedAt', patch.archived ? meta.archivedAt || Date.now() : null);
    if (patch.selection) {
      const providerId = patch.selection.providerId ?? '';
      const { modelId, reasoningEffort } = patch.selection;
      if (providerId !== (next.providerId ?? '') || modelId !== next.modelId) setMeta('cliFastMode', null);
      Object.assign(next, { providerId, modelId });
      Object.assign(fields, { providerId: providerId || null, modelId });
      if (!meta.lead) setMeta('reasoningEffort', reasoningEffort);
    }
    if (patch.cliFastMode !== undefined) setMeta('cliFastMode', patch.cliFastMode);
    // Pin and archive are list placement, not activity: they keep the chat's slot.
    const edited = Object.keys(fields).some((key) => key !== 'pinnedAt' && key !== 'archivedAt');
    const updatedAt = edited ? Date.now() : row.updated_at;
    if (edited) fields.updatedAt = updatedAt;
    db.prepare('UPDATE chats SET name=?,provider_id=?,model_id=?,mode_id=?,updated_at=?,meta_json=? WHERE id=?')
      .run(next.name, next.providerId, next.modelId, next.modeId, updatedAt, JSON.stringify(meta), chatId);
    stampChatRevisions(db, [chatId], bumpSessionRevision(db));
    return fields;
  })();
}

/**
 * @param {import('better-sqlite3').Database} db
 * @param {Record<string, unknown>} scalars
 */
function applyPartialScalars(db, scalars) {
  if (Object.prototype.hasOwnProperty.call(scalars, 'version')) {
    writeSessionMeta(db, 'schemaVersion', scalars.version ?? SESSION_SCHEMA_VERSION);
  }
  if (Object.prototype.hasOwnProperty.call(scalars, 'activeId')) {
    writeSessionMeta(db, 'activeId', typeof scalars.activeId === 'string' ? scalars.activeId : '');
  }
  if (Object.prototype.hasOwnProperty.call(scalars, 'sidebarCollapsed')) {
    writeSessionMeta(db, 'sidebarCollapsed', !!scalars.sidebarCollapsed);
  }
  if (Object.prototype.hasOwnProperty.call(scalars, 'sidebarWidth')) {
    writeSessionMeta(
      db,
      'sidebarWidth',
      typeof scalars.sidebarWidth === 'number' ? scalars.sidebarWidth : null,
    );
  }
  if (Object.prototype.hasOwnProperty.call(scalars, 'activeBoardGroupId')) {
    writeSessionMeta(
      db,
      'activeBoardGroupId',
      typeof scalars.activeBoardGroupId === 'string' ? scalars.activeBoardGroupId : null,
    );
  }
  if (Object.prototype.hasOwnProperty.call(scalars, 'lastBoardGroupId')) {
    writeSessionMeta(
      db,
      'lastBoardGroupId',
      typeof scalars.lastBoardGroupId === 'string' ? scalars.lastBoardGroupId : null,
    );
  }
  if (Object.prototype.hasOwnProperty.call(scalars, 'lastActiveChatIdByWorkspace')) {
    writeSessionMeta(
      db,
      'lastActiveChatIdByWorkspace',
      scalars.lastActiveChatIdByWorkspace ?? {},
    );
  }
  if (Object.prototype.hasOwnProperty.call(scalars, 'lastActiveChatIdByApp')) {
    writeSessionMeta(db, 'lastActiveChatIdByApp', scalars.lastActiveChatIdByApp ?? {});
  }
  if (Object.prototype.hasOwnProperty.call(scalars, 'codeChangeTotalsByWorkspace')) {
    writeSessionMeta(
      db,
      'codeChangeTotalsByWorkspace',
      scalars.codeChangeTotalsByWorkspace ?? null,
    );
  }
}


