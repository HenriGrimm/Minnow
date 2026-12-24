/**
 * Shows another computer's Minnow at one steady local address,
 * `http://<id>.minnow.localhost:<port>/`, whichever route reaches it. Moving
 * from Wi-Fi to Anywhere therefore never reloads the page or loses a draft, and
 * the page never holds the credential: this proxy adds it to each request.
 *
 * Every program on this computer can connect to a loopback port, so a request
 * needs the view cookie, which only a single-use link from this Minnow sets.
 */

import crypto from 'node:crypto';
import http from 'node:http';
import {
  closeTransports, ComputerError, computerRequest, forgetRoute, resolveRoute, trackTransport,
} from './client.js';
import { COMPUTER_ID_RE } from './identity.js';
import { getLink } from './store.js';

export const DEFAULT_VIEW_PORT = 9482;
const HOST_SUFFIX = '.minnow.localhost';
const COOKIE = 'minnow_view';
const KEY_TTL_MS = 60_000;
/** A page opened while the computer is offline collects its launch when the computer is back. */
const LAUNCH_TTL_MS = 12 * 60 * 60_000;
/** A page that gives up waiting this long for a first byte suggests a dead route. */
const STALLED_MS = 3_000;
const HOP_HEADERS = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade']);
/** Browser context that describes the local page, not a request to the other computer. */
const LOCAL_HEADERS = new Set(['host', 'cookie', 'origin', 'referer', 'x-minnow-token', 'x-minnow-relay']);

/** @type {Map<string, string>} computer id → this run's cookie value */
const viewSecrets = new Map();
/** @type {Map<string, { id: string, expiresAt: number, launch: ViewLaunch | null }>} */
const keys = new Map();
/** What a page should show first, held here because a draft can be longer than an address may be. */
/** @type {Map<string, { id: string, expiresAt: number, launch: ViewLaunch }>} */
const launches = new Map();
/** @typedef {{ workspace?: string, chatId?: string, draft?: string }} ViewLaunch */
/** @type {http.Server | null} */
let server = null;
let port = 0;
let starting = null;

function equal(a, b) {
  const left = Buffer.from(String(a)), right = Buffer.from(String(b));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function computerFromHost(host) {
  const name = String(host ?? '').toLowerCase().replace(/:\d+$/, '');
  const id = name.endsWith(HOST_SUFFIX) ? name.slice(0, -HOST_SUFFIX.length) : '';
  return COMPUTER_ID_RE.test(id) ? id : null;
}

function holdsView(req, id) {
  const secret = viewSecrets.get(id);
  if (!secret) return false;
  return String(req.headers.cookie ?? '').split(';').some(part => {
    const [name, value] = part.trim().split('=');
    return name === COOKIE && equal(value ?? '', secret);
  });
}

/** Another site, or another program's page on localhost, must not act through this view. */
function fromThisView(req, { upgrade = false } = {}) {
  const own = `http://${String(req.headers.host).toLowerCase()}`;
  const origin = req.headers.origin, site = req.headers['sec-fetch-site'];
  if (origin && String(origin).toLowerCase() !== own) return false;
  if (req.headers['sec-fetch-mode'] === 'navigate' && req.method === 'GET') return true;
  if (site && site !== 'same-origin' && site !== 'none') return false;
  return Boolean(origin) || !upgrade && (site === 'same-origin' || site === 'none' || ['GET', 'HEAD'].includes(req.method ?? 'GET'));
}

function forwardHeaders(req, extra = {}) {
  const headers = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (value === undefined || HOP_HEADERS.has(name) || LOCAL_HEADERS.has(name) || name.startsWith('sec-fetch-')) continue;
    headers[name] = value;
  }
  return { ...headers, ...extra };
}

function replyHeaders(response) {
  const headers = {};
  for (const [name, value] of Object.entries(response.headers)) {
    if (value === undefined || HOP_HEADERS.has(name) || name === 'set-cookie' || name === 'strict-transport-security') continue;
    headers[name] = value;
  }
  return headers;
}

