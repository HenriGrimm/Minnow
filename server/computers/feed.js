/**
 * What this computer tells the computers connected to it: its recent chats
 * across every project, and the projects a new chat could start in. Read
 * straight from storage, so it works with no window open.
 */

import crypto from 'node:crypto';
import { getSessionsDb } from '../config/sessions-db.js';
import { isGraphiteSideChat } from '../../src/lib/graphite-side-chat.mjs';
import { getWorkspaceName } from '../workspace/folders.js';
import { buildRecentWorkspaceList } from '../workspace/root.js';
import { readRepoRemote } from '../workspace/repos.js';
import { getConnectTargets } from '../remote/ingress-manager.js';
import { describeThisComputer } from './identity.js';

const CHAT_LIMIT = 100;
const CHECK_MS = 1_000;
const PROJECTS_TTL_MS = 10_000;
export const MAX_WAIT_MS = 25_000;

/**
 * @typedef {'running' | 'needs_you' | 'failed' | 'finished' | 'idle'} ComputerChatStatus
 * @typedef {{ id: string, title: string, workspacePath: string, project: string, status: ComputerChatStatus, at: number }} ComputerChat
 * @typedef {{ path: string, name: string, remote: string }} ComputerProject
 */

/** The same repository cloned over SSH, HTTPS or with a trailing `.git` compares equal. */
export function repositoryKey(remote) {
  if (!remote?.hostname || !remote.slug) return '';
  return `${remote.hostname}/${remote.slug}`.toLowerCase();
}

function statusOf(row) {
  if (row.requests > 0) return 'needs_you';
  if (['queued', 'running', 'stopping'].includes(row.execution)) return 'running';
  if (row.turn_error || row.execution === 'recovery_required') return 'failed';
  return row.unread ? 'finished' : 'idle';
}

/** @returns {ComputerChat[]} */
export function readRecentChats(db = getSessionsDb()) {
  const rows = db.prepare(`
    SELECT c.id, c.name, c.workspace_path, c.unread, c.turn_error,
      MAX(c.last_message_at, CASE WHEN c.last_message_at > 0 THEN 0 ELSE c.updated_at END) AS at,
      json_extract(c.meta_json, '$.background') AS background,
      json_extract(c.meta_json, '$.backgroundKey') AS background_key,
      (SELECT COUNT(*) FROM chat_requests r WHERE r.chat_id = c.id AND r.state = 'pending') AS requests,
      (SELECT e.status FROM chat_executions e WHERE e.chat_id = c.id ORDER BY e.rowid DESC LIMIT 1) AS execution
    FROM chats c
    WHERE c.message_count > 0 AND c.workspace_path != '' AND c.board_task_id = ''
      AND json_extract(c.meta_json, '$.archivedAt') IS NULL
      AND json_extract(c.meta_json, '$.automation') IS NULL
      AND json_extract(c.meta_json, '$.agentConversation') IS NULL
      AND NOT EXISTS (SELECT 1 FROM chat_conversation_state s WHERE s.chat_id = c.id AND json_extract(s.meta_json, '$.movedTo') IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM chat_relations parent WHERE parent.chat_id = c.id AND parent.parent_chat_id IS NOT NULL)
    ORDER BY at DESC, c.id LIMIT ?`).all(CHAT_LIMIT * 2);
  return rows
    .filter(row => !isGraphiteSideChat({ background: Boolean(row.background), backgroundKey: row.background_key ?? undefined }))
    .slice(0, CHAT_LIMIT)
    .map(row => ({
      id: row.id, title: row.name.trim() || 'New chat', workspacePath: row.workspace_path,
      project: getWorkspaceName(row.workspace_path), status: statusOf(row), at: row.at,
    }));
}

let projects = { at: 0, rows: /** @type {ComputerProject[]} */ ([]) };

/** Projects opened on this computer, with the repository each one is a clone of. */
export async function readProjects({ fresh = false } = {}) {
  if (!fresh && Date.now() - projects.at < PROJECTS_TTL_MS) return projects.rows;
  const rows = (await buildRecentWorkspaceList()).filter(row => row.exists);
  projects = { at: Date.now(), rows: await Promise.all(rows.map(async row => ({
    path: row.path, name: getWorkspaceName(row.path), remote: repositoryKey(await readRepoRemote(row.path).catch(() => null)),
  }))) };
  return projects.rows;
}

/** @type {{ version: string, body: object } | null} */
let snapshot = null;
let reading = null;
let readAt = 0;

async function readFeed() {
  if (snapshot && Date.now() - readAt < CHECK_MS / 2) return snapshot;
  reading ??= (async () => {
    const body = { computer: describeThisComputer(), chats: readRecentChats(), projects: await readProjects(),
      // Lets a connected computer learn a new address while it can still reach this one at the old.
      addresses: getConnectTargets().map(target => target.url) };
    snapshot = { version: crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex').slice(0, 24), body };
    readAt = Date.now();
    return snapshot;
  })().finally(() => { reading = null; });
  return reading;
}

/** Resolves as soon as the feed differs from `since`, or with the same version after `waitMs`. */
export async function waitForFeed({ since = '', waitMs = 0, signal } = {}) {
  const until = Date.now() + Math.min(Math.max(0, waitMs), MAX_WAIT_MS);
  for (;;) {
    const current = await readFeed();
    if (current.version !== since || Date.now() >= until || signal?.aborted) return { version: current.version, ...current.body };
    await new Promise(resolve => {
      const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(undefined); };
      const timer = setTimeout(done, CHECK_MS);
      signal?.addEventListener('abort', done, { once: true });
    });
  }
}

export function resetFeedForTests() {
  snapshot = null; readAt = 0; projects = { at: 0, rows: [] };
}
