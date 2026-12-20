import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';

test('repeated Code-ready notifications do not accumulate close listeners', () => {
  const source = readFileSync(new URL('../../electron/main.ts', import.meta.url), 'utf8');
  const body = source.split('trustedIpc.handle(channels.WINDOW_CODE_READY, (event) => {')[1].split('\n  });')[0];
  const win = Object.assign(new EventEmitter(), { id: 1 });
  const ready = new Set();
  const pending = new Map();
  const handler = new Function('hostForSender', 'shellWindows', 'codeCommandReady', 'pendingCodeCommands', 'event', 'channels', body);
  const delivered = [];
  pending.set(10, ['first']);
  pending.set(11, ['other']);
  for (let i = 0; i < 25; i++) {
    handler(() => win, new Map([[1, {}]]), ready, pending, {
      sender: { id: 10, send: (_, value) => delivered.push(value) },
    }, { WINDOW_CODE_COMMAND: 'command' });
  }
  assert.equal(win.listenerCount('closed'), 0);
  assert.deepEqual([...ready], [10]);
  assert.deepEqual(delivered, ['first']);
  assert.deepEqual([...pending], [[11, ['other']]]);
  assert.match(source, /function disposeWorkspace[\s\S]*?codeCommandReady.delete\(id\);\s*pendingCodeCommands.delete\(id\);/);
});