const escapeHtml = text => String(text).replace(/[&<>"']/g, c => `&#${c.charCodeAt(0)};`);

function problemPage(name, message, retry) {
  return `<!doctype html><meta charset="utf-8">${
    // Not a refresh tag: with a launch in the fragment, browsers treat that as a jump within the page.
    retry ? '<script>setTimeout(() => location.reload(), 4000)</script>' : ''}<meta name="color-scheme" content="light dark">
<title>${escapeHtml(name)}</title>
<style>body{font:15px/1.5 system-ui,sans-serif;display:grid;place-content:center;min-height:90vh;margin:0;padding:0 24px;text-align:center}h1{font-size:20px;margin:0 0 6px}p{margin:0;opacity:.75;max-width:44ch}</style>
<main role="status"><h1>${escapeHtml(message)}</h1><p>${retry
    ? 'Check that it is awake, online and running Minnow. This page keeps trying.'
    : 'Remove it from Your computers, then add it again.'}</p></main>`;
}

async function sendProblem(req, res, id, error) {
  if (res.headersSent) { res.destroy(); return; }
  const known = error instanceof ComputerError ? error : new ComputerError('Can’t reach that computer.', 'unreachable');
  const revoked = known.code === 'revoked' || known.code === 'unknown';
  res.statusCode = revoked ? 401 : 502;
  res.setHeader('Cache-Control', 'no-store');
  if (revoked) res.setHeader('X-Minnow-Auth', 'required');
  if (req.headers['sec-fetch-mode'] === 'navigate' || String(req.headers.accept ?? '').includes('text/html')) {
    // A top-level page must load for its retry to run.
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(problemPage((await getLink(id).catch(() => null))?.name ?? 'Minnow', known.message, !revoked));
    return;
  }
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify({ error: known.message, code: known.code }));
}

/** The address fragment that makes a page of this computer collect a launch, once. */
export function holdLaunch(id, launch) {
  const key = crypto.randomBytes(18).toString('base64url');
  launches.set(key, { id, launch, expiresAt: Date.now() + LAUNCH_TTL_MS });
  return `#/computer-launch?k=${key}`;
}

function sendLaunch(id, key, res) {
  const entry = launches.get(key);
  const valid = entry?.id === id && entry.expiresAt > Date.now();
  if (valid) launches.delete(key);
  res.writeHead(valid ? 200 : 404, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(valid ? entry.launch : { error: 'This link was already used.' }));
}

function openView(url, id, res) {
  const key = url.searchParams.get('key') ?? '';
  const entry = keys.get(key);
  keys.delete(key);
  if (!entry || entry.id !== id || entry.expiresAt <= Date.now()) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('This link expired. Open the computer from Minnow again.');
    return;
  }
  res.writeHead(303, {
    'Set-Cookie': `${COOKIE}=${viewSecrets.get(id)}; Path=/; HttpOnly; SameSite=Lax`,
    Location: `/${entry.launch ? holdLaunch(id, entry.launch) : ''}`,
    'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer',
  });
  res.end();
}

