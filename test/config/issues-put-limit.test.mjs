/**
 * PUT /api/config/issues has an explicit body cap.
 *
 * Before the cap the route buffered any body it was sent. Saves now send only
 * the changed cards, so the cap is headroom; what matters is that an
 * oversized body is refused with a JSON 413 the client can name, and that it
 * leaves the stored board alone.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

const previousHome = process.env.MINNOW_HOME;
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'minnow-issues-put-limit-'));
process.env.MINNOW_HOME = home;

const { createConfigTestServer, httpRequest } = await import('./test-helpers.js');

let server;
let baseUrl;

before(async () => {
  server = createConfigTestServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  if (previousHome === undefined) delete process.env.MINNOW_HOME;
  else process.env.MINNOW_HOME = previousHome;
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const card = (id, title, description = '') => ({
  id, title, description, type: 'task', status: 'todo', priority: 'none', labels: [],
  workspacePath: '', createdAt: 1, updatedAt: 1,
});

test('a body over 64 MB is a JSON 413 that leaves the board alone, and 12 MB still saves', async () => {
  const seeded = await httpRequest(baseUrl, 'PUT', '/api/config/issues', {
    version: 2, nextId: 2, workspaces: {}, issues: [card('ISS-1', 'Keep me')],
  });
  assert.equal(seeded.status, 200);

  const res = await httpRequest(baseUrl, 'PUT', '/api/config/issues', {
    state: { version: 2, nextId: 1, workspaces: {}, issues: [] },
    base: null,
    padding: 'x'.repeat(64 * 1024 * 1024 + 1),
  });
  assert.equal(res.status, 413);
  assert.match(String(res.json?.error), /exceeds 64 MB/);

  const stored = await httpRequest(baseUrl, 'GET', '/api/config/issues');
  assert.deepEqual(stored.json.issues.map((issue) => issue.title), ['Keep me']);

  // The cap is not the 8 MB default other routes use: a 12 MB save still lands.
  const issues = Array.from({ length: 1200 }, (_, i) => card(`BIG-${i + 1}`, `Issue ${i + 1}`, 'x'.repeat(10_000)));
  const state = { version: 2, nextId: 2, workspaces: {}, issues };
  const large = await httpRequest(baseUrl, 'PUT', '/api/config/issues', { state, base: null });
  assert.equal(large.status, 200);
  // The new cards land beside the one already stored.
  assert.equal(large.json.data.issues.length, 1201);
});
