/**
 * Outbound HTTP for agent tools that fetch a URL from this computer
 * (fetch_web_content, rag_web_content, search deep-reads).
 *
 * The permission gate decides whether a call may reach a non-public address
 * (this computer, the local network, link-local, a cloud metadata service).
 * The gate's answer travels to the fetch in an AsyncLocalStorage approval;
 * without one the fetch reaches public addresses only, so a code path that
 * forgets to carry it fails closed. Every hop is checked: the name is resolved
 * once, the connection is pinned to the addresses that were checked (no DNS
 * rebinding between check and connect), and each redirect is checked again.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import dns from 'node:dns/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';
import {
  categorizeHostname,
  categorizeIpAddress,
  mostSensitiveCategory,
  normalizeHostname,
} from '../../src/lib/network-target.mjs';

/** @typedef {import('../../src/lib/network-target.mjs').NetworkCategory} NetworkCategory */
/** @typedef {{ origin: string, category: NetworkCategory }} NetworkApproval */

const MAX_REDIRECTS = 5;
const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BODY_BYTES = 20 * 1024 * 1024;

/** @type {AsyncLocalStorage<{ approvals: NetworkApproval[] }>} */
const approvalStore = new AsyncLocalStorage();

/**
 * Run `fn` with the non-public targets the permission gate approved for this
 * call. An approval names an origin and the category the gate saw for it.
 * @template T
 * @param {NetworkApproval[] | NetworkApproval | null | undefined} approvals
 * @param {() => T} fn
 * @returns {T}
 */
export function runWithNetworkApproval(approvals, fn) {
  const list = (Array.isArray(approvals) ? approvals : approvals ? [approvals] : [])
    .filter((a) => a && typeof a.origin === 'string' && typeof a.category === 'string' && a.category !== 'public');
  return approvalStore.run({ approvals: list }, fn);
}

/** Approvals in effect for the current call (empty: public addresses only). */
export function currentNetworkApprovals() {
  return approvalStore.getStore()?.approvals ?? [];
}

/**
 * Network approval for a classified action the gate allowed, for
 * `runWithNetworkApproval`. Null when the call reaches only public addresses.
 * @param {{ network?: { origin: string, category: NetworkCategory } } | null | undefined} action
 * @returns {NetworkApproval | null}
 */
export function networkApprovalFor(action) {
  const target = action?.network;
  if (!target || target.category === 'public') return null;
  return { origin: target.origin, category: target.category };
}

export class EgressRefusedError extends Error {
  /** @param {string} message @param {NetworkCategory} category */
  constructor(message, category) {
    super(message);
    this.name = 'EgressRefusedError';
    this.category = category;
  }
}

/**
 * Every address a name resolves to, verbatim.
 * @param {string} hostname
 * @returns {Promise<string[]>}
 */
async function lookupAll(hostname) {
  const records = await dns.lookup(hostname, { all: true, verbatim: true });
  return [...new Set(records.map((r) => r.address).filter((a) => net.isIP(a) > 0))];
}

/**
 * Resolve a URL's host and report the most sensitive category among its
 * addresses, plus a lookup pinned to exactly those addresses.
 * @param {URL} url
 */
export async function resolveTarget(url) {
  const hostname = normalizeHostname(url.hostname);
  const literal = net.isIP(hostname) ? hostname : '';
  const addresses = literal ? [literal] : await lookupAll(hostname);
  if (addresses.length === 0) throw new Error(`could not resolve ${hostname}`);
  /** @type {NetworkCategory[]} */
  const categories = addresses.map((a) => categorizeIpAddress(a) ?? 'private');
  const named = categorizeHostname(hostname);
  if (named) categories.push(named);
  return { hostname, addresses, category: mostSensitiveCategory(categories), lookup: pinnedLookup(hostname, addresses) };
}

/**
 * DNS facts for the permission classifier: the category of each hostname a
 * call would fetch from this computer, keyed by lowercase hostname. Names
 * that do not resolve are left out (the fetch fails on its own).
 * @param {string} name tool name
 * @param {Record<string, unknown>} [args]
 * @returns {Promise<Record<string, NetworkCategory> | undefined>}
 */
export async function networkTargetsForCall(name, args) {
  if (name !== 'fetch_web_content' && name !== 'rag_web_content' && name !== 'web_fetch') return undefined;
  const raw = typeof args?.url === 'string' ? args.url.trim() : '';
  let url;
  try { url = new URL(raw); } catch { return undefined; }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
  const hostname = normalizeHostname(url.hostname);
  if (net.isIP(hostname)) return undefined;
  try {
    const { category } = await resolveTarget(url);
    return { [hostname]: category };
  } catch {
    return undefined;
  }
}

/**
 * @param {string} expected
 * @param {string[]} addresses
 * @returns {import('node:net').LookupFunction}
 */
