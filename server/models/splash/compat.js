/**
 * Whether Splash can run a checkpoint, asked of the installed release and
 * remembered until the runtime or the files change.
 *
 * A local answer is keyed by the size and modification time of every file it
 * read. A remote one is keyed by the commit it was read at and asked again after
 * a few hours, so a repository that moved is noticed.
 */

import fsp from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from '../../runtime/atomic-file.js';
import { resolveHfTokenAsync } from '../hf-client.js';
import { findSiblingMmproj } from '../llama-args.js';
import { parseSplitGgufFilename, splitGgufShardName } from '../split-gguf.js';
import { askSplash, getSplashRoot, requireActiveSplash } from './runtime.js';

const CACHE_VERSION = 1;
const CACHE_LIMIT = 400;
const REMOTE_TTL_MS = 6 * 60 * 60 * 1000;

const cachePath = () => path.join(getSplashRoot(), 'compatibility.json');

/** @type {{ home: string, entries: Map<string, { at: number, answer: any }> } | null} */
let cache = null;
let saving = Promise.resolve();
/** Identical questions asked at once share one helper process. */
const inFlight = new Map();

async function loadCache() {
  const home = getSplashRoot();
  if (cache?.home === home) return cache.entries;
  let entries = [];
  try {
    const raw = JSON.parse(await fsp.readFile(cachePath(), 'utf8'));
    if (raw.version === CACHE_VERSION && Array.isArray(raw.entries)) entries = raw.entries;
  } catch { /* First use, or an unreadable cache: ask again. */ }
  if (cache?.home === home) return cache.entries;
  cache = { home, entries: new Map(entries) };
  return cache.entries;
}

function saveCache(entries) {
  const file = cachePath();
  const text = JSON.stringify({ version: CACHE_VERSION, entries: [...entries].slice(-CACHE_LIMIT) });
  saving = saving.then(async () => {
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await writeFileAtomic(file, text);
  }).catch((err) => console.warn('[splash] compatibility cache was not saved:', err.message));
  return saving;
}

export function resetSplashCompatibilityForTests() {
  cache = null;
  inFlight.clear();
}

/** Forget every decision, for "Check again". */
export async function clearSplashCompatibility() {
  (await loadCache()).clear();
  await saveCache(cache.entries);
}

/** Every file the engine would read for a local checkpoint. */
export async function describeLocalCheckpoint(modelPath) {
  const target = path.resolve(modelPath);
  const stat = await fsp.stat(target);
  if (stat.isDirectory()) {
    const names = (await fsp.readdir(target, { withFileTypes: true }))
      .filter((entry) => !entry.isDirectory() && /\.(?:safetensors|json|jinja|model)$/i.test(entry.name))
      .map((entry) => entry.name).sort();
    return { format: 'mlx', target, files: null, mmproj: null, read: names.map((name) => path.join(target, name)) };
  }
  const split = parseSplitGgufFilename(target);
  const files = split && split.count > 1
    ? Array.from({ length: split.count }, (_, i) => path.basename(splitGgufShardName(split, i + 1)))
    : [path.basename(target)];
  let mmproj = await findSiblingMmproj(target);
  // Unsloth keeps the projector at the repository root and the weights in a folder per quant.
  if (!mmproj && /^(?:ud-)?i?q\d/i.test(path.basename(path.dirname(target)))) {
    mmproj = await findSiblingMmproj(path.join(path.dirname(path.dirname(target)), path.basename(target)));
  }
  return {
    format: 'gguf', target, files, mmproj,
    read: [...files.map((name) => path.join(path.dirname(target), name)), ...(mmproj ? [mmproj] : [])],
  };
}

