/** Lead tables inside sessions.db; no runtime/store imports (see lead.js). */
import { initLeadSharingSchema, readLeadElsewhere } from './lead-sharing-store.js';

export function initChatLeadSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS chat_leads (
      project_id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL UNIQUE REFERENCES chats(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS chat_lead_limits (
      project_id TEXT PRIMARY KEY,
      max_working INTEGER NOT NULL CHECK(max_working BETWEEN 1 AND 32)
    );
    CREATE TABLE IF NOT EXISTS chat_watches (
      target_chat_id TEXT PRIMARY KEY REFERENCES chats(id) ON DELETE CASCADE,
      lead_chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      project_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'active',
      last_event_key TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_chat_watches_lead ON chat_watches(lead_chat_id, state);
    CREATE TABLE IF NOT EXISTS chat_lead_events (
      event_id TEXT PRIMARY KEY,
      lead_chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
      target_chat_id TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending',
      command_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_chat_lead_events_pending ON chat_lead_events(lead_chat_id, state, created_at);
  `);
  initLeadSharingSchema(db);
}

/** Read-only projection for chat summaries: never trust a client-saved claim. */
export function readChatLeadProjection(db, chatId) {
  const lead = db.prepare('SELECT project_id FROM chat_leads WHERE chat_id=?').get(chatId);
  const watch = db.prepare("SELECT lead_chat_id FROM chat_watches WHERE target_chat_id=? AND state='active'").get(chatId);
  const elsewhere = readLeadElsewhere(db, chatId);
  return {
    ...(elsewhere ? { leadElsewhere: elsewhere } : {}),
    ...(lead ? { lead: { version: 1, projectId: lead.project_id } } : {}),
    ...(watch ? { startedByLead: watch.lead_chat_id } : {}),
  };
}

/** Whether another chat was this one's Lead before the role moved, so its assignments still count. */
export function wasLedBy(db, chatId, leadChatId) {
  return Boolean(db.prepare(`SELECT 1 FROM chat_watches WHERE target_chat_id=? AND state='active' AND EXISTS (
    SELECT 1 FROM json_each(payload_json,'$.formerLeads') WHERE value=?)`).get(chatId, leadChatId));
}
