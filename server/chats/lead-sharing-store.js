/**
 * What a project Lead shared between computers needs to remember. Five tables:
 *   lead_shares    a connected computer the person lets the Lead work on (both sides keep one)
 *   lead_mains     project repository → the one main Lead, and the computer it is on
 *   lead_follows   a chat here that a Lead on another computer started
 *   lead_remotes   a chat on another computer that the Lead here follows
 *   lead_outbox    messages for another computer, kept until it says they arrived
 */
const parse = value => { try { return JSON.parse(value) ?? {}; } catch { return {}; } };

export function initLeadSharingSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS lead_shares (
      computer_id TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 0,
      revision INTEGER NOT NULL DEFAULT 0,
      told_revision INTEGER NOT NULL DEFAULT 0,
      state_json TEXT NOT NULL DEFAULT '{}'
    );
    CREATE TABLE IF NOT EXISTS lead_mains (
      project_key TEXT PRIMARY KEY,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS lead_follows (
      target_chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
      project_key TEXT NOT NULL,
      project_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_lead_follows_project ON lead_follows(project_key);
    CREATE TABLE IF NOT EXISTS lead_remotes (
      chat_id TEXT PRIMARY KEY,
      computer_id TEXT NOT NULL,
      project_key TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      last_event_key TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_lead_remotes_project ON lead_remotes(project_key);
    CREATE TABLE IF NOT EXISTS lead_outbox (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      computer_id TEXT NOT NULL,
      body_json TEXT NOT NULL,
      expires_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_lead_outbox_computer ON lead_outbox(computer_id, seq);
  `);
}

/** The Lead a chat here works for when that Lead is on another computer. */
export function readLeadElsewhere(db, chatId) {
  const row = db.prepare('SELECT m.payload_json FROM lead_follows f JOIN lead_mains m USING(project_key) WHERE f.target_chat_id=?').get(chatId);
  const main = row && parse(row.payload_json);
  if (!main?.chatId) return null;
  const share = db.prepare('SELECT name FROM lead_shares WHERE computer_id=?').get(main.computerId);
  return { computerId: main.computerId, name: share?.name || main.computerName, chatId: main.chatId };
}

export function createLeadSharingStore(db, { now = Date.now } = {}) {
  const share = row => row && { computerId: row.computer_id, name: row.name, on: row.enabled === 1, revision: row.revision, toldRevision: row.told_revision, state: parse(row.state_json) };
  const follow = row => row && { targetChatId: row.target_chat_id, projectKey: row.project_key, projectId: row.project_id, ...parse(row.payload_json), createdAt: row.created_at };
  const remote = row => row && { chatId: row.chat_id, computerId: row.computer_id, projectKey: row.project_key, ...parse(row.payload_json),
    lastEventKey: row.last_event_key, createdAt: row.created_at };
  return {
    getShare: id => share(db.prepare('SELECT * FROM lead_shares WHERE computer_id=?').get(id)) ?? null,
    listShares: () => db.prepare('SELECT * FROM lead_shares ORDER BY computer_id').all().map(share),
    putShare({ computerId, name = '', on, revision, toldRevision = 0, state = {} }) {
      db.prepare(`INSERT INTO lead_shares VALUES (?,?,?,?,?,?) ON CONFLICT(computer_id) DO UPDATE SET
        name=excluded.name,enabled=excluded.enabled,revision=excluded.revision,told_revision=excluded.told_revision,state_json=excluded.state_json`)
        .run(computerId, name, on ? 1 : 0, revision, toldRevision, JSON.stringify(state));
    },
    removeShare: id => { db.prepare('DELETE FROM lead_shares WHERE computer_id=?').run(id); },

    getMain(key) {
      const row = db.prepare('SELECT payload_json FROM lead_mains WHERE project_key=?').get(key);
      return row ? parse(row.payload_json) : null;
    },
    listMains: () => db.prepare('SELECT * FROM lead_mains ORDER BY project_key').all().map(row => ({ projectKey: row.project_key, ...parse(row.payload_json) })),
    putMain(key, main) {
      const { projectKey: _key, ...payload } = main;
      db.prepare('INSERT INTO lead_mains VALUES (?,?) ON CONFLICT(project_key) DO UPDATE SET payload_json=excluded.payload_json').run(key, JSON.stringify(payload));
    },
    removeMain: key => { db.prepare('DELETE FROM lead_mains WHERE project_key=?').run(key); },

    getFollow: id => follow(db.prepare('SELECT * FROM lead_follows WHERE target_chat_id=?').get(id)) ?? null,
    listFollows: key => db.prepare('SELECT * FROM lead_follows WHERE project_key=? ORDER BY created_at,target_chat_id').all(key).map(follow),
    putFollow({ targetChatId, projectKey, projectId, ...payload }) {
      db.prepare(`INSERT INTO lead_follows VALUES (?,?,?,?,?) ON CONFLICT(target_chat_id) DO UPDATE SET project_key=excluded.project_key,
        project_id=excluded.project_id,payload_json=excluded.payload_json`).run(targetChatId, projectKey, projectId, JSON.stringify(payload), now());
    },
    removeFollow: id => { db.prepare('DELETE FROM lead_follows WHERE target_chat_id=?').run(id); },

    getRemote: id => remote(db.prepare('SELECT * FROM lead_remotes WHERE chat_id=?').get(id)) ?? null,
    listRemotes: key => db.prepare('SELECT * FROM lead_remotes WHERE project_key=? ORDER BY created_at,chat_id').all(key).map(remote),
    listRemotesOn: id => db.prepare('SELECT * FROM lead_remotes WHERE computer_id=? ORDER BY created_at,chat_id').all(id).map(remote),
    putRemote({ chatId, computerId, projectKey, lastEventKey: _key, createdAt: _at, ...payload }) {
      db.prepare(`INSERT INTO lead_remotes(chat_id,computer_id,project_key,payload_json,created_at) VALUES (?,?,?,?,?) ON CONFLICT(chat_id) DO UPDATE SET
        computer_id=excluded.computer_id,project_key=excluded.project_key,payload_json=excluded.payload_json`)
        .run(chatId, computerId, projectKey, JSON.stringify(payload), now());
    },
    noteRemoteEvent: (id, key) => { db.prepare('UPDATE lead_remotes SET last_event_key=? WHERE chat_id=?').run(key, id); },
    removeRemote: id => { db.prepare('DELETE FROM lead_remotes WHERE chat_id=?').run(id); },
    removeRemotes: key => { db.prepare('DELETE FROM lead_remotes WHERE project_key=?').run(key); },

    push(computerId, body, { expiresAt = null } = {}) {
      return Number(db.prepare('INSERT INTO lead_outbox(computer_id,body_json,expires_at) VALUES (?,?,?)').run(computerId, JSON.stringify(body), expiresAt).lastInsertRowid);
    },
    outbox(computerId, limit = 32) {
      db.prepare('DELETE FROM lead_outbox WHERE expires_at<=?').run(now());
      return db.prepare('SELECT seq,body_json FROM lead_outbox WHERE computer_id=? ORDER BY seq LIMIT ?').all(computerId, limit)
        .map(row => ({ seq: row.seq, body: parse(row.body_json) }));
    },
    acknowledge: (computerId, seq) => { db.prepare('DELETE FROM lead_outbox WHERE computer_id=? AND seq<=?').run(computerId, seq); },
    clearOutbox: computerId => { db.prepare('DELETE FROM lead_outbox WHERE computer_id=?').run(computerId); },
  };
}
