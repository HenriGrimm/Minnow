/**
 * DFlash-2 assistants: the small draft model Splash pairs with each family.
 *
 * Which repository a family uses comes from the installed release, never from a
 * list here. An assistant is downloaded once at one commit, checked file by file
 * against Hugging Face's SHA-256, shared by every model of the family, and
 * deleted when the last of them is.
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { writeFileAtomic } from '../../runtime/atomic-file.js';
import { volumeOf } from '../../runtime/disk-space.js';
import { runProcess } from '../../process-runner.js';
import { withModelArtifactAccess } from '../artifact-access.js';
import { resolveHfHubCacheDir } from '../cached.js';
import { downloadHfRepoFile, fetchRepoSnapshot } from '../hf-client.js';
import { getModelsRoot } from '../paths.js';
import { validateRepoId } from '../validate.js';

const RECORD = 'assistant.json';
const DESCRIBE_TTL_MS = 10 * 60_000;

/** @type {Map<string, { at: number, value: Promise<AssistantDescription> }>} */
const described = new Map();
/** @type {Map<string, Promise<InstalledAssistant>>} */
const downloads = new Map();

/** @typedef {{ name: string, size: number, sha256: string | null }} AssistantFile */
/** @typedef {{ repo: string, revision: string, files: AssistantFile[], sizeBytes: number }} AssistantDescription */
/** @typedef {AssistantDescription & { dir: string }} InstalledAssistant */

export function getAssistantsRoot() {
  return path.join(getModelsRoot(), 'assistants');
}
const repoDir = (repo) => path.join(getAssistantsRoot(), validateRepoId(repo).replace(/\//g, '--'));

export function resetAssistantsForTests() {
  described.clear();
  downloads.clear();
}

/** The files a DFlash-2 draft directory needs. Everything else in the repository is documentation. */
function draftFiles(files) {
  return files.filter((file) => file.name === 'config.json' || (/\.safetensors(?:\.index\.json)?$/.test(file.name) && !file.name.includes('/')));
}

/**
 * The commit and size an install would download now.
 * @param {string} repo
 * @returns {Promise<AssistantDescription>}
 */
export function describeAssistant(repo) {
  validateRepoId(repo);
  const known = described.get(repo);
  if (known && Date.now() - known.at < DESCRIBE_TTL_MS) return known.value;
  const value = fetchRepoSnapshot(repo).then(({ revision, files }) => {
    const wanted = draftFiles(files);
    const weights = wanted.filter((file) => file.name.endsWith('.safetensors'));
    if (!weights.length || !wanted.some((file) => file.name === 'config.json')) {
      throw new Error(`${repo} does not hold a DFlash-2 assistant.`);
    }
    if (weights.some((file) => !file.sha256)) throw new Error(`${repo} publishes no checksum for its weights.`);
    return { repo, revision, files: wanted, sizeBytes: wanted.reduce((sum, file) => sum + file.size, 0) };
  });
  described.set(repo, { at: Date.now(), value });
  value.catch(() => described.delete(repo));
  return value;
}

/**
 * The installed assistant, found without the network. Null when a file is
 * missing or has changed since verification, so the next download repairs it.
 * @param {string} repo
 * @returns {Promise<InstalledAssistant | null>}
 */
export async function findInstalledAssistant(repo) {
  const root = repoDir(repo);
  for (const name of await fsp.readdir(root).catch(() => [])) {
    const dir = path.join(root, name);
    let record;
    try {
      record = JSON.parse(await fsp.readFile(path.join(dir, RECORD), 'utf8'));
    } catch { continue; }
    if (record?.repo !== repo || !Array.isArray(record.files) || !record.files.length) continue;
    if (!record.files.some((file) => file.name === 'config.json')
      || !record.files.some((file) => file.name.endsWith('.safetensors') && file.sha256)
      || draftFiles(record.files).length !== record.files.length) continue;
    const whole = await Promise.all(record.files.map((file) => fsp.stat(path.join(dir, file.name))
      .then((stat) => stat.size === file.size && (file.mtimeMs == null || stat.mtimeMs === file.mtimeMs), () => false)));
    if (whole.every(Boolean)) return { ...record, dir };
  }
  return null;
}

async function sha256File(file, signal) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(file, { signal })) hash.update(chunk);
  return hash.digest('hex');
}

/**
 * Clone a file another tool already downloaded to the Hugging Face cache. A copy-on-write
 * clone on the same APFS volume takes no extra space. Across volumes it would be a second copy,
 * so the file is downloaded there instead. `cp -c`, because Node cannot ask macOS for a clone.
 */
