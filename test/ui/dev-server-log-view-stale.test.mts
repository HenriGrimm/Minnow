/**
 * #1483: closing Dev Servers while a log history fetch is in flight cancels it,
 * starts no late stream, and a reopened screen gets no buffers from the old sync.
 */

import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { Window } from 'happy-dom';

const win = new Window({ url: 'http://localhost/' });
Object.assign(globalThis, { window: win, document: win.document, HTMLElement: win.HTMLElement });

type Pending = { runId: string; signal?: AbortSignal; resolve: (text: string | null) => void };
const fetches: Pending[] = [];
const streams: string[] = [];
mock.module('../../src/api/terminal.ts', { namedExports: {
  fetchTerminalLog: (runId: string, signal?: AbortSignal) => new Promise<string | null>((resolve) => { fetches.push({ runId, signal, resolve }); }),
  streamTerminalRun: async (runId: string) => { streams.push(runId); },
} });
mock.module('../../src/state/sessions.ts', { namedExports: { getActiveChat: () => null, scheduleSaveSessions: () => {} } });
mock.module('../../src/ui/terminal-console-links.ts', { namedExports: {
  appendConsoleOutputWithLinks: (el: HTMLElement, text: string) => { el.append(text); },
} });

const view = await import('../../src/ui/dev-server-log-view.ts');
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

function mount(): { tabs: HTMLElement; output: HTMLElement } {
  win.document.body.innerHTML = '<div id="tabs"></div><div id="output"></div>';
  const tabs = win.document.getElementById('tabs') as unknown as HTMLElement;
  const output = win.document.getElementById('output') as unknown as HTMLElement;
  view.initDevServerLogView({ tabsEl: tabs, outputEl: output });
  return { tabs, output };
}

const servers = [
  { id: 'web', name: 'Web', runId: 'run-web', command: 'npm run dev' },
  { id: 'api', name: 'API', runId: 'run-api', command: 'npm run api' },
];

test('closing during the history fetch aborts it and starts no stream', async () => {
  mount();
  const sync = view.syncDevServerLogs(servers);
  await settle();
  assert.equal(fetches.length, 1);
  view.teardownDevServerLogView();
  assert.equal(fetches[0]!.signal?.aborted, true, 'the history fetch is cancelled');
  fetches[0]!.resolve('old output');
  await sync;
  await settle();
  assert.deepEqual(streams, [], 'no late SSE subscription');
  assert.equal(fetches.length, 1, 'the stale sync does not go on to the next server');
});

test('a reopened screen with the same ids gets nothing from the old sync', async () => {
  fetches.length = 0; streams.length = 0;
  mount();
  const stale = view.syncDevServerLogs(servers);
  await settle();
  view.teardownDevServerLogView();
  const { output } = mount();
  const fresh = view.syncDevServerLogs(servers);
  await settle();
  // Old fetch resolves late, after the new screen started its own.
  fetches[0]!.resolve('stale history');
  await stale;
  for (const request of fetches.slice(1)) request.resolve(`fresh ${request.runId}`);
  await settle();
  for (const request of fetches.slice(2)) request.resolve(`fresh ${request.runId}`);
  await fresh;
  await settle();
  assert.equal(output.textContent?.includes('stale history'), false);
  assert.match(output.textContent ?? '', /fresh run-web/);
  assert.deepEqual(streams.sort(), ['run-api', 'run-web'], 'one stream per server, from the new screen only');
  view.teardownDevServerLogView();
});
