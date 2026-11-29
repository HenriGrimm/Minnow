import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { createProductionRuntimeTestEnvironment } from './production-runtime-fixture.mjs';

let environment;
before(async () => { environment = await createProductionRuntimeTestEnvironment(); });
after(async () => { await environment?.dispose(); });

test('a Local Factory turn starts in the selected empty folder', async t => {
  const f = await environment.fixture(t, {
    chats: { factory: {} },
    loadSkill: id => import('../../server/skills/scan.js').then(m => m.getSkillById(process.cwd(), id)),
    respond() {
      return 'Ready.';
    },
  });
  const response = await f.request('/api/chats/factory/commands', { action: 'send', text: 'Build an app', clientRequestId: 'factory-empty',
    intent: { version: 1, skill: { id: 'factory', source: 'slash', input: 'Build an app' } } });
  assert.equal(response.status, 202);
  await f.runtime.service.idle();
  assert.equal(f.calls.length, 1);
  assert.equal(f.repository.listCommands({ chatId: 'factory' }).length, 1);
  assert.equal(f.repository.getChat('factory').activeGoal, undefined);
  assert.equal(f.repository.getCommand(response.body.receipt.commandId).state, 'settled');
  assert.ok(!f.repository.getChat('factory').worktreeRoot);
  await assert.rejects(readFile(path.join(f.workspace, '.git')), { code: 'ENOENT' });
});
