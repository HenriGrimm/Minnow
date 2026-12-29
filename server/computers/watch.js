/**
 * Follows the chats of every connected computer while a page is looking, and
 * keeps the last answer on disk so an offline computer still lists its chats.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from '../runtime/atomic-file.js';
import { checkRoute, ComputerError, computerJson, currentRoute, hasOpenTransports, refreshLinkDetails } from './client.js';
import { COMPUTER_PROTOCOL, computersDir, describeThisComputer } from './identity.js';
import { listLinks, publicLink } from './store.js';

/** Stop following this long after the last page asked. */
const IDLE_MS = 90_000;
const FEED_WAIT_MS = 25_000;
const ROUTE_CHECK_MS = 10_000;
const DETAILS_MS = 10 * 60_000;
const BACKOFF_MS = [2_000, 4_000, 8_000, 15_000, 30_000];

/**
 * @typedef {'connecting' | 'online' | 'offline' | 'revoked' | 'incompatible'} ComputerState
 * @typedef {{ version?: string, chats: import('./feed.js').ComputerChat[], projects: import('./feed.js').ComputerProject[], updatedAt: number }} CachedFeed
 * @typedef {{ state: ComputerState, message: string, feed: CachedFeed | null, stop: AbortController | null, wake: (() => void) | null, route: string | null, detailsAt: number, addresses: string }} Watcher
 */

/** @type {Map<string, Watcher>} */
const watchers = new Map();
/** @type {Set<() => void>} */
const listeners = new Set();
/** Starts at the clock, so a page that outlives a restart never holds a number that means something else. */
let revision = Date.now();
let idleTimer = null;
let routeTimer = null;

const cacheFile = id => path.join(computersDir(), 'cache', `${id}.json`);

export function computersChanged() {
  revision += 1;
  for (const listener of [...listeners]) listener();
}

async function readCache(id) {
  try {
    const parsed = JSON.parse(await fs.readFile(cacheFile(id), 'utf8'));
    return Array.isArray(parsed.chats) && Array.isArray(parsed.projects) && Number.isFinite(parsed.updatedAt) ? parsed : null;
  } catch { return null; }
}

async function writeCache(id, feed) {
  await fs.mkdir(path.dirname(cacheFile(id)), { recursive: true, mode: 0o700 });
  await writeFileAtomic(cacheFile(id), JSON.stringify(feed), { mode: 0o600 });
}

function set(watcher, state, message = '') {
  if (watcher.state === state && watcher.message === message) return;
  watcher.state = state;
  watcher.message = message;
  computersChanged();
}

async function follow(id, watcher) {
  const stop = watcher.stop = new AbortController();
  let failures = 0;
  let since = '';
  while (!stop.signal.aborted) {
    try {
      const feed = await computerJson(id, { path: `/api/computers/feed?v=${COMPUTER_PROTOCOL}&since=${encodeURIComponent(since)}&wait=${since ? FEED_WAIT_MS : 0}`,
        signal: stop.signal, timeoutMs: FEED_WAIT_MS + 8_000 });
      if (stop.signal.aborted) return;
      failures = 0;
      let saved = true;
      if (feed.version !== since) {
        since = feed.version;
        watcher.feed = { chats: feed.chats ?? [], projects: feed.projects ?? [], updatedAt: Date.now() };
        computersChanged();
        saved = false;
      } else if (watcher.feed) watcher.feed.updatedAt = Date.now();
      const route = currentRoute(id)?.kind ?? null;
      if (route !== watcher.route) { watcher.route = route; computersChanged(); }
      // Online before the disk write: a slow disk must not leave live chats under "Connecting".
      set(watcher, 'online');
      if (!saved) await writeCache(id, watcher.feed).catch(error => console.warn('[computers] could not save the last chat list:', error.message));
      const addresses = JSON.stringify(feed.addresses ?? []);
      if (addresses !== watcher.addresses || Date.now() - watcher.detailsAt > DETAILS_MS) {
        watcher.addresses = addresses;
        watcher.detailsAt = Date.now();
        await refreshLinkDetails(id, feed.computer).catch(() => {});
      }
    } catch (error) {
      if (stop.signal.aborted) return;
      const code = error instanceof ComputerError ? error.code : 'unreachable';
      set(watcher, code === 'revoked' ? 'revoked' : code === 'incompatible' ? 'incompatible' : 'offline',
        error instanceof ComputerError ? error.message : 'Can’t reach that computer.');
      since = '';
      await new Promise(resolve => {
        const timer = setTimeout(resolve, BACKOFF_MS[Math.min(failures, BACKOFF_MS.length - 1)]);
        watcher.wake = () => { clearTimeout(timer); resolve(undefined); };
        stop.signal.addEventListener('abort', watcher.wake, { once: true });
      });
      watcher.wake = null;
      failures += 1;
    }
  }
}

