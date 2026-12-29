import assert from 'node:assert/strict';
import { test } from 'node:test';
import { StartupTimeline } from '../../electron/startup.ts';

test('startup only reports known milestones and keeps first-window times after reopening', () => {
  const log = new StartupTimeline();
  log.mark('Ready');
  const original = log.snapshot();
  log.backendStage({ type: 'startup', stage: 'layout' });
  log.backendStage({ type: 'startup', stage: 'unknown' });
  log.backendStage({ type: 'startup', stage: 'toString' });
  log.backendStage({ type: 'ready', stage: 'runtime' });
  log.backendStage({ type: 'startup', stage: 'sessions', details: 'private' });
  log.mark('Ready');
  const data = log.snapshot();
  assert.deepEqual(data[0], original[0]);
  assert.deepEqual(data.map(row => row.label), ['Ready', 'Data folders ready', 'Session store checked']);
  assert.ok(data.every(({ elapsedMs }, i) => elapsedMs >= (data[i - 1]?.elapsedMs ?? 0)));
  assert.doesNotMatch(JSON.stringify(data), /private/);
});
