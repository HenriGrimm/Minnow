/**
 * SQLite DDL for ~/.minnow/sessions/sessions.db (Phase A.1).
 * PRAGMA user_version starts at 1; additive columns use ensureColumn and never bump it.
 * messages_fts is created up front so FTS never forces a user_version move.
 *
 * Meta helpers live here (not sessions-db.js) so sessions-import.js can stamp flags
 * without a circular import through getSessionsDb → importJsonSessionsIfNeeded.
 */

import { initChatConversationSchema } from '../chats/schema.js';

/** SQLite table-layout version (distinct from SESSION_SCHEMA_VERSION wire shape = 6). */
export const SESSIONS_DB_SCHEMA_VERSION = 1;

function parseJson(raw, fallback) {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

/** Read a session_meta value as JSON. */
export function readSessionMeta(db, key, fallback = null) {
  const row = db.prepare('SELECT value FROM session_meta WHERE key = ?').get(key);
  return row ? parseJson(row.value, fallback) : fallback;
}

/** Write a session_meta value as JSON (null/undefined deletes the key). */
export function writeSessionMeta(db, key, value) {
  if (value === undefined || value === null) {
    db.prepare('DELETE FROM session_meta WHERE key = ?').run(key);
    return;
  }
  db.prepare(
    `INSERT INTO session_meta (key, value) VALUES (?, ?)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
  ).run(key, JSON.stringify(value));
}

/** Board log ring-buffer cap (keep in sync with BOARD_LOG_MAX in client/server validators). */
export const BOARD_LOG_MAX = 100;

/**
 * Add a column to an existing table if it is missing.
 * Kept separate from user_version so additive product changes never trigger rebuilds.
 *
 * @param {import('better-sqlite3').Database} database
 * @param {string} table
 * @param {string} column
 * @param {string} ddl  Column type + constraints, e.g. "TEXT NOT NULL DEFAULT ''"
 */
export function ensureColumn(database, table, column, ddl) {
  const columns = database.prepare(`PRAGMA table_info(${table})`).all();
  if (columns.some((row) => row.name === column)) {
    return false;
  }
  database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  return true;
}

/** Create the standalone FTS5 mirror (not content=) for message body search. */
function createMessagesFtsTable(database) {
  database.exec(`
    CREATE VIRTUAL TABLE messages_fts USING fts5(
      chat_id UNINDEXED,
      seq UNINDEXED,
      role UNINDEXED,
      body,
      tokenize='porter unicode61'
    );
  `);
}

/**
 * Additive columns never bump user_version or rebuild the session store.
 * @param {import('better-sqlite3').Database} database
 */
function migrateAddedColumns(database) {
  database.transaction(() => {
    if (ensureColumn(database, 'chat_revisions', 'write_revision', 'INTEGER NOT NULL DEFAULT 0')) {
      database.exec('UPDATE chat_revisions SET write_revision = revision');
    }
  })();
}

/** Retire inferred work from the old controller before startup recovery pumps queued sends. */
function retireManagedFactoryRuns(db) {
  if (readSessionMeta(db, 'managedFactoryRetired')) return;
  db.transaction(() => {
    const commands = db.prepare(`
      UPDATE chat_commands SET state='cancelled', held=0, revision=revision+1, updated_at=?,
        error_json=NULL, result_json='{"disposition":"factory_retired"}'
      WHERE state IN ('accepted','queued','waiting_for_host') AND (
        json_extract(payload_json,'$.provenance.source')='factory' OR command_id IN
        (SELECT json_extract(meta_json,'$.factoryRun.id') FROM chat_conversation_state))
      RETURNING chat_id`).all(Date.now());
    const goals = db.prepare(`
      UPDATE chats SET meta_json=json_remove(meta_json,'$.activeGoal')
      WHERE json_extract(meta_json,'$.activeGoal.factoryRunId') IS NOT NULL OR
        json_extract(meta_json,'$.activeGoal.skillId')='factory'
      RETURNING id`).all();
    db.exec("UPDATE chat_conversation_state SET meta_json=json_remove(meta_json,'$.factoryRun') WHERE json_type(meta_json,'$.factoryRun') IS NOT NULL");
    const ids = new Set([...commands.map(row => row.chat_id), ...goals.map(row => row.id)]);
    if (ids.size) {
      const revision = readSessionMeta(db, 'revision', 0) + 1;
      writeSessionMeta(db, 'revision', revision);
      const stamp = db.prepare('INSERT OR REPLACE INTO chat_revisions (chat_id, revision, write_revision) VALUES (?, ?, ?)');
      for (const id of ids) stamp.run(id, revision, revision);
    }
    writeSessionMeta(db, 'managedFactoryRetired', true);
  })();
}

/** Older delegated chats stored the spawning checkout as their window's workspace. */
function repairDelegatedChatWorkspaces(db) {
  db.transaction(() => {
    const repaired = db.prepare(`
      UPDATE chats AS child
      SET workspace_path = parent.workspace_path,
          worktree_root = COALESCE(NULLIF(child.worktree_root, ''), child.workspace_path)
      FROM chat_relations AS relation JOIN chats AS parent ON parent.id = relation.parent_chat_id
      WHERE child.id = relation.chat_id AND json_extract(relation.payload_json, '$.origin') = 'delegated'
        AND parent.workspace_path != '' AND child.workspace_path != ''
        AND child.workspace_path != parent.workspace_path
      RETURNING id
    `).all();
    if (!repaired.length) return;
    const revision = readSessionMeta(db, 'revision', 0) + 1;
    writeSessionMeta(db, 'revision', revision);
    const stamp = db.prepare('INSERT OR REPLACE INTO chat_revisions (chat_id, revision, write_revision) VALUES (?, ?, ?)');
    for (const { id } of repaired) stamp.run(id, revision, revision);
  })();
}

/**
 * Initialize tables + indices on a fresh or existing connection.
 * Create FTS5 up front so user_version never moves solely for search.
 * @param {import('better-sqlite3').Database} database
 */
export function initSessionsSchema(database) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS session_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL DEFAULT ''
    );

    -- Kept after deletion so a stale viewer cannot recreate or overwrite a chat.
    CREATE TABLE IF NOT EXISTS chat_revisions (
      chat_id TEXT PRIMARY KEY,
      revision INTEGER NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS chats (
      id TEXT PRIMARY KEY,
      sort_index INTEGER NOT NULL DEFAULT 0,
      name TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT '',
      app_scope TEXT NOT NULL DEFAULT '',
      expert_id TEXT NOT NULL DEFAULT '',
      workspace_path TEXT NOT NULL DEFAULT '',
      provider_id TEXT NOT NULL DEFAULT '',
      model_id TEXT NOT NULL DEFAULT '',
      mode_id TEXT NOT NULL DEFAULT '',
      group_id TEXT NOT NULL DEFAULT '',
      board_group_id TEXT NOT NULL DEFAULT '',
      board_task_id TEXT NOT NULL DEFAULT '',
      worktree_root TEXT NOT NULL DEFAULT '',
      git_branch TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL DEFAULT 0,
      last_message_at INTEGER NOT NULL DEFAULT 0,
      last_assistant_at INTEGER NOT NULL DEFAULT 0,
      unread INTEGER NOT NULL DEFAULT 0,
      turn_error INTEGER NOT NULL DEFAULT 0,
      message_count INTEGER NOT NULL DEFAULT 0,
      last_message_preview TEXT NOT NULL DEFAULT '',
      history_digest TEXT NOT NULL DEFAULT '',
      meta_json TEXT NOT NULL DEFAULT '{}'
    );

    CREATE TABLE IF NOT EXISTS pending_browser_guides (
      id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      payload TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_pending_browser_guides_chat ON pending_browser_guides(chat_id, created_at);

    CREATE TABLE IF NOT EXISTS messages (
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      payload_json TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT '',
      tool_call_id TEXT NOT NULL DEFAULT '',
      has_tool_calls INTEGER NOT NULL DEFAULT 0,
      has_attachments INTEGER NOT NULL DEFAULT 0,
      hidden INTEGER NOT NULL DEFAULT 0,
      text_len INTEGER NOT NULL DEFAULT 0,
      row_hash TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (chat_id, seq)
    );

    CREATE TABLE IF NOT EXISTS chat_terminal_history (
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      id TEXT NOT NULL DEFAULT '',
      command TEXT NOT NULL DEFAULT '',
      cwd TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'agent',
      tool_call_id TEXT NOT NULL DEFAULT '',
      started_at INTEGER NOT NULL DEFAULT 0,
      finished_at INTEGER NOT NULL DEFAULT 0,
      exit_code INTEGER,
      timed_out INTEGER NOT NULL DEFAULT 0,
      log_path TEXT NOT NULL DEFAULT '',
      PRIMARY KEY (chat_id, seq)
    );

    CREATE TABLE IF NOT EXISTS chat_runs (
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      run_id TEXT NOT NULL,
      branch_id TEXT NOT NULL DEFAULT '',
      fork_history_index INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT '',
      payload_json TEXT NOT NULL DEFAULT '{}',
      PRIMARY KEY (chat_id, run_id)
    );

    CREATE TABLE IF NOT EXISTS chat_sub_agent_runs (
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      run_id TEXT NOT NULL,
      payload_json TEXT NOT NULL DEFAULT '{}',
      PRIMARY KEY (chat_id, run_id)
    );

    CREATE TABLE IF NOT EXISTS chat_loops (
      chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      loop_id INTEGER NOT NULL,
      due_at INTEGER NOT NULL DEFAULT 0,
      paused INTEGER NOT NULL DEFAULT 0,
      payload_json TEXT NOT NULL DEFAULT '{}',
      PRIMARY KEY (chat_id, loop_id)
    );

    CREATE TABLE IF NOT EXISTS groups (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT '',
      workspace_path TEXT NOT NULL DEFAULT '',
      collapsed INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL DEFAULT 0,
      orchestrate_plan_path TEXT NOT NULL DEFAULT '',
      view_mode TEXT NOT NULL DEFAULT '',
      planner_chat_id TEXT NOT NULL DEFAULT '',
      board_state_json TEXT NOT NULL DEFAULT '{}',
      payload_json TEXT NOT NULL DEFAULT '{}'
    );

    CREATE TABLE IF NOT EXISTS board_tasks (
      group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
      task_id TEXT NOT NULL,
      worktree_path TEXT NOT NULL DEFAULT '',
      dev_port INTEGER NOT NULL DEFAULT 0,
      api_port INTEGER NOT NULL DEFAULT 0,
      chat_id TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT '',
      payload_json TEXT NOT NULL DEFAULT '{}',
      PRIMARY KEY (group_id, task_id)
    );

    CREATE TABLE IF NOT EXISTS board_log (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
      event_id TEXT NOT NULL DEFAULT '',
      ts INTEGER NOT NULL DEFAULT 0,
      type TEXT NOT NULL DEFAULT '',
      level TEXT NOT NULL DEFAULT 'info',
      task_id TEXT NOT NULL DEFAULT '',
      message TEXT NOT NULL DEFAULT '',
      detail_json TEXT NOT NULL DEFAULT '{}'
    );

    CREATE INDEX IF NOT EXISTS idx_chats_last_message_at
      ON chats(last_message_at DESC);
    CREATE INDEX IF NOT EXISTS idx_chats_workspace_last_message
      ON chats(workspace_path, last_message_at DESC);
    CREATE INDEX IF NOT EXISTS idx_chats_sort_index
      ON chats(sort_index);
    CREATE INDEX IF NOT EXISTS idx_chats_group_id
      ON chats(group_id) WHERE group_id != '';
    CREATE INDEX IF NOT EXISTS idx_chats_board_task_id
      ON chats(board_task_id) WHERE board_task_id != '';
    CREATE INDEX IF NOT EXISTS idx_messages_chat_seq
      ON messages(chat_id, seq);
    CREATE INDEX IF NOT EXISTS idx_board_tasks_worktree
      ON board_tasks(worktree_path);
    CREATE INDEX IF NOT EXISTS idx_board_tasks_chat_id
      ON board_tasks(chat_id) WHERE chat_id != '';
    CREATE INDEX IF NOT EXISTS idx_board_log_group_seq
      ON board_log(group_id, seq DESC);
    CREATE INDEX IF NOT EXISTS idx_chat_loops_due
      ON chat_loops(due_at) WHERE paused = 0;
  `);

  const ftsExists = database
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='messages_fts'")
    .get();
  if (!ftsExists) {
    createMessagesFtsTable(database);
  }

  migrateAddedColumns(database);
  initChatConversationSchema(database);
  repairDelegatedChatWorkspaces(database);
  retireManagedFactoryRuns(database);

  const version = database.pragma('user_version', { simple: true });
  if (version < SESSIONS_DB_SCHEMA_VERSION) {
    database.pragma(`user_version = ${SESSIONS_DB_SCHEMA_VERSION}`);
  }
}
