import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { getMinnowHome } from '../../config/home.js';
import { TOOL_IMAGE_SUPERSEDED_TEXT, toolImageSourceHash } from '../../runner/tool-image-follow-up.js';

export const CLI_CACHE_DAYS = 30;
export const cliHash = value => createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : JSON.stringify(value)).digest('hex');
const root = () => path.join(getMinnowHome(), 'cli-sessions');
const prunedRoots = new Map();
export function cliCacheDir(providerId, chatId) { return path.join(root(), cliHash([providerId, chatId])); }
function owned(dir) {
  if (path.dirname(path.resolve(dir)) !== path.resolve(root()) || !/^[a-f0-9]{64}$/.test(path.basename(dir))) {
    throw new Error('CLI cache escaped its private root.');
  }
  return dir;
}
export async function readCliCheckpoint(providerId, chatId) {
  const cacheRoot = root();
  if (!prunedRoots.has(cacheRoot) || Date.now() - prunedRoots.get(cacheRoot).at >= 86_400_000) {
    const prune = pruneCliCaches();
    prunedRoots.set(cacheRoot, { at: Date.now(), promise: prune });
    while (prunedRoots.size > 16) prunedRoots.delete(prunedRoots.keys().next().value);
  }
  await prunedRoots.get(cacheRoot).promise;
  const dir = cliCacheDir(providerId, chatId);
  try {
    const stat = await fs.stat(path.join(dir, 'checkpoint.json'));
    if (stat.size > 64 * 1024) return null;
    const record = JSON.parse(await fs.readFile(path.join(dir, 'checkpoint.json'), 'utf8'));
    return record.version === 1 && record.providerId === providerId && record.chatId === chatId
      && Number.isSafeInteger(record.updatedAt) && record.updatedAt <= Date.now()
      && (record.nativeEnded === true || record.nativeRecoveryRequired === true || Date.now() - record.updatedAt < CLI_CACHE_DAYS * 86_400_000) ? { ...record, dir } : null;
  } catch (error) { if (error.code === 'ENOENT' || error instanceof SyntaxError) return null; throw error; }
}
export async function writeCliCheckpoint(dir, record) {
  owned(dir);
  await fs.mkdir(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'checkpoint.json');
  const temp = path.join(dir, `checkpoint-${randomUUID()}.tmp`);
  try {
    await fs.writeFile(temp, JSON.stringify({ ...record, version: 1, updatedAt: Date.now() }), { mode: 0o600 });
    await fs.rename(temp, file);
  } finally { await fs.rm(temp, { force: true }); }
}
export function queueCliCheckpoint(session, record) {
  const write = (session.checkpointWrite ?? Promise.resolve()).catch(() => {}).then(() => writeCliCheckpoint(session.cacheDir, record));
  session.checkpointWrite = write;
  return write;
}
// A CLI that just exited can keep Windows handles on its folder for seconds.
export async function removeCliCache(dir) { await fs.rm(owned(dir), { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); }
export async function pruneCliCaches() {
  const entries = await fs.readdir(root(), { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
    const dir = path.join(root(), entry.name);
    const stat = await fs.stat(path.join(dir, 'checkpoint.json')).catch(() => fs.stat(dir));
    if (Date.now() - stat.mtimeMs > CLI_CACHE_DAYS * 86_400_000) {
      const record = await fs.readFile(path.join(dir, 'checkpoint.json'), 'utf8').then(JSON.parse).catch(() => null);
      if (record?.nativeEnded !== true && record?.nativeRecoveryRequired !== true) await removeCliCache(dir);
    }
  }
}
export async function forgetCliCheckpoints(filter) {
  const entries = await fs.readdir(root(), { withFileTypes: true }).catch(error => { if (error.code === 'ENOENT') return []; throw error; });
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
    const dir = path.join(root(), entry.name);
    const record = await fs.readFile(path.join(dir, 'checkpoint.json'), 'utf8').then(JSON.parse).catch(() => null);
    if (record && filter(record)) await removeCliCache(dir);
  }
}
/** Compare accepted history with its locally elided screenshots in the same positions. */
export function cliScreenshotPrefixHash(messages) {
  let hasScreenshots = false;
  const projected = messages.map(row => {
    const sourceHash = toolImageSourceHash(row);
    if (!sourceHash) return row;
    hasScreenshots = true;
    const { toolImageSourceHash: _elision, ...rest } = row;
    return { ...rest, content: { screenshot: sourceHash } };
  });
  return hasScreenshots ? cliHash(projected) : undefined;
}

const elided = row => row.content === TOOL_IMAGE_SUPERSEDED_TEXT && toolImageSourceHash(row);

/** A warm session only needs to recognize its history, not replay its contents. */
export function cliHistoryReceipt(messages, allowScreenshotElision = true) {
  return {
    length: messages.length,
    hash: cliHash(messages),
    screenshotHash: allowScreenshotElision ? cliScreenshotPrefixHash(messages) : undefined,
    hasElision: allowScreenshotElision && messages.some(elided),
  };
}

/** Compare an adapter's live rows or compact receipt against the same prefix. */
export function cliHistoryPrefixMatches(before, after, { allowScreenshotElision = true } = {}) {
  if (after.length < before.length) return false;
  const prefix = after.slice(0, before.length);
  const rows = Array.isArray(before);
  if (cliHash(prefix) === (rows ? cliHash(before) : before.hash)) return true;
  if (!allowScreenshotElision || !(prefix.some(elided) || (rows ? before.some(elided) : before.hasElision))) return false;
  const hash = cliScreenshotPrefixHash(prefix);
  return Boolean(hash && hash === (rows ? cliScreenshotPrefixHash(before) : before.screenshotHash));
}

/** Checks the canonical prefix and the pending tool handoff before native history verification. */
export function checkpointMatches(record, fingerprint, messages) {
  if (record?.clean !== true || record.fingerprint !== fingerprint || !Number.isSafeInteger(record.acceptedCount)
    || record.acceptedCount <= 0 || record.acceptedCount >= messages.length) return false;
  const prefix = messages.slice(0, record.acceptedCount);
  if (cliHash(prefix) !== record.acceptedHash
    && (record.nativeCoding || !record.acceptedScreenshotHash
      || cliScreenshotPrefixHash(prefix) !== record.acceptedScreenshotHash)) return false;
  const appended = messages.slice(record.acceptedCount);
  if (!record.pendingCalls?.length) return appended.every(row => row.role === 'user');
  // A handoff snapshot ends before execution. Resume only when Minnow has
  // recorded every result; never guess whether an interrupted write ran.
  const pending = new Set(record.pendingCalls);
  let resultSeen = false;
  for (const row of appended) {
    if (row.role === 'tool') {
      if (!pending.delete(row.tool_call_id) || typeof row.content !== 'string') return false;
      resultSeen = true;
    } else if (row.role === 'user') {
      const imageResult = resultSeen && Array.isArray(row.content) && row.content.some(part => part.type === 'image_url');
      if (pending.size && !imageResult) return false;
    } else return false;
  }
  return pending.size === 0;
}
