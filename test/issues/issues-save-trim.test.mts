/**
 * Issue saves send only what changed, and a failed save says so until it lands.
 *
 * Every save used to PUT the whole board twice (`state` and `base`), so the
 * request grew with the board, not with the edit. A failure only flashed the
 * status line and was not retried until the next edit.
 */

import '../tools/install-dom-before-imports.mts';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { setStorageModeForTests } from '../../src/config/storage-mode.ts';
import * as store from '../../src/state/issues-store.ts';
import { clearIssuesListenersForTests } from '../../src/state/issues-events.ts';
import { mergeIssuesState } from '../../src/issues/state-merge.ts';
import { resetWorkspaceStateForTests, setWorkspaceFromServer } from '../../src/state/workspace.ts';
import { resetToastsForTests } from '../../src/ui/toast.ts';
import type { IssueCard, IssuesState } from '../../src/types.ts';

const originalFetch = globalThis.fetch;
const EMPTY: IssuesState = { version: 2, nextId: 1, workspaces: {}, issues: [] };

let persisted: IssuesState;
let putBodies: string[];
let putReply: (body: string) => Response | Promise<Response>;

function card(n: number): IssueCard {
  return {
    id: `MIN-${n}`, title: `Issue ${n}`, description: 'x'.repeat(200), type: 'task',
    status: 'todo', priority: 'none', labels: [], workspacePath: '/w', createdAt: 1, updatedAt: 1,
  };
}

function board(count: number): IssuesState {
  return { version: 2, nextId: count + 1, workspaces: {}, issues: Array.from({ length: count }, (_, i) => card(i + 1)) };
}

/** What the real route does with `{ state, base }`. */
function serverMerge(body: string): Response {
  const { state, base } = JSON.parse(body) as { state: IssuesState; base: IssuesState | null };
  persisted = mergeIssuesState(base ?? EMPTY, state, persisted);
  return new Response(JSON.stringify({ ok: true, data: persisted }));
}

const tick = (ms = 30) => new Promise((resolve) => setTimeout(resolve, ms));

function saveNotices(): HTMLElement[] {
  return [...document.querySelectorAll<HTMLElement>('.mn-toast')]
    .filter((node) => (node.textContent ?? '').includes("Issues couldn't be saved"));
}

beforeEach(() => {
  resetToastsForTests();
  store.resetIssuesSaveFailuresForTests?.();
  putBodies = [];
  putReply = serverMerge;
  setStorageModeForTests('server');
  setWorkspaceFromServer({ path: '/w', label: 'w', isDefault: false });
  globalThis.fetch = async (_url, init) => {
    if (init?.method === 'PUT') {
      putBodies.push(String(init.body));
      return putReply(String(init.body));
    }
    return new Response(JSON.stringify(persisted));
  };
});

afterEach(() => {
  store.resetIssuesSaveFailuresForTests?.();
  resetWorkspaceStateForTests();
  clearIssuesListenersForTests();
  store.setIssuesStateForTests(null);
  setStorageModeForTests(null);
  resetToastsForTests();
  globalThis.fetch = originalFetch;
});

test('a one-title edit on a 3,000-card board sends only that card', async () => {
  persisted = board(3000);
  store.setIssuesStateForTests(structuredClone(persisted));
  store.updateIssue('MIN-1234', { title: 'Renamed' });
  await store.saveIssuesNow();

  assert.equal(putBodies.length, 1);
  const bytes = Buffer.byteLength(putBodies[0]!, 'utf8');
  assert.ok(bytes < 64 * 1024, `PUT body was ${bytes} bytes`);
  const sent = JSON.parse(putBodies[0]!) as { state: IssuesState; base: IssuesState };
  assert.deepEqual(sent.state.issues.map((issue) => issue.id), ['MIN-1234']);
  assert.deepEqual(sent.base.issues.map((issue) => issue.id), ['MIN-1234']);

  // The server still holds, and hands back, the whole board.
  assert.equal(persisted.issues.length, 3000);
  assert.equal(persisted.issues.find((issue) => issue.id === 'MIN-1234')?.title, 'Renamed');
  assert.equal(store.findIssueById('MIN-1234')?.title, 'Renamed');
});

test('an oversized board keeps a notice with Retry up and does not retry on its own', async () => {
  persisted = board(2);
  store.setIssuesStateForTests(structuredClone(persisted));
  putReply = () => new Response(JSON.stringify({ error: 'Issues save exceeds 64 MB' }), { status: 413 });
  store.updateIssue('MIN-1', { title: 'Too big to save' });

  await assert.rejects(store.saveIssuesNow());
  await tick();
  const [notice] = saveNotices();
  assert.ok(notice, 'expected a save-failure notice');
  assert.match(
    notice.textContent ?? '',
    /Issues couldn't be saved \(the board is larger than 64 MB\)\. Your changes are still in this window\./,
  );
  assert.ok([...notice.querySelectorAll('button')].some((button) => button.textContent?.trim() === 'Try again'));

  await tick(2_300);
  assert.equal(putBodies.length, 1, 'a 413 is not retried automatically');
  assert.equal(store.findIssueById('MIN-1')?.title, 'Too big to save', 'the edit stays in this window');
});

test('an unreachable server is retried with backoff, and the notice clears once a save lands', async () => {
  persisted = board(2);
  store.setIssuesStateForTests(structuredClone(persisted));
  putReply = (body) => {
    if (putBodies.length === 1) throw new TypeError('fetch failed');
    return serverMerge(body);
  };
  store.updateIssue('MIN-2', { title: 'Saved on retry' });

  await assert.rejects(store.saveIssuesNow());
  await tick();
  assert.match(saveNotices()[0]?.textContent ?? '', /\(the Minnow server is not reachable\)/);

  await tick(2_300);
  assert.equal(putBodies.length, 2, 'retried after the first backoff step');
  assert.equal(persisted.issues.find((issue) => issue.id === 'MIN-2')?.title, 'Saved on retry');
  await tick();
  assert.equal(saveNotices().length, 0, 'the notice goes away once the save lands');
});
