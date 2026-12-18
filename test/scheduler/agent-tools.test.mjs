import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { resetMinnowHomeCache } from '../../server/config/home.js';
import { closeSessionsDb } from '../../server/config/sessions-db.js';
import { AUTOMATION_TOOL_HANDLERS as tools } from '../../server/scheduler/agent-tools.js';
import { createJob, getJobById } from '../../server/scheduler/store.js';
import { AUTOMATION_TOOLS } from '../../server/tools/automation-catalog.js';
import { BUILT_IN_TOOLS } from '../../server/tools/builtin-catalog.js';
import { ALL_TOOL_IDS } from '../../server/config/tool-ids.js';
import { classifyToolCall, decidePermission } from '../../src/lib/permissions.mjs';

let home;
const workspaceRoot = path.join(os.tmpdir(), 'minnow-agent-automations-ws');
before(async () => {
  home = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-agent-automations-'));
  process.env.MINNOW_HOME = home;
  resetMinnowHomeCache();
});
after(async () => {
  closeSessionsDb();
  delete process.env.MINNOW_HOME;
  resetMinnowHomeCache();
  await fs.rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('automation tools are in the catalog and the tool id list', () => {
  for (const tool of AUTOMATION_TOOLS) {
    assert.ok(BUILT_IN_TOOLS.some((row) => row.id === tool.id), tool.id);
    assert.ok(ALL_TOOL_IDS.includes(tool.id), tool.id);
    assert.ok(tools[tool.id], `${tool.id} has a handler`);
  }
});

test('changing automations always asks at Manual and Auto, even with a chat grant; Full access allows', () => {
  const options = { workspaceRoots: [workspaceRoot] };
  for (const name of ['automation_create', 'automation_update', 'automation_run', 'automation_delete']) {
    const action = classifyToolCall(name, { id: 'x', name: 'Nightly', when: 'daily at 6pm', instructions: 'Do it' }, options);
    assert.equal(action.risk, 'high', name);
    assert.equal(decidePermission('manual', action, { grants: ['app:automations'] }).decision, 'ask', name);
    assert.equal(decidePermission('auto', action, { grants: ['app:automations'] }).decision, 'ask', name);
    assert.equal(decidePermission('full', action).decision, 'allow', name);
    assert.equal(decidePermission('full', action, { clamp: 'read-only' }).decision, 'deny', name);
    assert.equal(decidePermission('full', action, { clamp: 'plans' }).decision, 'deny', name);
    assert.equal(decidePermission('full', action, { clamp: 'lead' }).decision, 'allow', name);
  }
  const create = classifyToolCall('automation_create', { name: 'On PR', trigger: { source: 'pull_request', actions: ['opened'], repository: 'a/b' }, instructions: 'Review' }, options);
  assert.equal(create.title, 'Set up the automation “On PR”');
  assert.match(create.detail, /When: pull_request opened on a\/b/);
  assert.equal(decidePermission('manual', classifyToolCall('automation_list', {}, options)).decision, 'allow');
});

test('an agent creates, lists, edits and deletes automations in its workspace', async () => {
  const created = JSON.parse(JSON.stringify(await tools.automation_create({
    name: 'Nightly notes', instructions: 'Summarize today in the Brain', when: 'every day at 6pm', can_change: 'read',
  }, { workspaceRoot })));
  assert.equal(created.created.created_by, 'agent');
  assert.equal(created.created.can_change, 'read');
  assert.equal(created.created.workspace, workspaceRoot);
  const id = created.created.id;
  const stored = await getJobById(id);
  assert.equal(stored.createdBy, 'agent');
  assert.equal(stored.allowChatCreation, undefined);
  assert.equal(stored.modeId, 'general');

  const event = await tools.automation_create({
    name: 'PR check', instructions: 'Review {{event.url}}', trigger: { source: 'pull_request', repository: 'a/b' },
  }, { workspaceRoot });
  assert.match(event.created.when, /When a pull request on a\/b is opened or gets new commits/);

  await createJob({ label: 'Elsewhere', prompt: 'x', schedule: { kind: 'manual', value: 'manual' }, workspacePath: '/somewhere/else' });
  const listed = await tools.automation_list({}, { workspaceRoot });
  assert.deepEqual(listed.automations.map((row) => row.name).sort(), ['Nightly notes', 'PR check']);
  assert.equal(listed.elsewhere, 1);
  assert.equal((await tools.automation_list({ scope: 'all' }, { workspaceRoot })).automations.length, 3);
  const detail = await tools.automation_list({ id: event.created.id }, { workspaceRoot });
  assert.equal(detail.instructions, 'Review {{event.url}}');
  assert.equal(detail.trigger.source, 'pull_request');

  const updated = await tools.automation_update({ id, enabled: false, when: 'manual', name: 'Notes' }, { workspaceRoot });
  assert.equal(updated.updated.enabled, false);
  assert.equal(updated.updated.name, 'Notes');
  assert.equal(updated.updated.when, 'Only when you run it');
  await assert.rejects(tools.automation_update({ id, when: 'whenever' }, { workspaceRoot }));
  await assert.rejects(tools.automation_update({ id }, { workspaceRoot }), /Nothing to change/);
  await assert.rejects(tools.automation_create({ name: 'x', instructions: 'y' }, { workspaceRoot }), /Say when it runs/);
  await assert.rejects(tools.automation_create({ name: 'x', instructions: 'y', when: 'daily', can_change: 'everything' }, { workspaceRoot }), /can_change/);

  assert.deepEqual(await tools.automation_delete({ id }, { workspaceRoot }), { deleted: id, name: 'Notes' });
  assert.equal(await getJobById(id), null);
  await assert.rejects(tools.automation_run({ id }, { workspaceRoot }), /No automation/);
});

test('agents may only rename, pause or resume a preset automation', async () => {
  const preset = await createJob({ label: 'Deps', schedule: { kind: 'cron', value: '0 8 * * 1' }, preset: { id: 'dependency-check', config: {} } });
  await assert.rejects(tools.automation_update({ id: preset.id, instructions: 'Something else' }, { workspaceRoot }), /preset/);
  const renamed = await tools.automation_update({ id: preset.id, name: 'Dependencies', enabled: false }, { workspaceRoot });
  assert.equal(renamed.updated.name, 'Dependencies');
  assert.equal(renamed.updated.kind, 'preset:dependency-check');
});
