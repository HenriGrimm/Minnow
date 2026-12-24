import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('updater status uses the shell broadcast that reaches workspace views', () => {
  const main = readFileSync(new URL('../../electron/main.ts', import.meta.url), 'utf8');
  const updater = readFileSync(new URL('../../electron/updater.ts', import.meta.url), 'utf8');
  const init = main.match(/initUpdater\(\{[^}]+\}/)?.[0];
  assert.match(init, /broadcastToShellWindows/);
  assert.match(updater, /broadcastToShellWindows\(channels\.UPDATER_STATUS_CHANGED, status\)/);
  const broadcast = main.split('function broadcastToShellWindows(')[1].split('\n}')[0];
  assert.match(broadcast, /for \(const view of renderers\(win\)\) view\.webContents\.send/);
});
