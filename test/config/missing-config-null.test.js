/**
 * A config file that has not been written yet is an ordinary empty answer
 * (200 with `null`), not a 404 that every fresh install logs in devtools.
 */
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { closeSessionsDb } from '../../server/config/sessions-db.js';
import { createConfigTestServer, httpRequest, rmTestHome, setTestHome } from './test-helpers.js';

const previousHome = process.env.MINNOW_HOME;
let homeDir;
let server;
let baseUrl;

before(async () => {
  homeDir = setTestHome(process.env, 'minnow-missing-config');
  server = createConfigTestServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => server.close(resolve));
  closeSessionsDb();
  await rmTestHome(homeDir);
  if (previousHome === undefined) delete process.env.MINNOW_HOME;
  else process.env.MINNOW_HOME = previousHome;
});

test('an allowed config file that does not exist yet reads as null', async () => {
  const res = await httpRequest(baseUrl, 'GET', '/api/config/file?key=onboarding.json');
  assert.equal(res.status, 200);
  assert.equal(res.text, 'null');
});

test('issues read as null until the first save, then as the saved board', async () => {
  const empty = await httpRequest(baseUrl, 'GET', '/api/config/issues');
  assert.equal(empty.status, 200);
  assert.equal(empty.text, 'null');
  const saved = await httpRequest(baseUrl, 'PUT', '/api/config/issues', { version: 1, issues: [], nextId: 1 });
  assert.equal(saved.status, 200);
  const read = await httpRequest(baseUrl, 'GET', '/api/config/issues');
  assert.equal(read.status, 200);
  assert.equal(typeof read.json, 'object');
  assert.notEqual(read.json, null);
});

test('an invalid key is still refused', async () => {
  const res = await httpRequest(baseUrl, 'GET', '/api/config/file?key=..%2Fsecret.json');
  assert.equal(res.status, 400);
});
