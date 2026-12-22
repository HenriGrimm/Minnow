/**
 * Talk to another computer: find an address where it answers, prove it is the
 * same computer, and only then send the credential.
 *
 * The proof is an HMAC keyed by the credential's stored digest, which only the
 * computer that issued it holds. An address that now belongs to a different
 * machine therefore never receives the credential.
 */

import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { hashDeviceToken } from '../auth/device-store.js';
import { getLink, sortAddresses, updateLink } from './store.js';

const PROBE_TIMEOUT_MS = 6_000;
/** How long home Wi-Fi waits for Anywhere to answer before it is used. */
const PREFER_ANYWHERE_MS = 1_500;
/** Look for a better route this often while on home Wi-Fi. */
const LAN_RECHECK_MS = 60_000;
const MAX_JSON_BYTES = 16 * 1024 * 1024;

export class ComputerError extends Error {
  /** @param {string} message @param {'unreachable' | 'revoked' | 'incompatible' | 'refused' | 'unknown'} code @param {number} [status] */
  constructor(message, code, status = 502) {
    super(message);
    this.name = 'ComputerError';
    this.code = code;
    this.statusCode = status;
  }
}

export function computerProof(tokenHash, nonce, computerId) {
  return crypto.createHmac('sha256', Buffer.from(tokenHash, 'hex')).update(`${nonce}:${computerId}`).digest('hex');
}

export function credentialIdOf(token) {
  return /^minnow_device_([0-9a-f]{24})\./.exec(token)?.[1] ?? '';
}

const agents = {
  'http:': new http.Agent({ keepAlive: true, maxSockets: 32 }),
  'https:': new https.Agent({ keepAlive: true, maxSockets: 32 }),
};

/** One request to an address. Resolves with the response head; the caller reads or pipes the body. */
export function openRequest(address, { method = 'GET', path = '/', headers = {}, body, signal, timeoutMs, agent }) {
  const url = new URL(path, address);
  if (url.origin !== new URL(address).origin) return Promise.reject(new ComputerError('Invalid request path.', 'refused', 400));
  return new Promise((resolve, reject) => {
    const request = (url.protocol === 'https:' ? https : http).request(url, {
      method, headers, signal, agent: agent ?? agents[url.protocol],
    });
    if (timeoutMs) request.setTimeout(timeoutMs, () => request.destroy(new Error('Timed out')));
    request.once('response', resolve);
    request.once('error', reject);
    if (body && typeof body.pipe === 'function') {
      body.once('error', error => request.destroy(error));
      body.pipe(request);
    } else request.end(body);
  });
}

async function readJson(response) {
  const chunks = [];
  let size = 0;
  for await (const chunk of response) {
    size += chunk.length;
    if (size > MAX_JSON_BYTES) { response.destroy(); throw new Error('The other computer sent too much data.'); }
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return null; }
}

export async function requestJson(address, { json, headers, ...options } = {}) {
  const body = json === undefined ? undefined : Buffer.from(JSON.stringify(json));
  const response = await openRequest(address, { ...options, body,
    headers: { Accept: 'application/json', 'Accept-Encoding': 'identity', 'User-Agent': 'Minnow',
      ...(body ? { 'Content-Type': 'application/json', 'Content-Length': body.length } : {}), ...headers } });
  return { status: response.statusCode ?? 0, headers: response.headers, body: await readJson(response) };
}

/**
 * Ask an address to prove it is the linked computer.
 * @returns {Promise<'match' | 'other' | 'revoked'>} rejects when nothing answers
 */
async function prove(link, address, signal) {
  const nonce = crypto.randomBytes(16).toString('hex');
  const { status, body } = await requestJson(address, { method: 'POST', path: '/api/auth/computer-proof', signal,
    timeoutMs: PROBE_TIMEOUT_MS, json: { credentialId: credentialIdOf(link.token), nonce } });
  if (status === 404 && body?.code === 'unknown_credential' && body.computerId === link.id) return 'revoked';
  if (status !== 200 || typeof body?.proof !== 'string') return 'other';
  const expected = Buffer.from(computerProof(hashDeviceToken(link.token), nonce, link.id));
  const actual = Buffer.from(body.proof);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual) ? 'match' : 'other';
}

/** @type {Map<string, { address: import('./store.js').ComputerAddress, at: number }>} */
const routes = new Map();
/** @type {Map<string, Promise<import('./store.js').ComputerAddress>>} */
const resolving = new Map();

/** Prefer Anywhere, but do not make a computer on the same Wi-Fi wait for the internet. */
async function findRoute(link) {
  const addresses = link.addresses.filter(address => address.kind === 'anywhere' || link.allowLan);
  if (!addresses.length) throw new ComputerError(`Minnow has no address for ${link.name}. Add it again.`, 'unreachable');
  const stop = new AbortController();
  let revoked = false;
  try {
    return await new Promise((resolve, reject) => {
      let left = addresses.length;
      let fallback = null;
      let anywhereLeft = addresses.filter(address => address.kind === 'anywhere').length;
      let patience = anywhereLeft > 0;
      const timer = setTimeout(() => { patience = false; if (fallback) resolve(fallback); }, PREFER_ANYWHERE_MS);
      for (const address of addresses) {
        prove(link, address.url, stop.signal).catch(() => 'unreachable').then(result => {
          left -= 1;
          if (address.kind === 'anywhere') anywhereLeft -= 1;
          if (result === 'revoked') revoked = true;
          if (result === 'match') {
            if (address.kind === 'anywhere' || !patience || !anywhereLeft) { clearTimeout(timer); resolve(address); return; }
            fallback ??= address;
          }
          if (fallback && !anywhereLeft) { clearTimeout(timer); resolve(fallback); return; }
          if (left > 0 || fallback) return;
          clearTimeout(timer);
          reject(revoked
            ? new ComputerError(`${link.name} no longer accepts this computer. Add it again to reconnect.`, 'revoked', 401)
            : new ComputerError(`Can’t reach ${link.name}.`, 'unreachable'));
        });
      }
    });
  } finally {
    stop.abort();
  }
}

