/** Agent tool schemas for Automations; handlers live in server/scheduler/agent-tools.js. */
import { TRIGGER_POLL_INTERVALS, TRIGGER_SOURCES } from '../../src/lib/automation-triggers.mjs';

export const AUTOMATION_READ_TOOLS = ['automation_list'];
export const AUTOMATION_WRITE_TOOLS = ['automation_create', 'automation_update', 'automation_run', 'automation_delete'];

const id = { type: 'string', description: 'Automation id from automation_list' };
const name = { type: 'string', description: 'Short name shown in the Automations app' };
const instructions = {
  type: 'string',
  description: 'What each run does. Nobody answers questions during a run, so say what to produce and where it goes. For event triggers, {{event.title}}, {{event.url}}, {{event.number}}, {{event.action}}, {{event.ref}} and {{event.author}} are filled in, and the event is appended either way.',
};
const when = { type: 'string', description: 'Schedule in plain words or cron: "every weekday at 9am", "every 2 hours", "0 18 * * *", or "manual" to run only when started. Leave out when using trigger.' };
const trigger = {
  type: 'object',
  description: `Run when something happens instead of on a schedule. Sources: ${TRIGGER_SOURCES.map((s) => `${s.id} (${s.actions.map((a) => a.id).join('/')})`).join('; ')}. GitHub sources (pull_request, issue, checks) need repository "owner/name"; commit and checks need branch.`,
  properties: {
    source: { type: 'string', enum: TRIGGER_SOURCES.map((s) => s.id) },
    actions: { type: 'array', items: { type: 'string' }, description: 'Which events start a run, e.g. ["opened","updated"]' },
    repository: { type: 'string', description: 'GitHub owner/name' },
    branch: { type: 'string', description: 'Branch to watch (commit, checks) or base branch filter (pull_request)' },
    remote: { type: 'boolean', description: 'commit: watch origin (default true) or the local branch' },
    paths: { type: 'array', items: { type: 'string' }, description: 'commit: only when these paths change' },
    labels: { type: 'array', items: { type: 'string' }, description: 'Only items with any of these labels' },
    author: { type: 'string', description: 'Only items by this author' },
    workflow: { type: 'string', description: 'checks: only this workflow name' },
    includeDrafts: { type: 'boolean', description: 'pull_request: include drafts' },
    every: { type: 'string', enum: [...TRIGGER_POLL_INTERVALS], description: 'How often to check (default 2m)' },
  },
  required: ['source'],
};
const canChange = { type: 'string', enum: ['edit', 'read', 'plans'], description: 'What runs may change: edit files and run commands (default), read and write notes only, or write plans only' };
const workspace = { type: 'string', description: 'Folder the automation works in. Defaults to the current workspace; "automations" uses Minnow’s own automations folder.' };
const enabled = { type: 'boolean', description: 'false saves it paused' };

const definitions = [
  ['automation_list', 'List automations',
    'List the automations in this workspace (scope "all" for every workspace), or pass id to read one: its instructions, trigger and recent runs.',
    { scope: { type: 'string', enum: ['workspace', 'all'] }, id }, []],
  ['automation_create', 'Create automation',
    'Set up an automation: instructions an agent follows on a schedule or when something happens (new commits, pull requests, GitHub issues, CI runs, Minnow issues). Only when the user asks for recurring or event-driven work. The user approves it first unless the chat has Full access.',
    { name, instructions, when, trigger, can_change: canChange, workspace, enabled }, ['name', 'instructions']],
  ['automation_update', 'Edit automation',
    'Change an automation: its name, instructions, schedule or trigger, what it can change, or pause it with enabled false. Preset automations can only be renamed, paused or resumed. Needs the user’s approval unless the chat has Full access.',
    { id, name, instructions, when, trigger, can_change: canChange, workspace, enabled }, ['id']],
  ['automation_run', 'Run automation now',
    'Start one run of an automation now, in the background. Needs the user’s approval unless the chat has Full access.',
    { id }, ['id']],
  ['automation_delete', 'Delete automation',
    'Delete an automation and its run history. Needs the user’s approval unless the chat has Full access.',
    { id }, ['id']],
];

/** @type {import('../../src/tools/definitions').ToolDefinition[]} */
export const AUTOMATION_TOOLS = definitions.map(([toolId, label, description, properties, required]) => ({
  id: toolId,
  label,
  description,
  category: 'agents',
  serverRequired: true,
  definition: {
    type: 'function',
    function: { name: toolId, description, parameters: { type: 'object', properties, required } },
  },
}));