async function fingerprint(files) {
  const stats = await Promise.all(files.map(async (file) => {
    const stat = await fsp.stat(file);
    return `${file}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  }));
  return stats.join('|');
}

async function remember(key, ask, ttlMs = 0) {
  const entries = await loadCache();
  const hit = entries.get(key);
  if (hit && (!ttlMs || Date.now() - hit.at < ttlMs)) return hit.answer;
  if (inFlight.has(key)) return inFlight.get(key);
  const pending = (async () => {
    // A failed check is an exception and is never remembered.
    const answer = await ask();
    entries.delete(key);
    entries.set(key, { at: Date.now(), answer });
    while (entries.size > CACHE_LIMIT) entries.delete(entries.keys().next().value);
    void saveCache(entries);
    return answer;
  })().finally(() => inFlight.delete(key));
  inFlight.set(key, pending);
  return pending;
}

/**
 * @typedef {object} SplashAnswer
 * @property {boolean} supported
 * @property {string | null} reason The engine's own words for a refusal.
 * @property {string | null} revision
 * @property {string} [family]
 * @property {boolean} [vision] Splash can load this checkpoint's vision tower or projector.
 * @property {string | null} [vision_note] Why it serves text only.
 * @property {{ original: number, auto: number }} [weight_bytes]
 * @property {number} [memory_budget_bytes]
 * @property {any} [facts]
 */

/**
 * @param {string} modelPath A GGUF file (its first shard when split) or an MLX folder.
 * @returns {Promise<SplashAnswer & { hasProjector: boolean, projector: string | null }>}
 */
export async function inspectLocalModel(modelPath) {
  const { version } = await requireActiveSplash();
  const checkpoint = await describeLocalCheckpoint(modelPath);
  const missing = [];
  for (const file of checkpoint.read) {
    if (!await fsp.stat(file).then(() => true, () => false)) missing.push(path.basename(file));
  }
  if (missing.length) {
    return { supported: false, reason: `Missing ${missing.join(', ')}.`, revision: null, hasProjector: false, projector: null };
  }
  const key = `local|${version}|${checkpoint.target}|${await fingerprint(checkpoint.read)}`;
  const answer = await remember(key, () => askSplash({
    op: 'inspect', target: checkpoint.target,
    ...(checkpoint.files ? { files: checkpoint.files } : {}),
    ...(checkpoint.mmproj ? { mmproj: checkpoint.mmproj } : {}),
  }));
  return { ...answer, hasProjector: Boolean(checkpoint.mmproj), projector: checkpoint.mmproj };
}

/**
 * Read a repository's headers with range requests. No weights are downloaded.
 * @param {{ repoId: string, files?: string[], mmproj?: string | null, revision?: string, signal?: AbortSignal }} target
 * @returns {Promise<SplashAnswer>}
 */
export async function inspectRemoteModel({ repoId, files, mmproj, revision, signal }) {
  const { version } = await requireActiveSplash();
  const key = ['remote', version, repoId, revision ?? 'default', ...(files ?? []), mmproj ?? ''].join('|');
  return remember(key, async () => askSplash({
    op: 'inspect', repo: repoId,
    ...(revision ? { revision } : {}), ...(files?.length ? { files } : {}), ...(mmproj ? { mmproj } : {}),
  }, { token: await resolveHfTokenAsync(), timeoutMs: 120_000, signal }), revision ? 0 : REMOTE_TTL_MS);
}

/** Check a downloaded assistant against the checkpoint it will draft for. */
export async function checkAssistantFits(modelPath, assistantDir) {
  const [{ version }, checkpoint, draft] = await Promise.all([
    requireActiveSplash(), describeLocalCheckpoint(modelPath), describeLocalCheckpoint(assistantDir),
  ]);
  const key = `draft|${version}|${checkpoint.target}|${draft.target}|${await fingerprint([...checkpoint.read, ...draft.read])}`;
  const answer = await remember(key, () => askSplash({
    op: 'inspect', target: checkpoint.target, draft: assistantDir,
    ...(checkpoint.mmproj ? { mmproj: checkpoint.mmproj } : {}),
    ...(checkpoint.files ? { files: checkpoint.files } : {}),
  }));
  return answer.supported ? answer.draft_refusal ?? null : answer.reason;
}
