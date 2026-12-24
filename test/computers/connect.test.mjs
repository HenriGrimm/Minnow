/** Two real Minnow processes: pair, view, follow chats, lose the connection, remove. */

import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { after, before, describe, test } from 'node:test';
import { WebSocket } from 'ws';
import { peekProductionChatRuntime } from '../../server/chats/runtime.js';
import { getSessionToken } from '../../server/runtime/session-token.js';
import { computerJson, forgetRoute, resolveRoute } from '../../server/computers/client.js';
import { inspectComputer, parseConnectInput } from '../../server/computers/connect.js';
import { getComputerId } from '../../server/computers/identity.js';
import { getLink, updateLink } from '../../server/computers/store.js';
import { closeSessionsDb } from '../../server/config/sessions-db.js';
import { configureRemoteIngress, setLanEnabled, shutdownRemoteIngress } from '../../server/remote/ingress-manager.js';
import { createTestApp, freePort, rawRequest, useScratchHome } from '../remote/helpers.mjs';
import { startOtherComputer, until, useChatRuntime } from './helpers.mjs';

describe('connecting two computers', () => {
  let app, scratch, other, server, port, computerId;

  const local = async (method, pathname, body, headers = {}) => {
    const response = await rawRequest(port, { method, path: pathname, body, headers: { Host: `localhost:${port}`, 'X-Minnow-Token': getSessionToken(), ...headers } });
    return { status: response.status, body: JSON.parse(response.text) };
  };
  const list = async () => (await local('GET', '/api/computers')).body.computers;

  before(async () => {
    process.env.MINNOW_COMPUTER_VIEW_PORT = String(await freePort());
    [scratch, other] = [await useScratchHome('minnow-this'), await startOtherComputer()];
    useChatRuntime();
    app = await createTestApp(scratch.home);
    server = http.createServer(app);
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
  });
  after(async () => {
    await (await peekProductionChatRuntime())?.dispose();
    await shutdownRemoteIngress();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    await other.stop();
    closeSessionsDb();
    delete process.env.MINNOW_COMPUTER_VIEW_PORT;
    await scratch.cleanup();
  });

  test('reads links and typed addresses', () => {
    assert.deepEqual(parseConnectInput('192.168.1.20'), { address: { kind: 'lan', url: 'http://192.168.1.20:9480/' }, ticket: null });
    assert.deepEqual(parseConnectInput(' studio.local:9500 ').address, { kind: 'lan', url: 'http://studio.local:9500/' });
    const ticket = 'a'.repeat(22);
    assert.deepEqual(parseConnectInput(`https://pc.tail.ts.net/connect#t=${ticket}`), { address: { kind: 'anywhere', url: 'https://pc.tail.ts.net/' }, ticket });
    for (const wrong of ['', 'https://user:pass@host/', 'http://']) assert.throws(() => parseConnectInput(wrong));
  });

  test('shows who answers, then adds it with a code', async () => {
    const { code } = await other.call('session');
    const seen = await local('POST', '/api/computers/inspect', { input: `127.0.0.1:${other.port}` });
    assert.equal(seen.status, 200, JSON.stringify(seen.body));
    assert.equal(seen.body.needsCode, true);
    assert.equal(seen.body.known, false);
    const mismatch = await local('POST', '/api/computers', { input: `127.0.0.1:${other.port}`, code: '12', expectedId: seen.body.id });
    assert.equal(mismatch.status, 400);
    const added = await local('POST', '/api/computers', { input: `127.0.0.1:${other.port}`, code, expectedId: seen.body.id });
    assert.equal(added.status, 201, JSON.stringify(added.body));
    computerId = added.body.computer.id;
    assert.equal(computerId, seen.body.id);
    assert.equal('token' in added.body.computer, false);
    const saved = await fs.readFile(path.join(scratch.home, 'computers', 'links.json'), 'utf8');
    assert.equal(saved.includes((await getLink(computerId)).token), false, 'the sign-in is encrypted on disk');
  });

  test('connecting again replaces the old sign-in instead of adding a second row', async () => {
    const before = (await getLink(computerId)).token;
    const added = await local('POST', '/api/computers', { input: await other.connectLink(), expectedId: computerId });
    assert.equal(added.status, 201, JSON.stringify(added.body));
    const devices = await other.call('devices');
    assert.equal(devices.length, 1);
    assert.equal(devices[0].credentials.length, 1);
    assert.equal(devices[0].kind, 'computer');
    const stale = await fetch(`${other.origin}/api/echo`, { headers: { 'X-Minnow-Token': before } });
    assert.equal(stale.status, 401);
  });

  test('a claim made for a different computer is undone', async () => {
    const refused = await local('POST', '/api/computers', { input: await other.connectLink(), expectedId: 'f'.repeat(24) });
    assert.equal(refused.status, 400);
    // The refused claim signed this computer out there, so connect once more.
    assert.equal((await local('POST', '/api/computers', { input: await other.connectLink(), expectedId: computerId })).status, 201);
  });

  test('never sends the sign-in to a different machine at a known address', async () => {
    const seen = [];
    const impostor = http.createServer((req, res) => {
      seen.push(req.headers['x-minnow-token']);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ proof: '0'.repeat(64) }));
    });
    await new Promise(resolve => impostor.listen(0, '127.0.0.1', resolve));
    const good = await getLink(computerId);
    await updateLink(computerId, link => ({ ...link, addresses: [{ kind: 'lan', url: `http://127.0.0.1:${impostor.address().port}/` }] }));
    await assert.rejects(resolveRoute(computerId, { fresh: true }), { code: 'unreachable' });
    await updateLink(computerId, () => good);
    impostor.closeAllConnections();
    await new Promise(resolve => impostor.close(resolve));
    assert.deepEqual(seen, [undefined]);
    await resolveRoute(computerId, { fresh: true });
  });

  test('the view needs its own link and shows the other computer', async () => {
    const { body } = await local('POST', `/api/computers/${computerId}/open`, { launch: { workspace: '/work', draft: 'Fix the login page' } });
    const target = new URL(body.url);
    assert.equal(target.hostname, `${computerId}.minnow.localhost`);
    const view = (pathname, headers = {}, options = {}) => rawRequest(Number(target.port), { path: pathname, headers: { Host: target.host, ...headers }, ...options });

    const locked = await view('/api/echo');
    assert.deepEqual([locked.status, locked.headers['x-minnow-auth']], [401, 'required']);
    const opened = await view(target.pathname + target.search);
    assert.equal(opened.status, 303);
    const cookie = opened.headers['set-cookie'][0].split(';')[0];
    assert.match(opened.headers['set-cookie'][0], /HttpOnly/);
    assert.equal((await view(target.pathname + target.search)).status, 403, 'the link works once');

    const launch = /^\/#\/computer-launch\?k=(.+)$/.exec(opened.headers.location)[1];
    assert.equal((await view(`/__minnow/launch/${launch}`, { Cookie: cookie })).json().draft, 'Fix the login page');
    assert.equal((await view(`/__minnow/launch/${launch}`, { Cookie: cookie })).status, 404);

    const echo = await view('/api/echo', { Cookie: cookie });
    assert.equal(echo.status, 200);
    assert.equal(echo.json().auth.kind, 'device');
    assert.equal(echo.headers['set-cookie'], undefined);
    const page = await view('/', { Cookie: cookie, Accept: 'text/html' });
    assert.match(page.text, /app/);

    const foreign = [{ Origin: 'http://evil.example' }, { 'Sec-Fetch-Site': 'cross-site' }, { Origin: `http://localhost:${port}` }];
    for (const headers of foreign) assert.equal((await view('/api/echo', { Cookie: cookie, ...headers })).status, 403);
    assert.equal((await view('/api/echo', { Cookie: cookie }, { method: 'POST', body: {} })).status, 403, 'a write must name its origin');

    const socketUrl = `ws://127.0.0.1:${target.port}/api/streams/ws`;
    const connect = headers => new Promise(resolve => {
      const socket = new WebSocket(socketUrl, { headers: { Host: target.host, ...headers } });
      socket.once('open', () => { socket.close(); resolve('open'); });
      socket.once('unexpected-response', (_req, res) => { res.resume(); resolve(res.statusCode); });
      socket.once('error', error => resolve(error.message));
    });
    assert.equal(await connect({ Cookie: cookie, Origin: target.origin }), 'open');
    assert.equal(await connect({ Cookie: cookie, Origin: 'http://evil.example' }), 403);
    assert.equal(await connect({ Origin: target.origin }), 403);
  });

  test('a page opened while the computer is offline keeps trying and still opens the chat', async t => {
    const good = await getLink(computerId);
    await updateLink(computerId, link => ({ ...link, addresses: [{ kind: 'lan', url: 'http://127.0.0.1:1/' }] }));
    forgetRoute(computerId);
    const target = new URL((await local('POST', `/api/computers/${computerId}/open`, { launch: { chatId: 'chat-x' } })).body.url);
    const view = (pathname, headers) => rawRequest(Number(target.port), { path: pathname, headers: { Host: target.host, ...headers } });
    const opened = await view(target.pathname + target.search);
    const headers = { Cookie: opened.headers['set-cookie'][0].split(';')[0], Accept: 'text/html', 'Sec-Fetch-Mode': 'navigate' };
    const problem = await view('/', headers);
    assert.equal(problem.status, 502);
    assert.match(problem.text, /This page keeps trying/);
    assert.match(problem.text, /location\.reload\(\)/);
    assert.doesNotMatch(problem.text, /http-equiv="refresh"/, 'browsers do not reload an address with a fragment that way');

    await updateLink(computerId, () => good);
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() + 10 * 60_000 });
    const launch = await view(`/__minnow/launch/${opened.headers.location.split('k=')[1]}`, headers);
    t.mock.timers.reset();
    assert.equal(launch.json().chatId, 'chat-x');
    await resolveRoute(computerId, { fresh: true });
  });

  test('lists its chats with what needs attention, and keeps them when it goes offline', async () => {
    const chat = (id, name, extra = {}) => other.call('sql', {
      sql: 'INSERT INTO chats (id,name,workspace_path,message_count,last_message_at,unread,meta_json) VALUES (?,?,?,?,?,?,?)',
      values: [id, name, extra.path ?? '/work/shop', 2, extra.at ?? 1000, extra.unread ?? 0, JSON.stringify(extra.meta ?? {})],
    });
    await chat('chat-a', 'Asks a question', { at: 3000 });
    await chat('chat-b', 'Finished', { at: 2000, unread: 1 });
    await chat('chat-c', 'Archived', { at: 5000, meta: { archivedAt: 1 } });
    await chat('chat-d', 'Automation', { at: 5000, meta: { automation: { jobId: 'j', runId: 'r' } } });
    await other.call('sql', { sql: "INSERT INTO chat_requests (request_id,chat_id,execution_id,state,payload_json,updated_at) VALUES ('r1','chat-a','e1','pending','{}',1)" });

    const online = await until(async () => { const [row] = await list(); return row.chats.length === 2 && row; }, 'the chats');
    assert.equal(online.state, 'online');
    assert.deepEqual(online.chats.map(row => [row.id, row.status, row.project]), [['chat-a', 'needs_you', 'shop'], ['chat-b', 'finished', 'shop']]);

    const { body: { revision } } = await local('GET', '/api/computers');
    const waiting = local('GET', `/api/computers?since=${revision}&wait=20000`);
    await other.call('sql', { sql: "UPDATE chat_requests SET state='settled'" });
    assert.equal((await waiting).body.computers[0].chats[0].status, 'idle', 'a change arrives without asking again');

    await other.call('lan', { on: false });
    const offline = await until(async () => { const [row] = await list(); return row.state === 'offline' && row; }, 'offline', 45_000);
    assert.equal(offline.chats.length, 2);
    await other.call('lan', { on: true });
    await local('POST', `/api/computers/${computerId}/retry`, {});
    await until(async () => (await list())[0].state === 'online', 'online again', 40_000);
  });

  test('opens the matching project, or clones it there', async () => {
    const source = path.join(scratch.home, 'work', 'shop'), parent = path.join(other.home, 'Projects');
    await fs.mkdir(source, { recursive: true });
    await fs.mkdir(parent, { recursive: true });
    execFileSync('git', ['init', '-q', source]);
    const none = await local('POST', `/api/computers/${computerId}/clone`, { workspace: source });
    assert.equal(none.status, 409);
    execFileSync('git', ['-C', source, 'remote', 'add', 'origin', 'https://someone:secret@git.example.com/team/shop.git']);
    const existing = path.join(parent, 'my-shop');
    execFileSync('git', ['init', '-q', existing]);
    execFileSync('git', ['-C', existing, 'remote', 'add', 'origin', 'git@git.example.com:team/shop.git']);
    await other.call('project', { path: existing });
    const found = await local('POST', `/api/computers/${computerId}/clone`, { workspace: source });
    assert.equal(found.status, 200, JSON.stringify(found.body));
    assert.equal(found.body.project.path, existing);
  });

  test('the other computer can be given the way back', async () => {
    assert.equal((await local('POST', `/api/computers/${computerId}/way-back`, {})).status, 409, 'this computer cannot be reached yet');
    process.env.MINNOW_LAN_PORT = String(await freePort());
    configureRemoteIngress({ requestHandler: app });
    if ((await setLanEnabled(true)).lan.urls.length) {
      const given = await local('POST', `/api/computers/${computerId}/way-back`, {});
      assert.equal(given.status, 200, JSON.stringify(given.body));
      const [back] = await other.call('links');
      assert.equal(back.id, getComputerId());
    }
    await setLanEnabled(false);
    delete process.env.MINNOW_LAN_PORT;
    const token = (await getLink(computerId)).token;
    const denied = await fetch(`${other.origin}/api/computers`, { headers: { 'X-Minnow-Token': token } });
    assert.equal(denied.status, 403, 'a connected computer cannot see the other computer’s own list');
  });

  test('one Lead is shared between two processes, and only the person at this computer can change it', async () => {
    const token = (await getLink(computerId)).token;
    const asDevice = (pathname, method = 'GET', body) => fetch(`${other.origin}${pathname}`, { method,
      headers: { 'X-Minnow-Token': token, 'Content-Type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) });
    const seen = await asDevice('/api/computers/leads');
    assert.equal(seen.status, 200);
    assert.deepEqual(Object.keys(await seen.json()).sort(), ['leadChats', 'leads'], 'no list of computers');
    assert.equal((await asDevice(`/api/computers/${getComputerId()}/lead`, 'POST', { on: true })).status, 403);
    assert.equal((await asDevice(`/api/computers/${computerId}/main-lead`, 'POST', { chatId: 'x', workspace: '/x' })).status, 403);

    assert.equal((await local('POST', `/api/computers/${computerId}/lead`, { on: 'yes' })).status, 400);
    const on = await local('POST', `/api/computers/${computerId}/lead`, { on: true });
    assert.equal(on.status, 200, JSON.stringify(on.body));
    await until(async () => (await local('GET', '/api/computers')).body.shares.some(share => share.on && share.online), 'the other process to answer');
    assert.equal((await local('POST', `/api/computers/${computerId}/lead`, { on: false })).status, 200);
  });

  test('works through the Anywhere helper, which learns about it as soon as it is on', async () => {
    const lan = await getLink(computerId);
    await list();
    await until(async () => (await list())[0].state === 'online', 'online before Anywhere');
    await other.call('anywhere', { on: true });
    const portFile = path.join(other.home, 'fake-port');
    await until(async () => (await getLink(computerId)).addresses.some(address => address.kind === 'anywhere'), 'the new address');
    const through = `http://127.0.0.1:${await fs.readFile(portFile, 'utf8')}/`;
    // The stand-in helper has no certificate, so point the link at its plain port.
    await updateLink(computerId, link => ({ ...link, addresses: [{ kind: 'lan', url: through }] }));
    await resolveRoute(computerId, { fresh: true });

    assert.equal((await computerJson(computerId, { path: '/api/echo' })).auth.kind, 'device');
    assert.ok(Array.isArray((await computerJson(computerId, { path: '/api/computers/feed?v=1' })).chats));
    const socket = token => new Promise(resolve => {
      const ws = new WebSocket(`${through.replace('http', 'ws')}api/streams/ws`, { headers: { 'X-Minnow-Token': token } });
      ws.once('open', () => { ws.close(); resolve('open'); });
      ws.once('unexpected-response', (_req, res) => { res.resume(); resolve(res.statusCode); });
      ws.once('error', error => resolve(error.message));
    });
    assert.equal(await socket(lan.token), 'open');

    const hostToken = await other.call('hostToken');
    assert.ok(hostToken);
    for (const pathname of ['/api/echo', '/api/auth/devices', `/api/echo?token=${encodeURIComponent(hostToken)}`]) {
      const refused = await fetch(new URL(pathname, through), { headers: pathname.includes('token=') ? {} : { 'X-Minnow-Token': hostToken } });
      assert.equal(refused.status, 401, 'the other computer’s own token never works from outside');
    }
    assert.equal(await socket(hostToken), 401);

    await other.call('anywhere', { on: false });
    await updateLink(computerId, () => lan);
    await resolveRoute(computerId, { fresh: true });
  });

  test('a refused sign-out is not reported as signed out', async () => {
    const good = await getLink(computerId);
    // Proves itself by passing the question on, but loses the sign-in on the way.
    const lossy = http.createServer((req, res) => {
      const { 'x-minnow-token': _lost, ...headers } = req.headers;
      req.pipe(http.request({ host: '127.0.0.1', port: other.port, method: req.method, path: req.url, headers }, reply => {
        res.writeHead(reply.statusCode, reply.headers);
        reply.pipe(res);
      }));
    });
    await new Promise(resolve => lossy.listen(0, '127.0.0.1', resolve));
    await updateLink(computerId, link => ({ ...link, addresses: [{ kind: 'lan', url: `http://127.0.0.1:${lossy.address().port}/` }] }));
    await resolveRoute(computerId, { fresh: true });
    const removed = await local('DELETE', `/api/computers/${computerId}`);
    lossy.closeAllConnections();
    await new Promise(resolve => lossy.close(resolve));
    assert.equal(removed.body.signedOut, false);
    assert.equal((await other.call('devices')).length, 1);
    await updateLink(computerId, () => good);
    await resolveRoute(computerId, { fresh: true });
  });

  test('removing it signs out there too, and tells a page that is still open', async () => {
    const target = new URL((await local('POST', `/api/computers/${computerId}/open`, {})).body.url);
    const view = (pathname, headers = {}) => rawRequest(Number(target.port), { path: pathname, headers: { Host: target.host, ...headers } });
    const cookie = (await view(target.pathname + target.search)).headers['set-cookie'][0].split(';')[0];
    assert.equal((await view('/api/echo', { Cookie: cookie })).status, 200);
    const removed = await local('DELETE', `/api/computers/${computerId}`);
    assert.deepEqual([removed.body.removed, removed.body.signedOut], [true, true]);
    const open = await view('/api/auth/session', { Cookie: cookie });
    assert.deepEqual([open.status, open.headers['x-minnow-auth']], [401, 'required'], 'the page shows that it was disconnected');
    assert.deepEqual(await other.call('devices'), []);
    assert.deepEqual(await list(), []);
    await assert.rejects(fs.access(path.join(scratch.home, 'computers', 'cache', `${computerId}.json`)));
  });

  test('says when nothing answers at an address', async () => {
    await assert.rejects(inspectComputer(`127.0.0.1:${await freePort()}`), { code: 'unreachable' });
  });
});