/** The address to use now, proven to be the linked computer. */
export async function resolveRoute(id, { fresh = false } = {}) {
  const link = await getLink(id);
  if (!link) throw new ComputerError('This computer is not in your list.', 'unknown', 404);
  const known = routes.get(id);
  if (known && !fresh && (known.address.kind === 'anywhere' || Date.now() - known.at < LAN_RECHECK_MS)) return { link, address: known.address };
  let task = resolving.get(id);
  if (!task) {
    task = findRoute(link).finally(() => resolving.delete(id));
    resolving.set(id, task);
  }
  const address = await task;
  routes.set(id, { address, at: Date.now() });
  // Sockets opened over an earlier route may hang for minutes; closing them makes pages reconnect here.
  for (const transport of transports.get(id) ?? []) if (transport.address !== address.url) transport.close();
  return { link, address };
}

/** @type {Map<string, Set<{ address: string, close: () => void }>>} */
const transports = new Map();

/** Track a long-lived connection so it can be moved when the route changes. Returns a release. */
export function trackTransport(id, transport) {
  const open = transports.get(id) ?? new Set();
  transports.set(id, open.add(transport));
  return () => {
    open.delete(transport);
    if (!open.size && transports.get(id) === open) transports.delete(id);
  };
}

export function closeTransports(id) {
  for (const transport of transports.get(id) ?? []) transport.close();
}

export function hasOpenTransports(id) {
  return transports.has(id);
}

/** Notice a dead route before the system's own timeout does, and move to one that answers. */
export async function checkRoute(id) {
  const link = await getLink(id);
  const known = routes.get(id);
  if (!link || !known) return;
  const result = await prove(link, known.address.url, AbortSignal.timeout(PROBE_TIMEOUT_MS)).catch(() => 'unreachable');
  if (result === 'match' || routes.get(id) !== known) return;
  forgetRoute(id);
  await resolveRoute(id, { fresh: true }).catch(() => {});
}

export function forgetRoute(id) {
  routes.delete(id);
}

export function currentRoute(id) {
  return routes.get(id)?.address ?? null;
}

/** A signed-in request, retried once on another route when nothing was sent. */
export async function computerRequest(id, options) {
  for (let attempt = 0; ; attempt += 1) {
    const { link, address } = await resolveRoute(id, { fresh: attempt > 0 });
    try {
      const response = await openRequest(address.url, { ...options,
        headers: { ...options.headers, 'X-Minnow-Token': link.token } });
      if (response.statusCode === 401 && response.headers['x-minnow-auth'] === 'required') forgetRoute(id);
      return response;
    } catch (error) {
      forgetRoute(id);
      if (options.signal?.aborted) throw error;
      // A body stream may be partly consumed, and a POST may have been applied: only a safe request is sent again.
      if (attempt === 0 && ['GET', 'HEAD'].includes(options.method ?? 'GET')) continue;
      throw new ComputerError(`Can’t reach ${link.name}.`, 'unreachable');
    }
  }
}

export async function computerJson(id, { json, headers, ...options } = {}) {
  const body = json === undefined ? undefined : Buffer.from(JSON.stringify(json));
  const response = await computerRequest(id, { ...options, body, headers: { Accept: 'application/json', 'Accept-Encoding': 'identity',
    ...(body ? { 'Content-Type': 'application/json', 'Content-Length': body.length } : {}), ...headers } });
  const payload = await readJson(response);
  const status = response.statusCode ?? 0;
  if (status === 401) throw new ComputerError('That computer no longer accepts this one. Add it again to reconnect.', 'revoked', 401);
  if (status === 404 && !payload?.code) throw new ComputerError('Update Minnow on the other computer to use this.', 'incompatible', 409);
  if (status < 200 || status >= 300) throw new ComputerError(payload?.error || 'The other computer refused this request.', 'refused', status >= 400 && status < 500 ? status : 502);
  return payload;
}

/** Learn the computer's current addresses and name, so it is still found after either changes. */
export async function refreshLinkDetails(id, computer) {
  const status = await computerJson(id, { path: '/api/remote/status', timeoutMs: PROBE_TIMEOUT_MS });
  const active = currentRoute(id);
  const reported = [status?.anywhereUrl, ...(status?.lanUrls ?? [status?.lanUrl])].filter(Boolean).map(url => ({ url }));
  const link = await getLink(id);
  if (!link || !reported.length) return;
  const addresses = sortAddresses([...reported, ...(active ? [active] : [])]);
  const renamed = computer?.name && link.name === link.hostName ? computer.name : link.name;
  const next = { ...link, addresses, name: renamed, hostName: computer?.name ?? link.hostName, version: computer?.version ?? link.version };
  if (JSON.stringify(next) !== JSON.stringify(link)) await updateLink(id, current => current && { ...current, ...next, token: current.token, allowLan: current.allowLan });
}
