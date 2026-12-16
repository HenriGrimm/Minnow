/**
 * Automation run chats belong to Automations, not the Code chat list.
 *
 * Each run persists its transcript as a chat whose id is the run id. Runs
 * written since this change carry `automation: { jobId, runId }`; this module
 * tags the ones written before it, so an hourly job's history leaves the Code
 * sidebar without losing anything. Idempotent: a tagged chat is never touched.
 */

import { getSessionsDb } from '../config/sessions-db.js';
import { listJobs } from './store.js';
import { listRunsForJob } from './runner.js';

/**
 * @param {import('better-sqlite3').Database} db
 * @param {Array<{ jobId: string, runId: string }>} refs
 * @returns {number} chats tagged
 */
export function tagRunChatsInDb(db, refs) {
  const update = db.prepare(`UPDATE chats
    SET meta_json = json_set(CASE WHEN json_valid(meta_json) THEN meta_json ELSE '{}' END, '$.automation', json(?))
    WHERE id = ? AND (NOT json_valid(meta_json) OR json_extract(meta_json, '$.automation') IS NULL)`);
  let tagged = 0;
  db.transaction(() => {
    for (const ref of refs) {
      tagged += update.run(JSON.stringify({ jobId: ref.jobId, runId: ref.runId }), ref.runId).changes;
    }
  })();
  return tagged;
}

/**
 * Tag every chat whose id matches a run in an automation's history.
 * @param {{ db?: import('better-sqlite3').Database, jobs?: () => Promise<Array<{ id: string }>>, runs?: (jobId: string) => Promise<Array<{ id?: string }>> }} [deps]
 */
export async function tagAutomationRunChats(deps = {}) {
  const jobs = await (deps.jobs ?? listJobs)();
  /** @type {Array<{ jobId: string, runId: string }>} */
  const refs = [];
  for (const job of jobs) {
    const runs = await (deps.runs ?? listRunsForJob)(job.id).catch(() => []);
    for (const run of runs) {
      if (typeof run?.id === 'string' && run.id) refs.push({ jobId: job.id, runId: run.id });
    }
  }
  if (!refs.length) return 0;
  return tagRunChatsInDb(deps.db ?? getSessionsDb(), refs);
}
