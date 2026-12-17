/**
 * Event triggers: poll each event automation's source and queue one event per
 * thing that happened (#1472). The tick loop starts a run for the oldest queued
 * event whenever its automation is idle (tick.js).
 *
 * Each source poller reads a snapshot and compares it with the cursor it saved
 * last time. The first poll only records a baseline, so turning a trigger on
 * never replays history. Sources reach git, gh and the Issues store through
 * `sources` (trigger-sources.js) so tests run without a network.
 *
 * State lives in ~/.minnow/scheduler-runs/triggers/<jobId>.json.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { schedulerRunsDir } from './paths.js';
import { writeFileAtomic } from '../runtime/atomic-file.js';
import { parseInterval } from './schedule.js';
import { MAX_PENDING_EVENTS } from '../../src/lib/automation-triggers.mjs';

const STATE_VERSION = 1;
/** Event ids remembered so a source that reports the same thing twice starts one run. */
const MAX_SEEN = 400;
/** Rows a GitHub list poll asks for; the newest updated first. */
const LIST_LIMIT = 50;

function statePath(jobId) {
  return path.join(schedulerRunsDir(), 'triggers', `${jobId}.json`);
}

/** What a trigger watches; a change starts a fresh baseline. `every` only sets the pace. */
export function triggerSignature(trigger) {
  const { every: _every, ...rest } = trigger ?? {};
  return JSON.stringify(rest, Object.keys(rest).sort());
}

function emptyState(jobId) {
  return { version: STATE_VERSION, jobId, signature: null, cursor: null, pending: [], seen: [], lastPollAt: null, lastError: null, dropped: 0 };
}

export async function readTriggerState(jobId) {
  try {
    const state = JSON.parse(await fs.readFile(statePath(jobId), 'utf8'));
    if (state?.version !== STATE_VERSION) return emptyState(jobId);
    return { ...emptyState(jobId), ...state, pending: Array.isArray(state.pending) ? state.pending : [], seen: Array.isArray(state.seen) ? state.seen : [] };
  } catch (error) {
    if (error?.code === 'ENOENT') return emptyState(jobId);
    // A corrupt file is rebuilt from a new baseline rather than blocking the trigger.
    return emptyState(jobId);
  }
}

async function writeTriggerState(state) {
  const target = statePath(state.jobId);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await writeFileAtomic(target, `${JSON.stringify(state, null, 2)}\n`);
}

export async function removeTriggerState(jobId) {
  await fs.rm(statePath(jobId), { force: true });
}

/** Serialize state writes per job: poll and dispatch both touch the queue. */
const locks = new Map();
function withStateLock(jobId, work) {
  const previous = locks.get(jobId) ?? Promise.resolve();
  const run = previous.then(work, work);
  const settled = run.then(() => undefined, () => undefined);
  locks.set(jobId, settled);
  void settled.then(() => { if (locks.get(jobId) === settled) locks.delete(jobId); });
  return run;
}

// ── Filters ─────────────────────────────────────────────────────────────────

const lower = (value) => String(value ?? '').toLowerCase();

function labelsMatch(trigger, labels) {
  if (!trigger.labels?.length) return true;
  const have = new Set(labels.map(lower));
  return trigger.labels.some((label) => have.has(lower(label)));
}

function authorMatches(trigger, ...names) {
  if (!trigger.author) return true;
  const want = lower(trigger.author).replace(/^@/, '');
  return names.some((name) => name && lower(name).includes(want));
}

// ── Source pollers ──────────────────────────────────────────────────────────
// Each returns { cursor, events }. With no cursor it returns a baseline and no events.
// GitHub lists arrive newest-updated first, in the shape trigger-sources.js maps
// them to: pulls { number, title, url, author: { login }, isDraft, headRefOid,
// baseRefName, headRefName, state: OPEN|CLOSED|MERGED, labels, createdAt }, issues
// { number, title, url, author, labels, state: OPEN|CLOSED, createdAt }, runs
// { databaseId, status, conclusion, workflowName, headSha, url, displayTitle, event }.

