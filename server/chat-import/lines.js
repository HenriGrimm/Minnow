import fs from 'node:fs';
import fsp from 'node:fs/promises';
import readline from 'node:readline';
import zlib from 'node:zlib';

/** Codex packs older sessions with Zstandard. */
const isPacked = file => file.endsWith('.zst');

function openText(file, range = {}) {
  const raw = fs.createReadStream(file, isPacked(file) ? {} : range);
  if (!isPacked(file)) return raw;
  const unpack = zlib.createZstdDecompress();
  raw.on('error', error => unpack.destroy(error));
  return raw.pipe(unpack);
}

function parseLine(line) {
  const text = line.trim();
  if (!text.startsWith('{')) return null;
  try { return JSON.parse(text); } catch { return null; }
}

/** Every record of a JSONL file. The app may still be writing its last line, so broken ones are skipped. */
export async function* readRecords(file) {
  const stream = openText(file);
  const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let failure;
  stream.on('error', error => { failure = error; lines.close(); });
  try {
    for await (const line of lines) { const record = parseLine(line); if (record) yield record; }
    if (failure) throw failure;
  } finally { lines.close(); stream.destroy(); }
}

const EDGE_BYTES = 256 * 1024;

/** The records at the start and the end of a file: enough to name a chat without reading all of it. */
export async function readEdges(file, size) {
  const collect = async range => {
    const chunks = [];
    let bytes = 0;
    const stream = openText(file, range);
    for await (const chunk of stream) {
      chunks.push(chunk);
      if ((bytes += chunk.length) >= EDGE_BYTES) break;
    }
    return Buffer.concat(chunks).toString('utf8').split('\n').map(parseLine).filter(Boolean);
  };
  const head = await collect({ end: EDGE_BYTES - 1 });
  const tail = isPacked(file) || size <= EDGE_BYTES ? [] : await collect({ start: Math.max(EDGE_BYTES, size - EDGE_BYTES) });
  return { head, tail };
}

export async function statFile(file) {
  const stat = await fsp.stat(file).catch(() => null);
  return stat?.isFile() ? { size: stat.size, mtimeMs: stat.mtimeMs } : null;
}

/** Adds whole lines at the end in one write, unless the file changed since it was `size` bytes long. */
export async function appendRecords(file, records, size) {
  const handle = await fsp.open(file, 'r+');
  try {
    const stat = await handle.stat();
    if (stat.size !== size) throw new Error('The chat changed while it was being updated.');
    const last = Buffer.alloc(1);
    if (size) await handle.read(last, 0, 1, size - 1);
    const text = records.map(record => JSON.stringify(record)).join('\n');
    await handle.write(Buffer.from(`${size && last[0] !== 10 ? '\n' : ''}${text}\n`), 0, undefined, size);
  } finally { await handle.close(); }
}
