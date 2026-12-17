/**
 * Agent tools for Automations (#1472): list, create, edit, run and delete
 * automations from a chat. Every change goes through the permission gate as a
 * high-risk action (src/lib/permissions.mjs), so at Manual and Auto the person
 * approves each one on a card; Full access lets them through.
 *
 * Agent-made automations are marked `createdBy: 'agent'` for the hub. They can
 * never open chats without asking (allowChatCreation stays off), and presets
 * keep their own setup screens: agents may only rename, pause or resume them.
 */

import { createJob, deleteJob, getJobById, listJobs, updateJob } from './store.js';
import { listRunsForJob, startJobNow } from './runner.js';
import { removeJobTranscripts } from './live-runs.js';
import { forgetJobActivity } from './activity.js';
import { describeTriggerState, removeTriggerState } from './triggers.js';
import { getSchedulerServerBaseUrl } from './server-base-url.js';
import { describeAnySchedule, parseNaturalSchedule } from '../../src/lib/natural-schedule.mjs';
import { describeTrigger } from '../../src/lib/automation-triggers.mjs';

const CAN_CHANGE = { edit: 'build', read: 'general', plans: 'plan' };
const MODE_WORDS = { build: 'edit', general: 'read', plan: 'plans', debug: 'edit' };

function samePath(a, b) {
  const norm = (value) => {
    const result = String(value ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
    return /^[a-z]:/i.test(result) ? result.toLowerCase() : result;
  };
  return norm(a) === norm(b);
}

function describeWhen(job) {
  return job.schedule?.kind === 'event' ? describeTrigger(job.trigger) : describeAnySchedule(job.schedule);
}

function summary(job) {
  return {
    id: job.id,
    name: job.label,
    enabled: job.enabled,
    when: describeWhen(job),
    workspace: job.workspacePath ?? '(Automations workspace)',
    can_change: MODE_WORDS[job.modeId] ?? job.modeId,
    kind: job.preset ? `preset:${job.preset.id}` : job.githubWatch ? 'issue-watcher' : 'custom',
    created_by: job.createdBy ?? 'person',
    running: Boolean(job.running),
    next_run_at: job.nextRunAt,
    last_run_at: job.lastRunAt,
  };
}

/** The schedule and trigger fields of a create or edit. */
function whenInput(args) {
  if (args.trigger !== undefined && args.trigger !== null) {
    return { schedule: { kind: 'event', value: String(args.trigger?.source ?? '') }, trigger: args.trigger };
  }
  if (args.when === undefined) return {};
  const parsed = parseNaturalSchedule(String(args.when));
  if (!parsed.ok) throw new Error(parsed.error);
  return { schedule: parsed.schedule };
}

function modeInput(args) {
  if (args.can_change === undefined) return {};
  const modeId = CAN_CHANGE[String(args.can_change)];
  if (!modeId) throw new Error('can_change must be edit, read or plans');
  return { modeId };
}

async function findJob(id) {
  const job = await getJobById(String(id ?? ''));
  if (!job) throw new Error(`No automation with id ${id}. Use automation_list to find it.`);
  return job;
}

export const AUTOMATION_TOOL_HANDLERS = {
  async automation_list(args, { workspaceRoot }) {
    if (args.id) {
      const job = await findJob(args.id);
      const runs = (await listRunsForJob(job.id).catch(() => [])).slice(0, 10).map((run) => ({
        id: run.id, status: run.status, trigger: run.trigger, started_at: run.startedAt, quiet: run.quiet || undefined,
        event: run.event ? `${run.event.action}: ${run.event.title ?? ''}`.trim() : undefined,
        error: run.error ? String(run.error).split('\n')[0].slice(0, 300) : undefined,
      }));
      return {
        ...summary(job),
        instructions: job.prompt,
        trigger: job.trigger,
        trigger_state: job.schedule?.kind === 'event' ? await describeTriggerState(job.id) : undefined,
        recent_runs: runs,
      };
    }
    const all = await listJobs();
    const scoped = args.scope === 'all' ? all : all.filter((job) => !job.workspacePath || (workspaceRoot && samePath(job.workspacePath, workspaceRoot)));
    return { automations: scoped.map(summary), elsewhere: all.length - scoped.length };
  },

  async automation_create(args, { workspaceRoot }) {
    const name = String(args.name ?? '').trim();
    const instructions = String(args.instructions ?? '').trim();
    if (!name) throw new Error('name is required');
    if (!instructions) throw new Error('instructions are required: say what each run should do and where its result goes');
    const when = whenInput(args);
    if (!when.schedule) throw new Error('Say when it runs: when (plain words, cron, or "manual") or trigger (an event)');
    const workspacePath = args.workspace === 'automations' ? undefined : String(args.workspace ?? workspaceRoot ?? '').trim() || undefined;
    const job = await createJob({
      label: name,
      prompt: instructions,
      ...when,
      modeId: modeInput(args).modeId ?? 'build',
      workspacePath,
      enabled: args.enabled !== false,
      channels: ['in_app'],
      createdBy: 'agent',
    });
    return { created: summary(job), note: 'The person can see and edit it in the Automations app.' };
  },

  async automation_update(args) {
    const job = await findJob(args.id);
    const changes = { ...whenInput(args), ...modeInput(args) };
    if (args.instructions !== undefined) changes.prompt = String(args.instructions);
    if ((job.preset || job.githubWatch) && Object.keys(changes).length) {
      throw new Error('This automation was made from a preset. Agents can only rename, pause or resume it; edit the rest in the Automations app.');
    }
    if (args.name !== undefined) changes.label = String(args.name);
    if (args.enabled !== undefined) changes.enabled = args.enabled === true;
    if (args.workspace !== undefined && !job.githubWatch) {
      changes.workspacePath = args.workspace === 'automations' ? '' : String(args.workspace);
    }
    if (!Object.keys(changes).length) throw new Error('Nothing to change');
    const updated = await updateJob(job.id, changes);
    return { updated: summary(updated) };
  },

  async automation_run(args) {
    const job = await findJob(args.id);
    const result = await startJobNow(job.id, { baseUrl: getSchedulerServerBaseUrl() });
    if (!result.started) {
      const why = { already_running: 'it is already running', concurrency_cap: 'two automations are already running', home_not_owned: 'another Minnow window owns this home' }[result.reason] ?? result.reason;
      return { started: false, reason: `Not started: ${why}.` };
    }
    return { started: true, run_id: result.runId, note: 'The run continues in the background; check it later with automation_list and this id.' };
  },

  async automation_delete(args) {
    const job = await findJob(args.id);
    await deleteJob(job.id);
    await removeJobTranscripts(job.id).catch(() => {});
    await removeTriggerState(job.id).catch(() => {});
    await forgetJobActivity(job.id);
    return { deleted: job.id, name: job.label };
  },
};