async function pollCommits(trigger, cursor, io) {
  const ref = trigger.remote === false ? `refs/heads/${trigger.branch}` : `refs/remotes/origin/${trigger.branch}`;
  if (trigger.remote !== false) await io.git(['fetch', '--quiet', '--no-tags', 'origin', `+refs/heads/${trigger.branch}:${ref}`]);
  const head = (await io.git(['rev-parse', '--verify', `${ref}^{commit}`])).trim();
  if (!cursor?.head) return { cursor: { head }, events: [] };
  if (head === cursor.head) return { cursor, events: [] };
  // A rewritten branch has no clean range; report its new tip only.
  const forward = await io.git(['merge-base', '--is-ancestor', cursor.head, head]).then(() => true, () => false);
  const range = forward ? [`${cursor.head}..${head}`] : ['-n', '1', head];
  const args = ['log', '--format=%H%x1f%an%x1f%ae%x1f%s', '--max-count=50', ...range];
  if (trigger.paths?.length) args.push('--', ...trigger.paths);
  const commits = (await io.git(args)).split('\n').filter(Boolean).map((line) => {
    const [sha, name, email, subject] = line.split('\x1f');
    return { sha, name, email, subject };
  }).filter((commit) => authorMatches(trigger, commit.name, commit.email));
  if (!commits.length) return { cursor: { head }, events: [] };
  const first = commits[0];
  const where = trigger.remote === false ? trigger.branch : `origin/${trigger.branch}`;
  return {
    cursor: { head },
    events: [{
      id: `commit:${head}`,
      source: 'commit', action: 'pushed',
      title: commits.length === 1 ? first.subject : `${commits.length} commits, newest: ${first.subject}`,
      ref: `${where}@${head.slice(0, 12)}`,
      author: first.name,
      details: [
        forward ? `Range: ${cursor.head}..${head} (inspect it with git log or git diff)` : `The branch was rewritten; its new tip is ${head}.`,
        ...commits.slice(0, 20).map((c) => `- ${c.sha.slice(0, 10)} ${c.subject} (${c.name})`),
        commits.length > 20 ? `…and ${commits.length - 20} more` : '',
      ].filter(Boolean).join('\n'),
    }],
  };
}

async function pollPulls(trigger, cursor, io, now) {
  const rows = await io.listPulls(trigger, LIST_LIMIT);
  const snapshot = (row) => ({ head: row.headRefOid, state: row.state, draft: Boolean(row.isDraft) });
  if (!cursor?.pulls) {
    return { cursor: { since: now.toISOString(), pulls: Object.fromEntries(rows.map((row) => [row.number, snapshot(row)])) }, events: [] };
  }
  const pulls = { ...cursor.pulls };
  const events = [];
  const wants = new Set(trigger.actions);
  for (const row of [...rows].reverse()) {
    const prev = cursor.pulls[row.number];
    pulls[row.number] = snapshot(row);
    const labels = (row.labels ?? []).map((label) => label.name ?? label);
    const author = row.author?.login ?? '';
    if (!labelsMatch(trigger, labels) || !authorMatches(trigger, author)) continue;
    const hiddenDraft = row.isDraft && !trigger.includeDrafts;
    let action = null;
    if (!prev) {
      if (row.state === 'OPEN' && Date.parse(row.createdAt) >= Date.parse(cursor.since) && !hiddenDraft) action = 'opened';
    } else if (prev.state === 'OPEN' && row.state === 'MERGED') action = 'merged';
    else if (prev.state === 'OPEN' && row.state === 'CLOSED') action = 'closed';
    else if (row.state === 'OPEN' && !hiddenDraft) {
      // A draft marked ready counts as opened when drafts are left out.
      if (prev.draft && !row.isDraft && !trigger.includeDrafts) action = 'opened';
      else if (prev.head !== row.headRefOid) action = 'updated';
    }
    if (!action || !wants.has(action)) continue;
    events.push({
      id: `pr:${row.number}:${action}:${row.headRefOid}`,
      source: 'pull_request', action, number: row.number, title: row.title, url: row.url,
      ref: `${row.headRefName} → ${row.baseRefName}`, author,
      details: [row.isDraft ? 'Draft pull request.' : '', labels.length ? `Labels: ${labels.join(', ')}` : '', `Head commit: ${row.headRefOid}`].filter(Boolean).join('\n'),
    });
  }
  return { cursor: { since: cursor.since, pulls: trimMap(pulls) }, events };
}