async function cloneFromHubCache(repo, revision, file, dest) {
  const source = path.join(resolveHfHubCacheDir(), `models--${repo.replace(/\//g, '--')}`, 'snapshots', revision, file.name);
  try {
    if (process.platform !== 'darwin' || (await fsp.stat(source)).size !== file.size) return false;
    await fsp.mkdir(path.dirname(dest), { recursive: true });
    const real = await fsp.realpath(source);
    if (await volumeOf(real) !== await volumeOf(dest)) return false;
    return (await runProcess('/bin/cp', ['-c', real, dest], { timeout: 60_000, signal: null })).code === 0;
  } catch {
    await fsp.rm(dest, { force: true }).catch(() => {});
    return false;
  }
}

/**
 * Download an assistant if it is not installed. Concurrent callers share one download.
 * @param {string} repo
 * @param {{ signal?: AbortSignal, onProgress?: (received: number, total: number) => void }} [opts]
 * @returns {Promise<InstalledAssistant>}
 */
export async function ensureAssistant(repo, opts = {}) {
  const installed = await findInstalledAssistant(repo);
  if (installed) return installed;
  const running = downloads.get(repo);
  if (running) return running;
  const pending = downloadAssistant(repo, opts).finally(() => downloads.delete(repo));
  downloads.set(repo, pending);
  return pending;
}

async function downloadAssistant(repo, { signal, onProgress }) {
  const wanted = await describeAssistant(repo);
  const dir = path.join(repoDir(repo), wanted.revision.slice(0, 12));
  return withModelArtifactAccess([dir], false, async () => {
    let done = 0;
    for (const file of wanted.files) {
      signal?.throwIfAborted();
      const dest = path.join(dir, file.name);
      const present = file.sha256 && await fsp.stat(dest).then((stat) => stat.size === file.size, () => false);
      if (!present) {
        await fsp.rm(dest, { force: true });
        if (!await cloneFromHubCache(repo, wanted.revision, file, dest)) {
          await downloadHfRepoFile({
            repoId: repo, filename: file.name, destPath: dest, revision: wanted.revision, signal,
            ...(file.sha256 ? { sha256: file.sha256 } : {}),
            onProgress: (received) => onProgress?.(done + received, wanted.sizeBytes),
          });
        } else if (file.sha256 && await sha256File(dest, signal) !== file.sha256) {
          await fsp.rm(dest, { force: true });
          throw new Error(`The cached copy of ${repo} is damaged. Try again to download it.`);
        }
      } else if (file.sha256 && await sha256File(dest, signal) !== file.sha256) {
        // Left by an install that never finished its record.
        await fsp.rm(dest, { force: true });
        throw new Error(`${file.name} from ${repo} was damaged and has been removed. Try again.`);
      }
      done += file.size;
      onProgress?.(done, wanted.sizeBytes);
    }
    const files = await Promise.all(wanted.files.map(async (file) => ({
      ...file, mtimeMs: (await fsp.stat(path.join(dir, file.name))).mtimeMs,
    })));
    const record = { ...wanted, files, installedAt: new Date().toISOString() };
    await writeFileAtomic(path.join(dir, RECORD), `${JSON.stringify(record, null, 2)}\n`);
    return { ...record, dir };
  });
}

/** @returns {Promise<InstalledAssistant[]>} */
export async function listAssistants() {
  const found = [];
  for (const name of await fsp.readdir(getAssistantsRoot()).catch(() => [])) {
    const repo = name.replace('--', '/');
    const installed = await findInstalledAssistant(repo).catch(() => null);
    if (installed) found.push(installed);
  }
  return found;
}

/** Remove what a cancelled download left. An installed assistant, or one still downloading, stays. */
export async function discardPartialAssistant(repo) {
  if (downloads.has(repo) || await findInstalledAssistant(repo)) return;
  await fsp.rm(repoDir(repo), { recursive: true, force: true }).catch(() => {});
}

/**
 * Delete assistants no remaining model needs.
 * @param {Set<string>} needed Repositories still in use.
 * @returns {Promise<{ removed: string[], freedBytes: number }>}
 */
export async function pruneAssistants(needed) {
  const removed = [];
  let freedBytes = 0;
  for (const assistant of await listAssistants()) {
    if (needed.has(assistant.repo) || downloads.has(assistant.repo)) continue;
    const root = repoDir(assistant.repo);
    try {
      await withModelArtifactAccess([root], true, () => fsp.rm(root, { recursive: true, force: true }));
      removed.push(assistant.repo);
      freedBytes += assistant.sizeBytes;
    } catch { /* In use by a load that is starting. The next deletion tries again. */ }
  }
  return { removed, freedBytes };
}
