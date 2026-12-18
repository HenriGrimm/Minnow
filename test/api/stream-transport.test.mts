import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { WebSocket as NodeWebSocket } from 'ws';
import { attachStreamWebSocketServer } from '../../server/runtime/stream-ws.js';
import { createAuthMiddleware } from '../../server/runtime/auth-middleware.js';
import { getSessionToken, resetSessionTokenCache } from '../../server/runtime/session-token.js';
import { resetMinnowHomeCache } from '../../server/config/home.js';
import { rpcFetch, streamFetch } from '../../src/api/stream-fetch.ts';
import { StreamEventSource } from '../../src/api/stream-event-source.ts';
import { handleGenerationsRequest } from '../../server/generations/routes.js';
import { createGenerationState, appendChunk, markComplete, deleteGenerationsForProviderShutdown } from '../../server/generations/store.js';

const previousHome = process.env.MINNOW_HOME;
const home = await mkdtemp(path.join(os.tmpdir(), 'minnow-stream-test-'));
process.env.MINNOW_HOME = home;
resetMinnowHomeCache(); resetSessionTokenCache();
const token = getSessionToken();
const auth = createAuthMiddleware();
const active = new Set<http.ServerResponse>();
const heldRpcs = new Set<http.ServerResponse>();
let lastId = '';
let connections = 0;
const server = http.createServer((req, res) => auth(req, res, async () => {
  if (req.url?.startsWith('/api/generations/')) {
    await handleGenerationsRequest(req, res, req.url.split('?')[0]);
    return;
  }
  if (req.url === '/api/ping') { res.end('pong'); return; }
  if (req.url === '/api/missing') { res.writeHead(404); res.end('missing'); return; }
  if (req.url === '/api/no-content') { res.writeHead(204); res.end(); return; }
  if (req.method === 'POST') {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (body.hold) { heldRpcs.add(res); res.once('close', () => heldRpcs.delete(res)); return; }
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ path: req.url, echo: body, contentType: req.headers['content-type'] }));
    return;
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  active.add(res);
  res.once('close', () => active.delete(res));
  if (req.url === '/api/reconnect') {
    lastId = String(req.headers['last-event-id'] ?? '');
    res.end('id: 42\nretry: 250\ndata: replay\n\n'); return;
  }
  if (req.url === '/api/utf8') {
    const data = Buffer.from('event: custom\r\ndata: hé🐟\r\ndata: second\r\nid: 9\r\n\r\n');
    for (const byte of data) res.write(Buffer.from([byte]));
    return;
  }
  res.write(`data: ${req.headers['x-minnow-workspace'] || 'ready'}\n\n`);
}));
const wss = attachStreamWebSocketServer(server);
wss.on('connection', () => { connections += 1; });
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${(server.address() as any).port}`;
const originalWindow = globalThis.window;
const originalWs = globalThis.WebSocket;
Object.assign(globalThis, {
  window: { location: { href: base, origin: base }, __MINNOW_SESSION_TOKEN__: token },
  WebSocket: NodeWebSocket,
});

async function until(predicate: () => boolean) {
  const deadline = Date.now() + 3000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('Condition timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

after(async () => {
  deleteGenerationsForProviderShutdown();
  for (const ws of wss.clients) ws.terminate();
  for (const res of active) res.destroy();
  for (const res of heldRpcs) res.destroy();
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  Object.assign(globalThis, { window: originalWindow, WebSocket: originalWs });
  if (previousHome === undefined) delete process.env.MINNOW_HOME;
  else process.env.MINNOW_HOME = previousHome;
  resetMinnowHomeCache(); resetSessionTokenCache();
  await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('a slow browser receives a full 9 MiB generation replay and its terminal event through the tunnel', async () => {
  const state = createGenerationState({ providerId: 'mtplx-local', body: {} });
  const payload = Buffer.alloc(9 * 1024 * 1024, 97);
  appendChunk(state, payload);
  markComplete(state);
  const response = await streamFetch(`/api/generations/${state.id}/stream`);
  const reader = response.body!.getReader();
  const chunks: Buffer[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(Buffer.from(value));
      await new Promise((resolve) => setTimeout(resolve, 2));
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  const received = Buffer.concat(chunks);
  assert.equal(received.subarray(0, payload.length).compare(payload), 0);
  assert.equal(received.subarray(payload.length).toString(), '\n\nevent: end\ndata: {"status":"complete"}\n\n');
});

test('32 simultaneous streams share one socket; HTTP RPC and channel cancellation stay independent', async () => {
  const responses = await Promise.all(Array.from({ length: 32 }, (_, index) =>
    streamFetch(`/api/live?workspace=project-${index}`)));
  const readers = responses.map((response) => response.body!.getReader());
  const chunks = await Promise.all(readers.map((reader) => reader.read()));
  chunks.forEach((chunk, index) => assert.equal(new TextDecoder().decode(chunk.value), `data: project-${index}\n\n`));
  assert.equal(connections, 1);
  assert.equal(active.size, 32);
  const ping = await fetch(`${base}/api/ping`, { headers: { 'X-Minnow-Token': token }, signal: AbortSignal.timeout(1000) });
  assert.equal(await ping.text(), 'pong');
  await readers[0].cancel();
  await until(() => active.size === 31);
  await Promise.all(readers.slice(1).map((reader) => reader.cancel()));
  await until(() => active.size === 0);
});

test('HTTP errors retain status/body and abort releases only its subscription', async () => {
  const missing = await streamFetch('/api/missing');
  assert.equal(missing.status, 404);
  assert.equal(await missing.text(), 'missing');
  const controller = new AbortController();
  const response = await streamFetch('/api/live', { signal: controller.signal });
  const reader = response.body!.getReader();
  await reader.read();
  controller.abort();
  await assert.rejects(reader.read(), { name: 'AbortError' });
  await until(() => active.size === 0);
});

test('EventSource shares the socket with other active streams', async () => {
  const controllers = Array.from({ length: 12 }, () => new AbortController());
  await Promise.all(controllers.map(controller => streamFetch('/api/live', { signal: controller.signal })));
  let notifications = 0;
  const source = new StreamEventSource('/api/live');
  source.onmessage = () => { notifications++; };
  try {
    await until(() => notifications > 0 && active.size === 13);
    assert.equal(connections, 1);
    const ping = await fetch(`${base}/api/ping`, { headers: { 'X-Minnow-Token': token }, signal: AbortSignal.timeout(1000) });
    assert.equal(await ping.text(), 'pong');
  } finally { source.close(); controllers.forEach(controller => controller.abort()); }
  await until(() => active.size === 0);
});

test('EventSource parses fragmented Unicode, named events, multiline data and ids', async () => {
  const source = new StreamEventSource('/api/utf8');
  const [event] = await once(source, 'custom') as [MessageEvent];
  assert.equal(event.data, 'hé🐟\nsecond');
  assert.equal(event.lastEventId, '9');
  source.close();
  await until(() => active.size === 0);
});

test('EventSource reconnect sends Last-Event-ID and close stops reconnection', async () => {
  const source = new StreamEventSource('/api/reconnect');
  let messages = 0;
  source.onmessage = () => { messages += 1; if (messages === 2) source.close(); };
  await until(() => messages === 2);
  assert.equal(lastId, '42');
  await new Promise((resolve) => setTimeout(resolve, 350));
  assert.equal(messages, 2);
});

test('204 stops EventSource permanently', async () => {
  const source = new StreamEventSource('/api/no-content');
  await until(() => source.readyState === source.CLOSED);
});

test('socket loss fails readers promptly and the next subscription reconnects', async () => {
  const response = await streamFetch('/api/live');
  const reader = response.body!.getReader();
  await reader.read();
  const pending = assert.rejects(reader.read(), /connection interrupted/);
  for (const ws of wss.clients) ws.terminate();
  await pending;
  const next = await streamFetch('/api/live');
  await next.body!.cancel();
  assert.equal(connections, 2);
  await until(() => active.size === 0);
});

test('upgrade rejects invalid credentials and cross-origin requests', async () => {
  for (const options of [{ token: 'bad', origin: base }, { token, origin: 'https://evil.example' }]) {
    const ws = new NodeWebSocket(`${base.replace('http:', 'ws:')}/api/streams/ws?token=${options.token}`, { origin: options.origin });
    await assert.rejects(once(ws, 'open'), /Unexpected server response: (401|403)/);
  }
});

test('a paused channel receives no further bytes until it grants read credit', async () => {
  const ws = new NodeWebSocket(`${base.replace('http:', 'ws:')}/api/streams/ws?token=${token}`);
  await once(ws, 'open');
  const data: string[] = [];
  ws.on('message', (raw) => {
    const message = JSON.parse(String(raw));
    if (message.type === 'data') data.push(Buffer.from(message.data, 'base64').toString());
  });
  ws.send(JSON.stringify({ id: 'slow', type: 'open', path: '/api/live' }));
  await until(() => data.length === 1);
  for (const response of active) response.write('data: second\n\n');
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(data.length, 1);
  ws.send(JSON.stringify({ id: 'slow', type: 'pull' }));
  await until(() => data.length === 2);
  assert.equal(data[1], 'data: second\n\n');
  ws.close();
  await until(() => active.size === 0);
});

test('cancelling before headers releases the pending request', async () => {
  const controller = new AbortController();
  const pending = streamFetch('/api/live', { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(active.size, 0);
});

test('long tool calls ride the shared socket and cannot starve a chat lease renewal', async () => {
  const before = connections;
  const controllers = Array.from({ length: 8 }, () => new AbortController());
  const tools = controllers.map((controller, index) =>
    rpcFetch('/api/tools', JSON.stringify({ name: 'execute_command', hold: true, index }), { signal: controller.signal })
      .catch(() => 'aborted'));
  await until(() => heldRpcs.size === 8);
  const renewal = await rpcFetch('/api/chat-turns', JSON.stringify({ action: 'renew', chatId: 'c1' }),
    { signal: AbortSignal.timeout(1000) });
  assert.equal(renewal.status, 200);
  assert.deepEqual(await renewal.json(), { path: '/api/chat-turns', echo: { action: 'renew', chatId: 'c1' }, contentType: 'application/json' });
  assert.equal(connections, before, 'tool calls and renewals share the existing socket');
  controllers[0].abort();
  assert.equal(await tools[0], 'aborted');
  await until(() => heldRpcs.size === 7);
  for (const res of heldRpcs) res.end(JSON.stringify({ result: 'ok' }));
  const settled = await Promise.all(tools.slice(1));
  for (const response of settled) assert.deepEqual(await (response as Response).json(), { result: 'ok' });
});

test('the tunnel refuses POST to routes outside the RPC allowlist', async () => {
  const ws = new NodeWebSocket(`${base.replace('http:', 'ws:')}/api/streams/ws?token=${token}`);
  await once(ws, 'open');
  const [raw] = await (ws.send(JSON.stringify({ id: 'x', type: 'open', path: '/api/settings', method: 'POST', body: '{}' })),
    once(ws, 'message'));
  assert.deepEqual(JSON.parse(String(raw)), { id: 'x', type: 'error', error: 'Invalid stream method' });
  ws.close();
});

test('an oversized tool body falls back to HTTP instead of exceeding the frame limit', async () => {
  const original = globalThis.fetch;
  let httpPath = '';
  globalThis.fetch = (async (input: RequestInfo | URL) => { httpPath = String(input); return new Response('{}'); }) as typeof fetch;
  try {
    await rpcFetch('/api/tools', JSON.stringify({ name: 'save_file', args: { content: 'x'.repeat(900 * 1024) } }));
  } finally { globalThis.fetch = original; }
  assert.equal(httpPath, '/api/tools');
});

test('pausing ordered delivery holds even buffered events while another socket channel advances', async () => {
  const paused = new StreamEventSource('/api/live');
  const other = new StreamEventSource('/api/live');
  const seen: string[] = [];
  let resume!: () => void;
  const held = new Promise<void>(resolve => { resume = resolve; });
  let advanced = false;
  paused.onmessage = event => {
    seen.push(event.data);
    if (seen.length === 1) paused.pauseUntil = held;
  };
  other.onmessage = event => { if (event.data === 'second') advanced = true; };
  try {
    await until(() => seen.length === 1 && active.size === 2);
    for (const res of active) res.write('data: first\n\ndata: second\n\n');
    await until(() => advanced);
    assert.equal(seen.length, 1);
    resume();
    await until(() => seen.includes('second'));
    assert.deepEqual(seen.slice(-2), ['first', 'second']);
  } finally { resume(); paused.close(); other.close(); }
  await until(() => active.size === 0);
});
