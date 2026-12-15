/**
 * A shell fetch of Minnow's own server reaches the app the agent runs in, so it
 * asks; the browser launch file holds a ticket that trades for the session
 * token, so it is on the floor.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifyToolCall, decidePermission } from '../../src/lib/permissions.mjs';

const MH = '/Users/me/.minnow';
const opts = { workspaceRoots: ['/Users/me/project'], homeDir: '/Users/me', minnowHome: MH };
const run = (command, extra = {}) => classifyToolCall('execute_command', { command }, { ...opts, ...extra });
const decide = (level, a) => decidePermission(level, a).decision;

test("curl, wget and Invoke-WebRequest of Minnow's own server ask in Auto", () => {
  for (const command of [
    'curl http://127.0.0.1:9473/',
    'curl -s localhost:9473/api/tools/ping',
    'curl -sS "http://[::1]:9473/"',
    'wget -qO- http://localhost:9473/',
    'Invoke-WebRequest http://127.0.0.1:9473/ -UseBasicParsing',
    'iwr -Uri http://localhost:9473/',
    'irm http://127.0.0.1:9473/api/config/ping',
    'curl --url=http://127.0.0.1:9473/',
  ]) {
    const a = run(command);
    assert.equal(a.risk, 'elevated', command);
    assert.match(a.reasons.join(' '), /Minnow's own server/, command);
    assert.equal(decide('auto', a), 'ask', command);
  }
});

test('the ports come from the running server when the gate knows them; other local servers stay low risk', () => {
  assert.equal(decide('auto', run('curl http://127.0.0.1:19488/', { ownPorts: [19488] })), 'ask');
  assert.equal(decide('auto', run('curl http://127.0.0.1:9473/', { ownPorts: [19488] })), 'allow');
  for (const command of ['curl http://localhost:3000/health', 'curl -s http://127.0.0.1:5173/', 'curl https://example.com:9473/']) {
    assert.equal(decide('auto', run(command)), 'allow', command);
  }
});

test('the browser launch file is on the floor', () => {
  assert.equal(decide('full', classifyToolCall('read_file', { path: `${MH}/run/launch.html` }, opts)), 'deny');
  assert.equal(decide('full', run('cat ~/.minnow/run/launch.html')), 'deny');
  assert.equal(decide('full', classifyToolCall('read_file', { path: `${MH}/run/dev-host.json` }, opts)), 'allow');
});
