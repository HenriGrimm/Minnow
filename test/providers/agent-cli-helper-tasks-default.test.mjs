/**
 * Subscription CLIs run helper tasks (chat titles, summaries) by default. Profiles
 * saved under the old off-by-default are turned on once; an explicit off sticks.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';
import { resetMinnowHomeCache } from '../../server/config/home.js';
import { agentCliRoleAllowed } from '../../server/generations/agent-cli/pump.js';
import {
  ensureProviderRegistry,
  getAgentCliProviderConfig,
  setAgentCliProviderEnabled,
  updateAgentCliProviderSettings,
} from '../../server/providers/store.js';
import { validateAgentCliProfile } from '../../server/providers/validate.js';

const previousHome = process.env.MINNOW_HOME;

function profilePath(homeDir) {
  return path.join(homeDir, 'providers', 'claude-code-cli', 'profile.json');
}

describe('subscription helper tasks default', () => {
  /** @type {string} */
  let homeDir;

  beforeEach(async () => {
    homeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-helper-tasks-'));
    process.env.MINNOW_HOME = homeDir;
    resetMinnowHomeCache();
  });

  after(() => {
    if (previousHome === undefined) delete process.env.MINNOW_HOME;
    else process.env.MINNOW_HOME = previousHome;
    resetMinnowHomeCache();
  });

  test('a new subscription provider allows helper tasks', async () => {
    await setAgentCliProviderEnabled('claude', true);
    const { profile } = await getAgentCliProviderConfig('claude');
    assert.equal(profile.agentCli.allowUtilityRoles, true);
    assert.equal(profile.utilityRolesDefaultApplied, true);
  });

  test('a profile saved under the old default is turned on once, and a later off sticks', async () => {
    await setAgentCliProviderEnabled('claude', true);
    const file = profilePath(homeDir);
    const legacy = JSON.parse(await fs.readFile(file, 'utf8'));
    legacy.agentCli.allowUtilityRoles = false;
    delete legacy.utilityRolesDefaultApplied;
    await fs.writeFile(file, `${JSON.stringify(legacy, null, 2)}\n`);

    await ensureProviderRegistry();
    let { profile } = await getAgentCliProviderConfig('claude');
    assert.equal(profile.agentCli.allowUtilityRoles, true, 'the old default is migrated to on');

    await updateAgentCliProviderSettings('claude', { allowUtilityRoles: false });
    await ensureProviderRegistry();
    ({ profile } = await getAgentCliProviderConfig('claude'));
    assert.equal(profile.agentCli.allowUtilityRoles, false, 'an explicit off survives later migrations');
  });

  test('only an explicit off refuses helper roles', () => {
    assert.equal(validateAgentCliProfile({ kind: 'codex' }).allowUtilityRoles, true);
    assert.equal(agentCliRoleAllowed({ fallbackRole: 'chat-titles' }, {}), true);
    assert.equal(agentCliRoleAllowed({ fallbackRole: 'utility' }, { allowUtilityRoles: true }), true);
    assert.equal(agentCliRoleAllowed({ fallbackRole: 'utility' }, { allowUtilityRoles: false }), false);
  });
});
