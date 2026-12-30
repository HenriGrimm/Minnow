import assert from 'node:assert/strict';
import { test } from 'node:test';
import { allowBackendRestart, blockBackendRequests, restoreBackendClaims } from '../../electron/backend-recovery.ts';
import type { DesktopBackend } from '../../electron/backend-process.ts';

const url = 'http://127.0.0.1:49285/';
const endpoint = { url, token: 'a'.repeat(64) };

test('recovery holds lazy assets but never replays API calls, page loads or sockets', () => {
  for (const recovered of [true, false]) {
    type Handler = (request: { url: string; method: string }, done: (result: { cancel: boolean }) => void) => void;
    let handler: Handler | null = null;
    const webRequest = { onBeforeRequest(fn: Handler | null) { handler = fn; } };
    const finish = blockBackendRequests({ webRequest } as never, url);
    const results: boolean[] = [];
    const request = (target: string, method = 'GET') =>
      handler!({ url: target, method }, ({ cancel }) => results.push(cancel));
    request(url + 'assets/view.js');
    assert.deepEqual(results, []);
    request(url + 'api/tools', 'POST');
    request(url + 'api/chats');
    request(url + 'assets/view.js', 'POST');
    request(url);
    request(url.replace('http:', 'ws:') + 'api/streams/ws');
    request('http://127.0.0.1:49286/');
    assert.deepEqual(results, [true, true, true, true, true, false]);
    finish(recovered);
    assert.equal(results.at(-1), !recovered);
    assert.equal(handler === null, recovered);
    if (!recovered) {
      request(url + 'assets/view.js');
      assert.equal(results.length, 8);
      assert.equal(results.at(-1), true);
    }
  }
});

test('waits for readiness, restores separate references and drops windows closed during recovery', async () => {
  const pending = Promise.withResolvers<typeof endpoint>();
  const backend = { ready: pending.promise, endpoint: () => endpoint } as DesktopBackend;
  const owners = new Map([[1, 'code'], [2, 'other'], [3, 'code']]);
  const calls: string[] = [];
  const restored = restoreBackendClaims(backend, url, owners, async (method, path) => {
    calls.push(method + ' ' + path);
    if (method === 'POST') owners.delete(3);
    else owners.delete(2);
  });
  assert.deepEqual(calls, []);
  pending.resolve(endpoint);
  await restored;
  assert.deepEqual(calls, ['POST code', 'POST other', 'POST code', 'DELETE code', 'DELETE other']);
});

test('a changed origin, failed claim or second exit cannot reopen renderer access', async () => {
  let alive = true;
  const backend = { ready: Promise.resolve(endpoint), endpoint: () => alive ? endpoint : undefined } as DesktopBackend;
  const owners = new Map([[1, 'code']]);
  await assert.rejects(restoreBackendClaims(backend, 'http://127.0.0.1:9473/', owners,
    async () => assert.fail('must not claim against the wrong listener')), /origin/);
  await assert.rejects(restoreBackendClaims(backend, url, owners, async () => { throw new Error('claim failed'); }), /claim failed/);
  await assert.rejects(restoreBackendClaims(backend, url, owners, async () => { alive = false; }), /stopped/);
});

test('a flapping backend gets three automatic restarts in a rolling ten minutes', () => {
  const attempts: number[] = [];
  for (const now of [0, 10, 20]) assert.equal(allowBackendRestart(attempts, now), true);
  assert.equal(allowBackendRestart(attempts, 600_000), false);
  assert.equal(allowBackendRestart(attempts, 600_001), true);
  assert.equal(allowBackendRestart(attempts, 600_002), false);
});
