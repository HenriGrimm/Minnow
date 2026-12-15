/**
 * How a desktop browser tab gets the host's per-boot session token without the
 * server handing it to every loopback page load (which any local process, or
 * an agent's `curl`, could read).
 *
 * - The Electron shell adds the token to its own top-level navigations
 *   (`X-Minnow-Token`), and the HTML injection only answers a request that
 *   already holds it.
 * - Browser mode (`MINNOW_BROWSER=1`): the server writes a single-use launch
 *   ticket into a 0600 file under the Minnow home and opens that file. It
 *   redirects to `/#launch=<ticket>`; the page trades the ticket for the token
 *   once (`POST /api/auth/host-launch`). The ticket never appears on a command
 *   line, in a URL the server sees, or in history.
 * - `MINNOW_DEV_TOKEN_IN_HTML=1` restores the old loopback injection for
 *   source-checkout preview tooling. Refused in packaged builds.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { getMinnowHome } from '../config/home.js';
import { getAppRoot, isAppRootPackaged } from '../workspace/root.js';

export const HOST_LAUNCH_TICKET_TTL_MS = 2 * 60 * 1000;
const MAX_LIVE_TICKETS = 8;
/** Relative to the Minnow home; on the permission floor. */
export const HOST_LAUNCH_FILE = path.join('run', 'launch.html');

/** @type {Map<string, number>} ticket → expiry */
const tickets = new Map();

function prune(now) {
  for (const [ticket, expiresAt] of tickets) if (expiresAt <= now) tickets.delete(ticket);
}

/** @returns {string} a fresh single-use ticket */
export function createHostLaunchTicket(now = Date.now()) {
  prune(now);
  while (tickets.size >= MAX_LIVE_TICKETS) tickets.delete(tickets.keys().next().value);
  const ticket = crypto.randomBytes(32).toString('base64url');
  tickets.set(ticket, now + HOST_LAUNCH_TICKET_TTL_MS);
  return ticket;
}

/**
 * Use a ticket up. True once for a live ticket, false otherwise.
 * @param {unknown} ticket
 */
export function consumeHostLaunchTicket(ticket, now = Date.now()) {
  prune(now);
  if (typeof ticket !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(ticket)) return false;
  // Compare against every live ticket in constant time per entry.
  let match = '';
  const given = Buffer.from(ticket);
  for (const live of tickets.keys()) {
    const candidate = Buffer.from(live);
    if (candidate.length === given.length && crypto.timingSafeEqual(candidate, given)) match = live;
  }
  if (!match) return false;
  tickets.delete(match);
  try { fs.rmSync(path.join(getMinnowHome(), HOST_LAUNCH_FILE), { force: true }); } catch { /* best effort */ }
  return true;
}

function escapeHtml(text) {
  return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/**
 * Write the launch file for `localUrl` and return the `file:` URL to open.
 * @param {string} localUrl e.g. http://localhost:9473/
 * @returns {string}
 */
export function writeHostLaunchFile(localUrl) {
  const target = new URL('/', localUrl);
  target.hash = `launch=${createHostLaunchTicket()}`;
  const href = target.toString();
  const html = [
    '<!doctype html>',
    '<meta charset="utf-8">',
    '<meta name="referrer" content="no-referrer">',
    `<meta http-equiv="refresh" content="0;url=${escapeHtml(href)}">`,
    '<title>Opening Minnow</title>',
    `<script>location.replace(${JSON.stringify(href)});</script>`,
    `<p>Opening Minnow… <a href="${escapeHtml(href)}">Continue</a></p>`,
    '',
  ].join('\n');
  const file = path.join(getMinnowHome(), HOST_LAUNCH_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  // Replace rather than rewrite, so an existing file's wider mode never carries over.
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, html, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
  try { fs.chmodSync(file, 0o600); } catch { /* Windows */ }
  return pathToFileURL(file).href;
}

let devTokenWarning = '';

/**
 * `MINNOW_DEV_TOKEN_IN_HTML=1`: every loopback page load gets the session
 * token, as before. Only in a source checkout; packaged builds refuse it.
 */
export function isDevTokenInHtmlEnabled() {
  if (process.env.MINNOW_DEV_TOKEN_IN_HTML !== '1') return false;
  const root = getAppRoot();
  const sourceTree = !isAppRootPackaged() && !/\.asar([\\/]|$)/i.test(root) && fs.existsSync(path.join(root, 'src', 'main.ts'));
  const warning = sourceTree
    ? '[security] MINNOW_DEV_TOKEN_IN_HTML=1: every page load from this computer receives the session token. Use it for development previews only.'
    : '[security] MINNOW_DEV_TOKEN_IN_HTML=1 is ignored: it only works in a source checkout, not a packaged build.';
  if (devTokenWarning !== warning) {
    devTokenWarning = warning;
    console.warn(warning);
  }
  return sourceTree;
}

/** Tests only. */
export function resetHostLaunchForTests() {
  tickets.clear();
  devTokenWarning = '';
}
