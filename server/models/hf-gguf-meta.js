/**
 * GGUF header facts for a file that is still on Hugging Face.
 *
 * Discover used to judge fit from the download size alone. That is wrong for the models that
 * matter most: Qwen4-35B-A3B's 32 GB download carries an 11 GB n-gram embedding table that
 * llama.cpp never puts on the GPU, plus 18 GB of MoE experts that can live in system RAM at a
 * small speed cost. The tensor index that says so sits in the first few MB of each shard, so
 * this reads exactly those bytes with HTTP range requests and parses them with the same
 * parser the local loader uses.
 */

import { addShardTensorBytes, parseGgufHeaderFromSource } from './gguf-metadata.js';
import { resolveHfTokenAsync, validateRepoFilePath } from './hf-client.js';
import { parseSplitGgufFilename, splitGgufShardName } from './split-gguf.js';
import { validateRepoId } from './validate.js';

/** First request size; most headers fit, the 248k-token Qwen vocabularies need a few more. */
const FIRST_RANGE_BYTES = 4 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
const CACHE_LIMIT = 128;

/** @type {Map<string, Promise<import('./gguf-metadata.js').GgufMetadata>>} */
const cache = new Map();

/**
 * @param {string} url
 * @param {string | undefined} token
 * @param {number} start
 * @param {number} end inclusive
 * @returns {Promise<{ bytes: Buffer, total: number | null }>}
 */
async function fetchRange(url, token, start, end) {
  /** @type {Record<string, string>} */
  const headers = { 'User-Agent': 'Minnow/1.0', Range: `bytes=${start}-${end}` };
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(url, { headers, redirect: 'follow', signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (res.status !== 206 && res.status !== 200) {
    if (res.body) await res.body.cancel().catch(() => {});
    throw new Error(`Hugging Face range read failed (${res.status})`);
  }
  const total = Number(/\/(\d+)$/.exec(res.headers.get('content-range') ?? '')?.[1]) || null;
  if (res.status === 200) {
    // The server ignored Range. Read only what we asked for and drop the rest.
    const reader = res.body?.getReader();
    const chunks = [];
    let have = 0;
    while (reader && have < end - start + 1) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      have += value.length;
    }
    await reader?.cancel().catch(() => {});
    return { bytes: Buffer.concat(chunks).subarray(0, end - start + 1), total };
  }
  return { bytes: Buffer.from(await res.arrayBuffer()), total };
}

/**
 * A FileHandle-shaped byte source over HTTP: keeps the prefix it has fetched and asks only for
 * the missing tail, so the parser's doubling reads cost one round trip each, not a re-download.
 * @param {string} url
 * @param {string | undefined} token
 */
async function openRemoteSource(url, token) {
  const first = await fetchRange(url, token, 0, FIRST_RANGE_BYTES - 1);
  let prefix = first.bytes;
  const size = first.total ?? prefix.length;
  return {
    size,
    /**
     * @param {Buffer} buffer
     * @param {number} offset
     * @param {number} length
     * @param {number} position
     */
    async read(buffer, offset, length, position) {
      const want = Math.min(size, position + length);
      if (want > prefix.length) {
        const more = await fetchRange(url, token, prefix.length, want - 1);
        prefix = Buffer.concat([prefix, more.bytes]);
      }
      const bytesRead = Math.max(0, Math.min(length, prefix.length - position));
      prefix.copy(buffer, offset, position, position + bytesRead);
      return { bytesRead };
    },
  };
}

/**
 * @param {string} repoId
 * @param {string} filename
 * @param {string | undefined} token
 */
async function readRemoteHeader(repoId, filename, token) {
  const url = `https://huggingface.co/${repoId}/resolve/main/${encodeURI(filename)}`;
  const source = await openRemoteSource(url, token);
  return parseGgufHeaderFromSource(source, source.size);
}

/**
 * Whole-model header facts for a Hugging Face GGUF: shard 00001's header plus every sibling
 * shard's tensor bytes, the same shape readSplitGgufMetadata returns for a local file.
 * Memoized per repo + file for the life of the server.
 * @param {string} repoIdRaw
 * @param {string} filenameRaw
 */
export async function readHubGgufMetadata(repoIdRaw, filenameRaw) {
  const repoId = validateRepoId(repoIdRaw);
  const filename = validateRepoFilePath(filenameRaw);
  if (!/\.gguf$/i.test(filename)) throw new Error('Not a GGUF file');
  const key = `${repoId}\u0000${filename}`;
  const hit = cache.get(key);
  if (hit) return hit;

  const pending = (async () => {
    const token = await resolveHfTokenAsync();
    const head = await readRemoteHeader(repoId, filename, token);
    const parsed = parseSplitGgufFilename(filename);
    if (!(head.splitCount > 1) || !parsed || parsed.index !== 1) return head;
    let merged = { ...head, fileSizeBytes: head.fileSizeBytes };
    for (let index = 2; index <= head.splitCount; index += 1) {
      const shard = await readRemoteHeader(repoId, splitGgufShardName(parsed, index, head.splitCount), token);
      merged = addShardTensorBytes(merged, shard);
      merged.fileSizeBytes += shard.fileSizeBytes;
    }
    return merged;
  })();
  if (cache.size >= CACHE_LIMIT) cache.delete(cache.keys().next().value);
  cache.set(key, pending);
  pending.catch(() => cache.delete(key));
  return pending;
}

export function clearHubGgufMetadataCache() {
  cache.clear();
}
