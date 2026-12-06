import assert from 'node:assert/strict';
import { after, afterEach, before, describe, it } from 'node:test';

import { clearHubGgufMetadataCache, readHubGgufMetadata } from '../../server/models/hf-gguf-meta.js';

const TYPE = { UINT32: 4, STRING: 8, ARRAY: 9 };
const GGML_F32 = 0;

const u32 = (value) => { const b = Buffer.alloc(4); b.writeUInt32LE(value); return b; };
const u64 = (value) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(value)); return b; };
const gstring = (value) => { const bytes = Buffer.from(value, 'utf8'); return Buffer.concat([u64(bytes.length), bytes]); };
const kvU32 = (key, value) => Buffer.concat([gstring(key), u32(TYPE.UINT32), u32(value)]);
const kvString = (key, value) => Buffer.concat([gstring(key), u32(TYPE.STRING), gstring(value)]);
const kvStringArray = (key, values) =>
  Buffer.concat([gstring(key), u32(TYPE.ARRAY), u32(TYPE.STRING), u64(values.length), ...values.map(gstring)]);
const tensor = (name, dims, type) =>
  Buffer.concat([gstring(name), u32(dims.length), ...dims.map(u64), u32(type), u64(0)]);
const buildGguf = ({ kv, tensors }) =>
  Buffer.concat([Buffer.from('GGUF', 'ascii'), u32(3), u64(tensors.length), u64(kv.length), ...kv, ...tensors]);

/** Pads a header with fake weight bytes, so Content-Range reports a realistic shard size. */
const withWeights = (header, weightBytes) => Buffer.concat([header, Buffer.alloc(weightBytes)]);

const REPO = 'acme/Big-GGUF';
/** @type {Map<string, Buffer>} */
const files = new Map();
/** @type {{ url: string, range: string | null, auth: string | null }[]} */
let requests = [];
const realFetch = globalThis.fetch;
const realToken = process.env.HF_TOKEN;

before(() => {
  // A token in the environment keeps the reader away from the real Minnow config.
  process.env.HF_TOKEN = 'hf_test_token';
  globalThis.fetch = async (url, init = {}) => {
    const range = init.headers?.Range ?? null;
    requests.push({ url: String(url), range, auth: init.headers?.Authorization ?? null });
    const name = decodeURI(String(url).split(`/${REPO}/resolve/main/`)[1] ?? '');
    const body = files.get(name);
    if (!body) return new Response('missing', { status: 404 });
    const [, start, end] = /bytes=(\d+)-(\d+)/.exec(range ?? '') ?? [];
    const from = Number(start);
    const to = Math.min(body.length - 1, Number(end));
    return new Response(body.subarray(from, to + 1), {
      status: 206,
      headers: { 'Content-Range': `bytes ${from}-${to}/${body.length}` },
    });
  };
});

after(() => {
  globalThis.fetch = realFetch;
  if (realToken === undefined) delete process.env.HF_TOKEN;
  else process.env.HF_TOKEN = realToken;
});

afterEach(() => {
  clearHubGgufMetadataCache();
  files.clear();
  requests = [];
});

describe('hub gguf metadata', () => {
  it('reads a split model from range requests and sums every shard', async () => {
    // A vocabulary large enough that the header outgrows the first 4 MB request.
    const vocab = Array.from({ length: 320_000 }, (_, i) => `token_${i}_padding`);
    files.set('Q4/Model-00001-of-00002.gguf', withWeights(buildGguf({
      kv: [
        kvString('general.architecture', 'qwen4exp'),
        kvU32('qwen4exp.block_count', 1),
        kvU32('qwen4exp.attention.head_count', 16),
        kvU32('qwen4exp.attention.head_count_kv', 2),
        kvU32('qwen4exp.attention.key_length', 256),
        kvU32('qwen4exp.context_length', 1048576),
        kvU32('split.count', 2),
        kvStringArray('tokenizer.ggml.tokens', vocab),
      ],
      tensors: [
        tensor('token_embd.weight', [2048, 1024], GGML_F32),
        tensor('blk.0.ffn_up_exps.weight', [2048, 64, 8], GGML_F32),
      ],
    }), 1_000_000));
    files.set('Q4/Model-00002-of-00002.gguf', withWeights(buildGguf({
      kv: [kvU32('split.count', 2)],
      tensors: [tensor('per_layer_token_embd.weight', [128, 4096], GGML_F32)],
    }), 2_000_000));

    const meta = await readHubGgufMetadata(REPO, 'Q4/Model-00001-of-00002.gguf');
    assert.equal(meta.arch, 'qwen4exp');
    assert.equal(meta.trainCtx, 1048576);
    assert.equal(meta.expertBytes, 2048 * 64 * 8 * 4);
    assert.equal(meta.hostResidentBytes, 128 * 4096 * 4, 'the second shard\'s n-gram table counts');
    assert.equal(
      meta.fileSizeBytes,
      files.get('Q4/Model-00001-of-00002.gguf').length + files.get('Q4/Model-00002-of-00002.gguf').length,
    );
    assert.ok(requests.every((r) => r.range && r.auth === 'Bearer hf_test_token'), 'every read is a ranged, authorised request');
    const firstShardReads = requests.filter((r) => r.url.includes('00001-of'));
    assert.ok(firstShardReads.length >= 2, 'the long header needs a follow-up range');
    const starts = firstShardReads.map((r) => Number(/bytes=(\d+)/.exec(r.range)[1]));
    assert.deepEqual(starts, [...starts].sort((a, b) => a - b), 'follow-ups fetch only the missing tail');
    assert.equal(new Set(starts).size, starts.length, 'no byte range is downloaded twice');
  });

  it('memoizes per repo and file', async () => {
    files.set('small.gguf', buildGguf({ kv: [kvString('general.architecture', 'llama')], tensors: [] }));
    await readHubGgufMetadata(REPO, 'small.gguf');
    const count = requests.length;
    await readHubGgufMetadata(REPO, 'small.gguf');
    assert.equal(requests.length, count);
  });

  it('rejects non-GGUF names and unsafe paths before any request', async () => {
    await assert.rejects(readHubGgufMetadata(REPO, 'model.safetensors'), /GGUF/);
    await assert.rejects(readHubGgufMetadata(REPO, '../escape.gguf'));
    await assert.rejects(readHubGgufMetadata('not a repo', 'x.gguf'));
    assert.equal(requests.length, 0);
  });

  it('surfaces a failed read and does not cache it', async () => {
    await assert.rejects(readHubGgufMetadata(REPO, 'gone.gguf'), /404/);
    files.set('gone.gguf', buildGguf({ kv: [kvString('general.architecture', 'llama')], tensors: [] }));
    const meta = await readHubGgufMetadata(REPO, 'gone.gguf');
    assert.equal(meta.arch, 'llama');
  });
});
