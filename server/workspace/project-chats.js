/** Saved chats and chat groups of a workspace, and how they follow it to another path. */

import fs from 'node:fs';
import path from 'node:path';
import { checkoutKey, identity } from '../chats/checkout-identity.js';
import { createChatRepository } from '../chats/repository.js';
import { readSessionMeta, writeSessionMeta } from '../config/sessions-schema.js';
import { normalizeWorkspacePath } from '../config/validators.js';

/** Rows whose workspace path `matches`. */
export function readWorkspaceChats(db, matches) {
  const belongs = row => path.isAbsolute(row.workspace_path) && matches(row.workspace_path);
  return {
    chats: db.prepare(`SELECT c.id,c.workspace_path,c.worktree_root,c.board_group_id,
      c.meta_json,s.project_id,s.meta_json AS managed_meta
      FROM chats c LEFT JOIN chat_conversation_state s ON s.chat_id=c.id WHERE c.workspace_path!=''`).all().filter(belongs),
    groups: db.prepare("SELECT id,workspace_path,orchestrate_plan_path,view_mode FROM groups WHERE workspace_path!=''").all().filter(belongs),
  };
}

/** Opening a folder leaves an empty chat behind. It holds nothing that could be mixed up. */
export function keepsNothing(db, row) {
  const meta = JSON.parse(row.meta_json || '{}');
  return !row.worktree_root && !row.board_group_id && !meta.composerDraft?.trim() && !db.prepare(`SELECT 1 WHERE
    EXISTS (SELECT 1 FROM messages WHERE chat_id=@id) OR EXISTS (SELECT 1 FROM chat_executions WHERE chat_id=@id) OR
    EXISTS (SELECT 1 FROM chat_commands WHERE chat_id=@id)`).get({ id: row.id });
}

/** True while a chat runs, waits for an answer, or has work that starts by itself. */
export function chatBusy(db) {
  const busy = db.prepare(`SELECT 1 WHERE
    EXISTS (SELECT 1 FROM chat_executions WHERE chat_id=@id AND status NOT IN ('completed','failed','stopped','cancelled')) OR
    EXISTS (SELECT 1 FROM chat_commands WHERE chat_id=@id AND state IN ('accepted','queued','running','waiting_for_host')) OR
    EXISTS (SELECT 1 FROM chat_requests WHERE chat_id=@id AND state='pending') OR
    EXISTS (SELECT 1 FROM chat_workspace_checkpoints WHERE chat_id=@id AND state IN ('executing','uncertain')) OR
    EXISTS (SELECT 1 FROM chat_loops WHERE chat_id=@id AND paused=0) OR
    EXISTS (SELECT 1 FROM chat_outbox WHERE chat_id=@id AND state IN ('pending','claimed')) OR
    EXISTS (SELECT 1 FROM chat_task_subscriptions WHERE recipient_chat_id=@id AND state IN ('active','inline_hold','inline_returned'))`);
  return row => Boolean(busy.get({ id: row.id }));
}

export const isBoardRow = row => Boolean(row.board_group_id || row.orchestrate_plan_path || row.view_mode === 'orchestrate');

const ownCopy = row => row.worktree_root && checkoutKey(row.worktree_root) !== checkoutKey(row.workspace_path);
const preparationOf = row => JSON.parse(row.managed_meta || row.meta_json || '{}').workspacePreparation;

/** True when the chat works, or was set up to work, in its own copy of the project. */
export const hasOwnCopy = row => Boolean(ownCopy(row) || preparationOf(row));

/** The same, but only while a copy is still on disk: one that is gone can't be lost. */
export function hasLiveCopy(row) {
  const preparation = preparationOf(row);
  const states = [preparation, preparation?.retained].filter(Boolean);
  const copies = [ownCopy(row) && row.worktree_root, ...states.flatMap(state => [state.binding?.path, state.intent?.slotPath])];
  return copies.some(copy => {
    if (typeof copy !== 'string' || !copy) return false;
    try { return Boolean(fs.lstatSync(copy, { throwIfNoEntry: false })); } catch { return true; }
  });
}

const LOCAL_CHAT = { workspacePreparation: null, worktreeEnabled: false, worktreeSetupRequired: false, chatWorktreeManaged: false };