async function pollIssues(trigger, cursor, io, now) {
  const rows = await io.listIssues(trigger, LIST_LIMIT);
  const snapshot = (row) => ({ state: row.state, labels: (row.labels ?? []).map((label) => label.name ?? label) });
  if (!cursor?.issues) {
    return { cursor: { since: now.toISOString(), issues: Object.fromEntries(rows.map((row) => [row.number, snapshot(row)])) }, events: [] };
  }
  const issues = { ...cursor.issues };
  const events = [];
  const wants = new Set(trigger.actions);
  for (const row of [...rows].reverse()) {
    const prev = cursor.issues[row.number];
    const current = snapshot(row);
    issues[row.number] = current;
    const author = row.author?.login ?? '';
    if (!authorMatches(trigger, author)) continue;
    const isNew = !prev && row.state === 'OPEN' && Date.parse(row.createdAt) >= Date.parse(cursor.since);
    let action = null;
    if (isNew && wants.has('opened') && labelsMatch(trigger, current.labels)) action = 'opened';
    else if (prev?.state === 'OPEN' && row.state === 'CLOSED' && wants.has('closed') && labelsMatch(trigger, current.labels)) action = 'closed';
    else if (wants.has('labeled') && row.state === 'OPEN' && (prev || isNew)) {
      const had = new Set((prev?.labels ?? []).map(lower));
      const added = current.labels.filter((label) => !had.has(lower(label)) && trigger.labels.some((want) => lower(want) === lower(label)));
      if (added.length) action = 'labeled';
    }
    if (!action) continue;
    events.push({
      id: `issue:${row.number}:${action}:${action === 'labeled' ? current.labels.map(lower).sort().join(',') : ''}`,
      source: 'issue', action, number: row.number, title: row.title, url: row.url, author,
      details: current.labels.length ? `Labels: ${current.labels.join(', ')}` : '',
    });
  }
  return { cursor: { since: cursor.since, issues: trimMap(issues) }, events };
}

const FAILED_CONCLUSIONS = new Set(['failure', 'timed_out', 'startup_failure']);

async function pollChecks(trigger, cursor, io) {
  const rows = await io.listRuns(trigger, 20);
  const done = rows.filter((row) => row.status === 'completed');
  if (!cursor?.seen) return { cursor: { seen: done.map((row) => row.databaseId).slice(0, 100) }, events: [] };
  const seen = new Set(cursor.seen);
  const events = [];
  for (const row of [...done].reverse()) {
    if (seen.has(row.databaseId)) continue;
    seen.add(row.databaseId);
    if (trigger.workflow && lower(row.workflowName) !== lower(trigger.workflow)) continue;
    const action = FAILED_CONCLUSIONS.has(row.conclusion) ? 'failed' : row.conclusion === 'success' ? 'succeeded' : null;
    if (!action || !trigger.actions.includes(action)) continue;
    events.push({
      id: `checks:${row.databaseId}`,
      source: 'checks', action, title: `${row.workflowName}: ${row.displayTitle}`, url: row.url,
      ref: `${trigger.branch}@${String(row.headSha).slice(0, 12)}`,
      details: `Run id: ${row.databaseId} (read its log with gh run view ${row.databaseId} --repo ${trigger.repository} --log-failed)\nConclusion: ${row.conclusion}\nTriggered by: ${row.event}`,
    });
  }
  return { cursor: { seen: [...seen].slice(-100) }, events };
}

async function pollMinnowIssues(trigger, cursor, io, now) {
  const { issues: rows, closedStatuses } = await io.minnowIssues();
  const closed = new Set(closedStatuses);
  const snapshot = (row) => ({ closed: closed.has(row.status) });
  if (!cursor?.issues) {
    return { cursor: { since: now.getTime(), issues: Object.fromEntries(rows.map((row) => [row.id, snapshot(row)])) }, events: [] };
  }
  const issues = {};
  const events = [];
  for (const row of [...rows].sort((a, b) => a.createdAt - b.createdAt)) {
    const prev = cursor.issues[row.id];
    const current = snapshot(row);
    issues[row.id] = current;
    if (!labelsMatch(trigger, row.labels ?? [])) continue;
    let action = null;
    if (!prev && !current.closed && row.createdAt >= cursor.since) action = 'opened';
    else if (prev && !prev.closed && current.closed) action = 'closed';
    if (!action || !trigger.actions.includes(action)) continue;
    events.push({
      id: `minnow-issue:${row.id}:${action}`,
      source: 'minnow_issue', action, title: `${row.id} ${row.title}`,
      details: [`Issue id: ${row.id} (read it with issue_get_state or issue_search)`, row.labels?.length ? `Labels: ${row.labels.join(', ')}` : '',
        row.description ? `Description:\n${String(row.description).slice(0, 2000)}` : ''].filter(Boolean).join('\n'),
    });
  }
  return { cursor: { since: cursor.since, issues }, events };
}