function pause() {
  for (const watcher of watchers.values()) { watcher.stop?.abort(); watcher.stop = null; watcher.state = 'connecting'; }
}

function stayAwakeForReaders() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(pause, IDLE_MS);
  idleTimer.unref?.();
  if (routeTimer) return;
  routeTimer = setInterval(() => {
    for (const [id, watcher] of watchers) if (watcher.stop || hasOpenTransports(id)) void checkRoute(id).catch(() => {});
  }, ROUTE_CHECK_MS);
  routeTimer.unref?.();
}

/** Release numbers only; a build without one is never called old. */
export function isOlderVersion(theirs, ours) {
  const parts = [theirs, ours].map(value => /^(\d+)\.(\d+)\.(\d+)/.exec(value ?? '')?.slice(1).map(Number));
  if (!parts[0] || !parts[1]) return false;
  const at = parts[0].findIndex((part, index) => part !== parts[1][index]);
  return at >= 0 && parts[0][at] < parts[1][at];
}

/** Every connected computer with its state and last known chats. Starts following them. */
async function readAll() {
  stayAwakeForReaders();
  const links = await listLinks();
  for (const [id, watcher] of watchers) {
    if (links.some(link => link.id === id)) continue;
    watcher.stop?.abort();
    watchers.delete(id);
  }
  return Promise.all(links.map(async link => {
    let watcher = watchers.get(link.id);
    if (!watcher) {
      watcher = { state: 'connecting', message: '', feed: null, stop: null, wake: null, route: null, detailsAt: 0, addresses: '' };
      watchers.set(link.id, watcher);
      watcher.feed = await readCache(link.id);
    }
    if (!watcher.stop) void follow(link.id, watcher);
    return { ...publicLink(link), state: watcher.state, message: watcher.message, route: currentRoute(link.id)?.kind ?? null,
      outdated: isOlderVersion(link.version, describeThisComputer().version),
      chats: watcher.feed?.chats ?? [], projects: watcher.feed?.projects ?? [], updatedAt: watcher.feed?.updatedAt ?? null };
  }));
}

/** The list now, or as soon as it differs from `since`. */
export async function waitForComputers({ since = 0, waitMs = 0, signal } = {}) {
  if (since === revision && waitMs > 0) {
    stayAwakeForReaders();
    await new Promise(resolve => {
      const done = () => { clearTimeout(timer); listeners.delete(done); signal?.removeEventListener('abort', done); resolve(undefined); };
      const timer = setTimeout(done, Math.min(waitMs, FEED_WAIT_MS));
      listeners.add(done);
      signal?.addEventListener('abort', done, { once: true });
    });
  }
  const at = revision;
  return { revision: at, computers: await readAll() };
}

/** Try an offline computer again now instead of at the next backoff step. */
export function retryComputer(id) {
  watchers.get(id)?.wake?.();
}

export async function forgetWatched(id) {
  const watcher = watchers.get(id);
  watcher?.stop?.abort();
  watchers.delete(id);
  await fs.rm(cacheFile(id), { force: true });
  computersChanged();
}

export function stopWatchingComputers() {
  clearTimeout(idleTimer);
  clearInterval(routeTimer);
  routeTimer = null;
  pause();
  watchers.clear();
}