function pinnedLookup(expected, addresses) {
  return (hostname, options, callback) => {
    if (normalizeHostname(String(hostname)) !== expected) {
      callback(new Error('DNS lookup changed hostname'), '', 0);
      return;
    }
    const opts = typeof options === 'number' ? { family: options } : (options ?? {});
    const family = opts.family === 4 || opts.family === 6 ? opts.family : 0;
    const matches = addresses.map((address) => ({ address, family: net.isIP(address) }))
      .filter((entry) => !family || entry.family === family);
    if (matches.length === 0) {
      callback(new Error('no checked address for the requested family'), '', 0);
      return;
    }
    if (opts.all) callback(null, matches);
    else callback(null, matches[0].address, matches[0].family);
  };
}

const CATEGORY_WORDS = {
  loopback: 'a server on this computer',
  private: 'an address on your local network',
  'link-local': 'a link-local address',
  metadata: 'a cloud metadata service',
};

/**
 * Throws unless the current approval covers `url` resolving to `category`.
 * @param {URL} url
 * @param {NetworkCategory} category
 * @param {boolean} redirected
 */
function assertReachable(url, category, redirected) {
  if (category === 'public') return;
  const approved = currentNetworkApprovals().some((a) => a.origin === url.origin && a.category === category);
  if (approved) return;
  const how = redirected ? `redirected to ${url.origin}, which is` : `${url.origin} is`;
  throw new EgressRefusedError(
    `Refused: ${how} ${CATEGORY_WORDS[category]}. Fetching it needs approval for that address; the permission check approved only public addresses for this call.`,
    category,
  );
}

/**
 * @param {URL} url
 * @param {{ headers: Record<string, string>, lookup: import('node:net').LookupFunction, signal: AbortSignal, maxBytes: number }} options
 * @returns {Promise<{ status: number, statusText: string, headers: import('node:http').IncomingHttpHeaders, body: Buffer }>}
 */
function requestOnce(url, { headers, lookup, signal, maxBytes }) {
  const client = url.protocol === 'https:' ? https : http;
  return new Promise((resolve, reject) => {
    const req = client.request(url, { method: 'GET', headers, lookup, signal, agent: false }, (res) => {
      const status = res.statusCode ?? 0;
      if (status >= 300 && status < 400 && res.headers.location) {
        res.resume();
        resolve({ status, statusText: res.statusMessage ?? '', headers: res.headers, body: Buffer.alloc(0) });
        return;
      }
      const encoding = String(res.headers['content-encoding'] ?? '').trim().toLowerCase();
      /** @type {import('node:stream').Readable} */
      let stream = res;
      if (encoding === 'gzip' || encoding === 'x-gzip') stream = res.pipe(zlib.createGunzip());
      else if (encoding === 'deflate') stream = res.pipe(zlib.createInflate());
      else if (encoding === 'br') stream = res.pipe(zlib.createBrotliDecompress());
      /** @type {Buffer[]} */
      const chunks = [];
      let size = 0;
      stream.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) {
          req.destroy(new Error(`response is larger than ${Math.round(maxBytes / 1024 / 1024)} MB`));
          return;
        }
        chunks.push(chunk);
      });
      stream.on('end', () => resolve({ status, statusText: res.statusMessage ?? '', headers: res.headers, body: Buffer.concat(chunks) }));
      stream.on('error', reject);
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

/**
 * GET a URL from this computer with the egress checks above. Resolves to a
 * standard `Response` (redirects already followed).
 * @param {string | URL} input
 * @param {{ headers?: Record<string, string>, timeoutMs?: number, maxBytes?: number, signal?: AbortSignal }} [init]
 * @returns {Promise<Response>}
 */
export async function fetchGuarded(input, init = {}) {
  let url = new URL(String(input));
  const timeout = AbortSignal.timeout(init.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const signal = init.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
  const headers = { 'Accept-Encoding': 'gzip, deflate, br', ...(init.headers ?? {}) };
  for (let hop = 0; ; hop += 1) {
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`unsupported protocol ${url.protocol}`);
    if (url.username || url.password) throw new Error('URLs with embedded credentials are not fetched');
    const target = await resolveTarget(url);
    assertReachable(url, target.category, hop > 0);
    const res = await requestOnce(url, { headers, lookup: target.lookup, signal, maxBytes: init.maxBytes ?? DEFAULT_MAX_BODY_BYTES });
    const location = res.headers.location;
    if (res.status >= 300 && res.status < 400 && location) {
      if (hop >= MAX_REDIRECTS) throw new Error(`too many redirects (more than ${MAX_REDIRECTS})`);
      url = new URL(Array.isArray(location) ? location[0] : location, url);
      continue;
    }
    const responseHeaders = new Headers();
    for (const [key, value] of Object.entries(res.headers)) {
      if (key === 'content-encoding' || key === 'content-length' || value === undefined) continue;
      for (const v of Array.isArray(value) ? value : [value]) responseHeaders.append(key, v);
    }
    const status = res.status >= 200 && res.status <= 599 ? res.status : 502;
    const nullBody = status === 204 || status === 205 || status === 304;
    const response = new Response(nullBody ? null : res.body, { status, statusText: res.statusText, headers: responseHeaders });
    Object.defineProperty(response, 'url', { value: url.toString() });
    return response;
  }
}