/** Keep the newest entries of a number-keyed snapshot. */
function trimMap(map, max = 300) {
  const keys = Object.keys(map);
  if (keys.length <= max) return map;
  return Object.fromEntries(keys.sort((a, b) => Number(b) - Number(a)).slice(0, max).map((key) => [key, map[key]]));
}

export const TRIGGER_POLLERS = {
  commit: pollCommits,
  pull_request: pollPulls,
  issue: pollIssues,
  checks: pollChecks,
  minnow_issue: pollMinnowIssues,
};

// ── Engine ──────────────────────────────────────────────────────────────────

/**
 * Poll one event automation now and queue what it found.
 * @param {{ id: string; trigger: any; workspacePath?: string }} job
 * @param {{ now?: Date; sources: { forJob: (job: any) => Promise<any> } }} options
 */
export async function pollEventTrigger(job, { now = new Date(), sources }) {
  return withStateLock(job.id, async () => {
    const state = await readTriggerState(job.id);
    const signature = triggerSignature(job.trigger);
    if (state.signature !== signature) {
      Object.assign(state, emptyState(job.id), { signature });
    }
    const poller = TRIGGER_POLLERS[job.trigger?.source];
    if (!poller) throw new Error(`Unknown trigger source: ${job.trigger?.source}`);
    state.lastPollAt = now.toISOString();
    let added = 0;
    try {
      const io = await sources.forJob(job);
      const result = await poller(job.trigger, state.cursor, io, now);
      state.cursor = result.cursor;
      state.lastError = null;
      const seen = new Set(state.seen);
      for (const event of result.events) {
        if (seen.has(event.id)) continue;
        seen.add(event.id);
        state.pending.push({ ...event, at: now.toISOString() });
        added += 1;
      }
      state.seen = [...seen].slice(-MAX_SEEN);
      if (state.pending.length > MAX_PENDING_EVENTS) {
        state.dropped += state.pending.length - MAX_PENDING_EVENTS;
        state.pending = state.pending.slice(-MAX_PENDING_EVENTS);
      }
    } catch (error) {
      state.lastError = String(error?.message ?? error).split('\n')[0].slice(0, 500);
    }
    await writeTriggerState(state);
    return { added, error: state.lastError, pending: state.pending.length };
  });
}

/** Whether a job's trigger is due for another look. */
export function triggerPollDue(trigger, state, now = new Date()) {
  if (!state.lastPollAt || state.signature !== triggerSignature(trigger)) return true;
  let every;
  try { every = parseInterval(trigger.every ?? '2m'); } catch { every = 120_000; }
  return Date.parse(state.lastPollAt) + every <= now.getTime();
}

let polling = false;

/**
 * Poll every enabled event automation whose interval has passed. A disabled
 * one forgets its baseline and queue, so switching it back on starts fresh
 * instead of replaying what happened while it was off.
 * @param {{ jobs: any[]; now?: Date; sources: { forJob: (job: any) => Promise<any> } }} options
 */
export async function pollDueTriggers({ jobs, now = new Date(), sources }) {
  if (polling) return { polled: 0, skipped: 'poll_in_progress' };
  polling = true;
  let polled = 0;
  try {
    for (const job of jobs) {
      if (job.schedule?.kind !== 'event' || !job.trigger) continue;
      if (!job.enabled) {
        const state = await readTriggerState(job.id);
        if (state.cursor || state.pending.length) await withStateLock(job.id, () => removeTriggerState(job.id));
        continue;
      }
      if (!triggerPollDue(job.trigger, await readTriggerState(job.id), now)) continue;
      await pollEventTrigger(job, { now, sources });
      polled += 1;
    }
  } finally {
    polling = false;
  }
  return { polled };
}

/** The oldest queued event, without removing it. */
export async function peekPendingEvent(jobId) {
  const state = await readTriggerState(jobId);
  return state.pending[0] ?? null;
}

/** Remove an event once its run was admitted. */
export async function takePendingEvent(jobId, eventId) {
  return withStateLock(jobId, async () => {
    const state = await readTriggerState(jobId);
    const index = state.pending.findIndex((event) => event.id === eventId);
    if (index < 0) return null;
    const [event] = state.pending.splice(index, 1);
    await writeTriggerState(state);
    return event;
  });
}

/** What the hub shows under an event automation. */
export async function describeTriggerState(jobId) {
  const state = await readTriggerState(jobId);
  return {
    lastPollAt: state.lastPollAt,
    lastError: state.lastError,
    pending: state.pending.length,
    watching: Boolean(state.cursor),
    dropped: state.dropped || 0,
  };
}