async function handleRequest(req, res) {
  const id = computerFromHost(req.headers.host);
  const url = new URL(req.url ?? '/', 'http://localhost');
  if (!id) { res.writeHead(404); res.end(); return; }
  if (url.pathname === '/__minnow/open' && req.method === 'GET') { openView(url, id, res); return; }
  const held = holdsView(req, id);
  if (!held || !fromThisView(req)) {
    // The header tells a page that was open when the computer was removed that it is signed out.
    res.writeHead(held ? 403 : 401, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store', ...(held ? {} : { 'X-Minnow-Auth': 'required' }) });
    res.end('Open this computer from Minnow.');
    return;
  }
  if (url.pathname.startsWith('/__minnow/')) { sendLaunch(id, url.pathname.slice('/__minnow/launch/'.length), res); return; }
  const stop = new AbortController();
  const startedAt = Date.now();
  let answered = false;
  res.once('close', () => {
    if (!answered && !res.writableEnded && Date.now() - startedAt >= STALLED_MS) forgetRoute(id);
    stop.abort();
  });
  try {
    const hasBody = !['GET', 'HEAD'].includes(req.method ?? 'GET');
    const response = await computerRequest(id, {
      method: req.method, path: url.pathname + url.search, headers: forwardHeaders(req), body: hasBody ? req : undefined, signal: stop.signal,
    });
    answered = true;
    res.writeHead(response.statusCode ?? 502, replyHeaders(response));
    res.flushHeaders();
    response.once('error', () => res.destroy());
    response.pipe(res);
  } catch (error) {
    answered = true;
    if (!res.destroyed) await sendProblem(req, res, id, error);
  }
}

async function handleUpgrade(req, socket, head) {
  socket.on('error', () => socket.destroy());
  const refuse = line => socket.end(`HTTP/1.1 ${line}\r\nConnection: close\r\n\r\n`);
  const id = computerFromHost(req.headers.host);
  if (!id || !holdsView(req, id) || !fromThisView(req, { upgrade: true })) { refuse('403 Forbidden'); return; }
  let target;
  try { target = await resolveRoute(id); } catch { refuse('502 Bad Gateway'); return; }
  const base = new URL(target.address.url);
  const upstream = (base.protocol === 'https:' ? (await import('node:https')).default : http).request(new URL(req.url ?? '/', base), {
    headers: forwardHeaders(req, { Connection: 'Upgrade', Upgrade: 'websocket', 'X-Minnow-Token': target.link.token }), agent: false,
  });
  const release = trackTransport(id, { address: target.address.url, close: () => { upstream.destroy(); socket.destroy(); } });
  socket.once('close', () => { release(); upstream.destroy(); });
  upstream.once('error', () => { forgetRoute(id); refuse('502 Bad Gateway'); });
  upstream.once('response', response => { refuse(`${response.statusCode} ${response.statusMessage}`); response.resume(); });
  upstream.once('upgrade', (response, remote, first) => {
    const lines = [`HTTP/1.1 101 Switching Protocols`];
    for (let i = 0; i < response.rawHeaders.length; i += 2) {
      if (response.rawHeaders[i].toLowerCase() !== 'set-cookie') lines.push(`${response.rawHeaders[i]}: ${response.rawHeaders[i + 1]}`);
    }
    socket.write(`${lines.join('\r\n')}\r\n\r\n`);
    if (first.length) socket.write(first);
    if (head.length) remote.write(head);
    remote.on('error', () => socket.destroy());
    remote.once('close', () => socket.destroy());
    socket.once('close', () => remote.destroy());
    remote.setNoDelay(true); socket.setNoDelay(true);
    remote.pipe(socket); socket.pipe(remote);
  });
  upstream.end();
}

function listen(target, wanted) {
  return new Promise((resolve, reject) => {
    const failed = error => { target.off('listening', done); reject(error); };
    const done = () => { target.off('error', failed); resolve(undefined); };
    target.once('error', failed); target.once('listening', done);
    target.listen(wanted, '127.0.0.1');
  });
}

async function start() {
  const next = http.createServer((req, res) => {
    void handleRequest(req, res).catch(error => { console.warn('[computers] view request failed:', error.message); res.destroy(); });
  });
  next.on('upgrade', (req, socket, head) => { void handleUpgrade(req, socket, head).catch(() => socket.destroy()); });
  // The page's saved layout and drafts belong to its address, so keep one port when it is free.
  const preferred = Number(process.env.MINNOW_COMPUTER_VIEW_PORT) || DEFAULT_VIEW_PORT;
  try { await listen(next, preferred); }
  catch (error) { if (error.code !== 'EADDRINUSE') throw error; await listen(next, 0); }
  server = next;
  port = next.address().port;
}

/**
 * A single-use link that opens a computer's Minnow.
 * @param {string} id
 * @param {{ launch?: ViewLaunch | null }} [options] what to show first
 */
export async function createViewLink(id, { launch = null } = {}) {
  if (!server) await (starting ??= start().finally(() => { starting = null; }));
  const now = Date.now();
  for (const map of [keys, launches]) for (const [key, entry] of map) if (entry.expiresAt <= now) map.delete(key);
  if (!viewSecrets.has(id)) viewSecrets.set(id, crypto.randomBytes(32).toString('base64url'));
  const key = crypto.randomBytes(24).toString('base64url');
  keys.set(key, { id, launch, expiresAt: now + KEY_TTL_MS });
  const origin = `http://${id}${HOST_SUFFIX}:${port}`;
  return { origin, url: `${origin}/__minnow/open?key=${key}` };
}

/** Lock every open page of a computer that was removed. */
export function closeView(id) {
  viewSecrets.delete(id);
  closeTransports(id);
}

export async function stopComputerViews() {
  const running = server;
  server = null;
  if (!running) return;
  for (const id of viewSecrets.keys()) closeView(id);
  await new Promise(resolve => { running.close(resolve); running.closeAllConnections(); });
}
