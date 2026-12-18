/** Folder endpoints: what they return, who may call them, and who hears about a change. */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { ensureMinnowLayout, resetMinnowHomeCache } from '../../server/config/home.js';
import { setRequestIngress } from '../../server/network/ingress.js';
import { runWithViewWorkspace } from '../../server/runtime/path-access.js';
import { handleWorkspaceRequest } from '../../server/workspace/middleware.js';

const previousHome = process.env.MINNOW_HOME;
let base, web, api, server, origin;
let auth = { kind: 'host' };
let ingress = 'loopback';

const call = async (method, pathname, body) => {
  const response = await fetch(`${origin}${pathname}`, { method, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: response.status, body: await response.json() };
};

before(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-folders-api-')));
  process.env.MINNOW_HOME = path.join(base, 'home');
  resetMinnowHomeCache();
  await ensureMinnowLayout();
  web = path.join(base, 'web'); api = path.join(base, 'api');
  await fs.mkdir(web); await fs.mkdir(api);
  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    req.minnowAuth = auth;
    setRequestIngress(req, ingress);
    void runWithViewWorkspace(web, () => handleWorkspaceRequest(req, res, url.pathname, url.searchParams));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  if (previousHome === undefined) delete process.env.MINNOW_HOME; else process.env.MINNOW_HOME = previousHome;
  resetMinnowHomeCache();
  await fs.rm(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('/api/workspace/folders', () => {
  test('adds, renames and removes, and tells open windows', async () => {
    const events = await fetch(`${origin}/api/workspace/events`);
    const reader = events.body.getReader();
    await reader.read();
    const added = await call('POST', '/api/workspace/folders', { path: api });
    assert.equal(added.status, 200);
    assert.deepEqual(added.body.folders.map(({ id, name, isMain, exists }) => [id, name, isMain, exists]), [['.', 'web', true, true], ['api', 'api', false, true]]);
    const { value } = await reader.read();
    assert.deepEqual(JSON.parse(Buffer.from(value).toString().replace('data: ', '')), { workspace: web });
    await reader.cancel();

    assert.equal((await call('PATCH', '/api/workspace/folders', { id: 'api', name: 'Backend' })).body.folder.name, 'Backend');
    assert.equal((await call('PUT', '/api/workspace/name', { name: 'Shop' })).body.name, 'Shop');
    const info = (await call('GET', '/api/workspace')).body;
    assert.equal(info.label, 'Shop');
    assert.equal(info.path, web);
    assert.deepEqual(info.folders.map((folder) => folder.name), ['web', 'Backend']);
    assert.equal((await call('DELETE', '/api/workspace/folders', { id: 'api' })).body.folders.length, 1);
    assert.equal((await call('DELETE', '/api/workspace/folders', { id: 'api' })).status, 404);
    await call('PUT', '/api/workspace/name', { name: '' });
  });

  test('says why a folder is refused', async () => {
    const refused = await call('POST', '/api/workspace/folders', { path: base });
    assert.equal(refused.status, 409);
    assert.ok(refused.body.code && refused.body.error);
    assert.equal((await call('POST', '/api/workspace/folders/check', { path: path.join(api, '.'), others: [api] })).body.code, 'already-added');
    assert.equal((await call('POST', '/api/workspace/folders/check', { path: api })).body.path, api);
    assert.equal((await call('GET', '/api/workspace/folders')).body.folders.length, 1, 'checking saves nothing');
  });

  test('only a person at the computer can change the list', async () => {
    try {
      for (const [kind, door] of [['device', 'loopback'], ['host', 'lan']]) {
        auth = { kind }; ingress = door;
        for (const [method, pathname, body] of [['POST', '/api/workspace/folders', { path: api }], ['PUT', '/api/workspace/name', { name: 'x' }],
          ['DELETE', '/api/workspace/folders', { id: 'api' }]]) assert.equal((await call(method, pathname, body)).status, 403);
        assert.equal((await call('GET', '/api/workspace/folders')).status, 200);
      }
    } finally { auth = { kind: 'host' }; ingress = 'loopback'; }
  });
});

describe('dev servers across folders', () => {
  const start = (name) => ({ name, command: 'node server.js', port: 4100 });

  test('are one list, and each id reaches its own folder', async () => {
    await call('POST', '/api/workspace/folders', { path: api });
    assert.equal((await call('POST', '/api/workspace/dev-servers', start('site'))).status, 201);
    const created = await call('POST', '/api/workspace/dev-servers', { ...start('backend'), folder: 'api' });
    assert.match(created.body.server.id, /@api$/);
    const { servers } = (await call('GET', '/api/workspace/dev-servers')).body;
    assert.deepEqual(servers.map((row) => [row.name, row.folder?.name ?? null]), [['site', null], ['backend', 'Backend']]);

    const route = `/api/workspace/dev-servers/${encodeURIComponent(created.body.server.id)}`;
    const renamed = await call('PUT', route, { name: 'backend 2' });
    assert.deepEqual([renamed.body.server.id, renamed.body.server.name], [created.body.server.id, 'backend 2']);
    assert.equal((await call('POST', '/api/workspace/dev-servers', { ...start('x'), folder: 'nope' })).status, 400);

    // Leaving the workspace takes its servers along, and bringing it back returns them.
    await call('DELETE', '/api/workspace/folders', { id: 'api' });
    assert.deepEqual((await call('GET', '/api/workspace/dev-servers')).body.servers.map((row) => row.name), ['site']);
    assert.equal((await call('DELETE', route)).status, 400);
    await call('POST', '/api/workspace/folders', { path: api });
    assert.equal((await call('GET', '/api/workspace/dev-servers')).body.servers.length, 2);
    assert.equal((await call('DELETE', route)).status, 200);
    await call('DELETE', '/api/workspace/folders', { id: 'api' });
  });
});

describe('suggesting a folder from a path', () => {
  test('names the repository around it, even for a file that is not there yet', async () => {
    const other = path.join(base, 'other');
    await fs.mkdir(path.join(other, '.git'), { recursive: true });
    await fs.mkdir(path.join(other, 'src'));
    const found = await call('POST', '/api/workspace/folders/check', { path: path.join(other, 'src', 'new', 'a.ts'), enclosing: true });
    assert.deepEqual([found.status, found.body.path], [200, other]);
    assert.equal((await call('POST', '/api/workspace/folders/check', { path: path.join(web, 'a.ts'), enclosing: true })).status, 409);
    assert.equal((await call('POST', '/api/workspace/folders/check', { path: path.join(os.homedir(), 'a.ts'), enclosing: true })).status, 409);
  });
});