/**
 * Give chats and groups a new workspace path. Repeating it finds no rows left at the old one.
 *
 * @param {import('better-sqlite3').Database} db
 * @param {(workspacePath: string) => string} pathAfter the new path of a workspace, or the same one
 * @param {(workspacePath: string) => string} projectAfter the project id of a workspace at its old path
 * @returns {number} chats whose own copy of the project is gone, now working in the project folder
 */
export function rebindChats(db, pathAfter, projectAfter) {
  const repository = createChatRepository({ db });
  return db.transaction(() => {
    const moves = value => checkoutKey(pathAfter(value)) !== checkoutKey(value);
    const rows = readWorkspaceChats(db, moves);
    let detached = 0;
    for (const row of rows.chats) {
      const next = pathAfter(row.workspace_path), newPath = normalizeWorkspacePath(next);
      const oldWorkspaceId = identity('workspace', checkoutKey(row.workspace_path));
      const newWorkspaceId = identity('workspace', checkoutKey(next));
      const profile = repository.getLatestProfile(row.id);
      const policy = profile?.snapshot?.policy;
      if (policy?.workspaceIds?.includes(oldWorkspaceId)) {
        // New admissions use the new profile. Already captured executions and
        // checkout identities remain immutable and cannot be replayed as new authority.
        repository.saveProfile(row.id, {
          ...profile, profileVersion: profile.profileVersion + 1,
          snapshot: { ...profile.snapshot, policy: {
            ...policy, workspaceIds: [...new Set(policy.workspaceIds.map(id => id === oldWorkspaceId ? newWorkspaceId : id))],
          } },
        });
      }
      const local = !hasOwnCopy(row);
      db.prepare('UPDATE chats SET workspace_path=?, worktree_root=? WHERE id=?').run(newPath, local && row.worktree_root ? newPath : '', row.id);
      if (!local) {
        // Its copy of the project is gone (a live one refuses the move), so it goes back to the folder itself.
        detached += 1;
        db.prepare("UPDATE chats SET git_branch='', meta_json=? WHERE id=?")
          .run(JSON.stringify({ ...JSON.parse(row.meta_json || '{}'), ...LOCAL_CHAT }), row.id);
        if (row.managed_meta) db.prepare('UPDATE chat_conversation_state SET meta_json=? WHERE chat_id=?')
          .run(JSON.stringify({ ...JSON.parse(row.managed_meta), ...LOCAL_CHAT }), row.id);
      }
      const projectId = projectAfter(row.workspace_path);
      db.prepare('UPDATE chat_conversation_state SET project_id=? WHERE chat_id=?').run(projectId, row.id);
      db.prepare('UPDATE chat_relations SET project_id=? WHERE chat_id=?').run(projectId, row.id);
    }
    for (const row of rows.groups) {
      db.prepare('UPDATE groups SET workspace_path=? WHERE id=?').run(normalizeWorkspacePath(pathAfter(row.workspace_path)), row.id);
    }
    let changed = rows.chats.length > 0 || rows.groups.length > 0;
    for (const name of ['lastActiveChatIdByWorkspace', 'codeChangeTotalsByWorkspace']) {
      const map = readSessionMeta(db, name, null);
      const keys = Object.keys(map ?? {}).filter(key => path.isAbsolute(key) && moves(key));
      for (const key of keys) {
        map[normalizeWorkspacePath(pathAfter(key))] = map[key];
        delete map[key];
      }
      if (!keys.length) continue;
      writeSessionMeta(db, name, map);
      changed = true;
    }
    if (changed) {
      // Open windows ask for what changed since a revision, and may not save over it.
      const revision = Number(readSessionMeta(db, 'revision', 0)) + 1;
      writeSessionMeta(db, 'revision', revision);
      const stamp = db.prepare(`INSERT INTO chat_revisions (chat_id, revision, write_revision) VALUES (?, ?, ?)
        ON CONFLICT(chat_id) DO UPDATE SET revision = excluded.revision, write_revision = excluded.write_revision`);
      for (const { id } of rows.chats) stamp.run(id, revision, revision);
    }
    return detached;
  }).immediate();
}
