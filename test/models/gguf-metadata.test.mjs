import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import {
  clearGgufMetadataCache,
  countHybridFullAttentionLayers,
  parseGgufHeader,
  readGgufMetadata,
  readSplitGgufMetadata,
} from '../../server/models/gguf-metadata.js';

const TYPE = { UINT32: 4, STRING: 8, ARRAY: 9, BOOL: 7 };
/** ggml type ids used below. */
const GGML_Q4_K = 12;
const GGML_F32 = 0;

function u32(value) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(value);
  return b;
}

function u64(value) {
  const b = Buffer.alloc(8);
  b.writeBigUInt64LE(BigInt(value));
  return b;
}

function gstring(value) {
  const bytes = Buffer.from(value, 'utf8');
  return Buffer.concat([u64(bytes.length), bytes]);
}

function kvU32(key, value) {
  return Buffer.concat([gstring(key), u32(TYPE.UINT32), u32(value)]);
}

function kvString(key, value) {
  return Buffer.concat([gstring(key), u32(TYPE.STRING), gstring(value)]);
}

function kvBoolArray(key, values) {
  const items = Buffer.from(values.map((v) => (v ? 1 : 0)));
  return Buffer.concat([gstring(key), u32(TYPE.ARRAY), u32(TYPE.BOOL), u64(values.length), items]);
}

function kvStringArray(key, values) {
  return Buffer.concat([
    gstring(key),
    u32(TYPE.ARRAY),
    u32(TYPE.STRING),
    u64(values.length),
    ...values.map(gstring),
  ]);
}

function tensor(name, dims, type) {
  return Buffer.concat([
    gstring(name),
    u32(dims.length),
    ...dims.map(u64),
    u32(type),
    u64(0),
  ]);
}

/** Assemble a GGUF v3 header (no weight data — the parser never reads past the index). */
function buildGguf({ kv, tensors }) {
  return Buffer.concat([
    Buffer.from('GGUF', 'ascii'),
    u32(3),
    u64(tensors.length),
    u64(kv.length),
    ...kv,
    ...tensors,
  ]);
}

let tmpDir = '';

before(async () => {
  tmpDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'minnow-gguf-'));
});

after(async () => {
  clearGgufMetadataCache();
  await fsp.rm(tmpDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

async function writeGguf(name, spec) {
  const filePath = path.join(tmpDir, name);
  await fsp.writeFile(filePath, buildGguf(spec));
  return filePath;
}

describe('gguf metadata', () => {
  it('reads the Qwen4 tokenizer independently of the shared qwen4exp architecture', async () => {
    const filePath = await writeGguf('qwen4.gguf', {
      kv: [
        kvString('general.architecture', 'qwen4exp'),
        kvString('tokenizer.ggml.pre', 'qwen4'),
        kvU32('split.count', 2),
      ],
      tensors: [],
    });
    const meta = await parseGgufHeader(filePath);
    assert.equal(meta.arch, 'qwen4exp');
    assert.equal(meta.tokenizerPre, 'qwen4');
    assert.equal(meta.splitCount, 2);
  });

  it('reads attention geometry and per-role tensor bytes', async () => {
    const filePath = await writeGguf('llama.gguf', {
      kv: [
        kvString('general.architecture', 'llama'),
        kvU32('llama.block_count', 32),
        kvU32('llama.embedding_length', 4096),
        kvU32('llama.attention.head_count', 32),
        kvU32('llama.attention.head_count_kv', 8),
        kvU32('llama.context_length', 131072),
        // Long string arrays must be walked without being collected.
        kvStringArray('tokenizer.ggml.tokens', ['a', 'b', 'c']),
      ],
      tensors: [
        tensor('token_embd.weight', [4096, 128256], GGML_Q4_K),
        tensor('output_norm.weight', [4096], GGML_F32),
        tensor('blk.0.attn_q.weight', [4096, 4096], GGML_Q4_K),
      ],
    });

    const meta = await parseGgufHeader(filePath);
    assert.equal(meta.arch, 'llama');
    assert.equal(meta.nLayers, 32);
    assert.equal(meta.nKvHeads, 8);
    // No key_length in the header, so head size falls out of embedding / head count.
    assert.equal(meta.headDim, 128);
    assert.equal(meta.nVocab, 128256);
    assert.equal(meta.splitCount, 1);

    // Q4_K packs 256 elements into 144 bytes.
    assert.equal(meta.layerBytes, ((4096 * 4096) / 256) * 144);
    assert.equal(meta.fixedBytes, ((4096 * 128256) / 256) * 144 + 4096 * 4);
  });

  it('prefers an explicit key_length over embedding / head count', async () => {
    const filePath = await writeGguf('keylen.gguf', {
      kv: [
        kvString('general.architecture', 'gemma3'),
        kvU32('gemma3.block_count', 48),
        kvU32('gemma3.embedding_length', 3840),
        kvU32('gemma3.attention.head_count', 16),
        kvU32('gemma3.attention.head_count_kv', 8),
        kvU32('gemma3.attention.key_length', 256),
      ],
      tensors: [],
    });

    const meta = await parseGgufHeader(filePath);
    assert.equal(meta.headDim, 256);
  });

  it('reads a per-layer sliding-window pattern as an exact full-attention count', async () => {
    // 6 blocks, every third one full attention: [swa, swa, full, swa, swa, full].
    const filePath = await writeGguf('swa.gguf', {
      kv: [
        kvString('general.architecture', 'gemma4'),
        kvU32('gemma4.block_count', 6),
        kvU32('gemma4.embedding_length', 2816),
        kvU32('gemma4.attention.head_count', 16),
        kvU32('gemma4.attention.head_count_kv', 8),
        kvU32('gemma4.attention.key_length', 512),
        kvU32('gemma4.attention.key_length_swa', 256),
        kvU32('gemma4.attention.sliding_window', 1024),
        kvBoolArray('gemma4.attention.sliding_window_pattern', [
          true,
          true,
          false,
          true,
          true,
          false,
        ]),
      ],
      tensors: [],
    });

    const meta = await parseGgufHeader(filePath);
    assert.equal(meta.nFullAttentionLayers, 2);
    assert.equal(meta.swaWindow, 1024);
    assert.equal(meta.swaHeadDim, 256);
  });

  it('reads a scalar sliding-window pattern as a period', async () => {
    const filePath = await writeGguf('swa-scalar.gguf', {
      kv: [
        kvString('general.architecture', 'gemma3'),
        kvU32('gemma3.block_count', 48),
        kvU32('gemma3.embedding_length', 3840),
        kvU32('gemma3.attention.head_count', 16),
        kvU32('gemma3.attention.head_count_kv', 8),
        kvU32('gemma3.attention.sliding_window', 1024),
        kvU32('gemma3.attention.sliding_window_pattern', 6),
      ],
      tensors: [],
    });

    const meta = await parseGgufHeader(filePath);
    assert.equal(meta.swaPeriod, 6);
    assert.equal(meta.nFullAttentionLayers, 0);
  });

  it('reads Qwen3.5 full_attention_interval as a hybrid period', async () => {
    const filePath = await writeGguf('qwen35-9b.gguf', {
      kv: [
        kvString('general.architecture', 'qwen35'),
        kvU32('qwen35.block_count', 32),
        kvU32('qwen35.embedding_length', 4096),
        kvU32('qwen35.attention.head_count', 16),
        kvU32('qwen35.attention.head_count_kv', 4),
        kvU32('qwen35.attention.key_length', 256),
        kvU32('qwen35.context_length', 262144),
        kvU32('qwen35.full_attention_interval', 4),
      ],
      tensors: [tensor('token_embd.weight', [4096, 248320], GGML_Q4_K)],
    });

    const meta = await parseGgufHeader(filePath);
    assert.equal(meta.arch, 'qwen35');
    assert.equal(meta.fullAttentionInterval, 4);
    assert.equal(meta.swaPeriod, 4);
    // 32-layer 3:1 hybrid: layers 3,7,...,31 are full attention.
    assert.equal(meta.nFullAttentionLayers, 8);
  });

  it('counts the MTP block as full attention on top of the hybrid trunk', async () => {
    const filePath = await writeGguf('qwen35-27b-mtp.gguf', {
      kv: [
        kvString('general.architecture', 'qwen35'),
        kvU32('qwen35.block_count', 65),
        kvU32('qwen35.embedding_length', 5120),
        kvU32('qwen35.attention.head_count', 24),
        kvU32('qwen35.attention.head_count_kv', 4),
        kvU32('qwen35.attention.key_length', 256),
        kvU32('qwen35.full_attention_interval', 4),
        kvU32('qwen35.nextn_predict_layers', 1),
      ],
      tensors: [],
    });

    const meta = await parseGgufHeader(filePath);
    // 16 full-attention layers in the 64-block trunk plus one dense MTP block.
    assert.equal(meta.nFullAttentionLayers, 17);
    // Surfaced so the Load tab can offer `--spec-type draft-mtp` for this model only.
    assert.equal(meta.nextnPredictLayers, 1);
  });

  it('reports no MTP heads when the header does not declare them', async () => {
    const filePath = await writeGguf('qwen35-no-mtp.gguf', {
      kv: [
        kvString('general.architecture', 'qwen35'),
        kvU32('qwen35.block_count', 32),
        kvU32('qwen35.embedding_length', 4096),
        kvU32('qwen35.attention.head_count', 32),
        kvU32('qwen35.attention.head_count_kv', 4),
        kvU32('qwen35.attention.key_length', 256),
        kvU32('qwen35.full_attention_interval', 4),
      ],
      tensors: [],
    });

    const meta = await parseGgufHeader(filePath);
    assert.equal(meta.nextnPredictLayers, 0);
  });

  it('counts linear-attention layers from ssm tensors when the interval key is missing', async () => {
    const filePath = await writeGguf('qwen35-ssm-probe.gguf', {
      kv: [
        kvString('general.architecture', 'qwen35'),
        kvU32('qwen35.block_count', 4),
        kvU32('qwen35.embedding_length', 4096),
        kvU32('qwen35.attention.head_count', 16),
        kvU32('qwen35.attention.head_count_kv', 4),
        kvU32('qwen35.attention.key_length', 256),
      ],
      tensors: [
        tensor('blk.0.ssm_conv1d.weight', [4, 4], GGML_F32),
        tensor('blk.1.ssm_conv1d.weight', [4, 4], GGML_F32),
        tensor('blk.2.ssm_conv1d.weight', [4, 4], GGML_F32),
        tensor('blk.3.attn_q.weight', [4096, 4096], GGML_Q4_K),
      ],
    });

    const meta = await parseGgufHeader(filePath);
    assert.equal(meta.nFullAttentionLayers, 1);
  });

  it('matches llama.cpp hybrid counting for trunk + MTP', () => {
    assert.equal(countHybridFullAttentionLayers(32, 4), 8);
    assert.equal(countHybridFullAttentionLayers(64, 4), 16);
    assert.equal(countHybridFullAttentionLayers(65, 4, 1), 17);
  });

  it('returns null for a file that is not GGUF instead of throwing', async () => {
    const filePath = path.join(tmpDir, 'junk.gguf');
    await fsp.writeFile(filePath, Buffer.from('not a model at all', 'utf8'));
    assert.equal(await readGgufMetadata(filePath), null);
  });

  it('returns null for a missing path and for non-gguf suffixes', async () => {
    assert.equal(await readGgufMetadata(path.join(tmpDir, 'nope.gguf')), null);
    assert.equal(await readGgufMetadata(path.join(tmpDir, 'llama.safetensors')), null);
  });

  it('keeps the n-gram embedding table out of fixedBytes and counts expert tensors', async () => {
    const filePath = await writeGguf('ple-moe.gguf', {
      kv: [
        kvString('general.architecture', 'qwen4exp'),
        kvU32('qwen4exp.block_count', 1),
        kvU32('qwen4exp.attention.head_count', 16),
        kvU32('qwen4exp.attention.head_count_kv', 2),
        kvU32('qwen4exp.attention.key_length', 256),
        kvU32('qwen4exp.attention.indexer.key_length', 128),
      ],
      tensors: [
        tensor('token_embd.weight', [2048, 1024], GGML_F32),
        tensor('per_layer_token_embd.weight', [128, 4096], GGML_F32),
        tensor('blk.0.attn_q.weight', [2048, 256], GGML_F32),
        tensor('blk.0.ffn_up_exps.weight', [2048, 64, 8], GGML_F32),
        tensor('blk.0.ffn_down_exps.weight', [64, 2048, 8], GGML_F32),
      ],
    });
    const meta = await parseGgufHeader(filePath);
    assert.equal(meta.fixedBytes, 2048 * 1024 * 4);
    assert.equal(meta.hostResidentBytes, 128 * 4096 * 4);
    assert.equal(meta.expertBytes, 2 * 2048 * 64 * 8 * 4);
    assert.equal(meta.layerBytes, 2048 * 256 * 4 + meta.expertBytes);
    assert.equal(meta.indexerKeyLength, 128);
    assert.equal(meta.tokenEmbdBytes, 2048 * 1024 * 4);
    assert.equal(meta.outputBytes, 0, 'no output.weight: embeddings are tied');
  });

  it('records a separate output layer, so the input embedding can stay on the CPU', async () => {
    const filePath = await writeGguf('untied.gguf', {
      kv: [kvString('general.architecture', 'llama'), kvU32('llama.block_count', 1)],
      tensors: [
        tensor('token_embd.weight', [256, 1000], GGML_F32),
        tensor('output.weight', [256, 1000], GGML_F32),
        tensor('output_norm.weight', [256], GGML_F32),
      ],
    });
    const meta = await parseGgufHeader(filePath);
    assert.equal(meta.tokenEmbdBytes, 256 * 1000 * 4);
    assert.equal(meta.outputBytes, 256 * 1000 * 4);
    assert.equal(meta.fixedBytes, 2 * 256 * 1000 * 4 + 256 * 4);
  });

  it('measures the last block, the MTP layer, even when it straddles shards', async () => {
    const first = await writeGguf('Mtp-00001-of-00002.gguf', {
      kv: [
        kvString('general.architecture', 'qwen35'),
        kvU32('qwen35.block_count', 2),
        kvU32('qwen35.nextn_predict_layers', 1),
        kvU32('split.count', 2),
      ],
      tensors: [
        tensor('blk.0.attn_q.weight', [64, 64], GGML_F32),
        tensor('blk.1.attn_q.weight', [64, 32], GGML_F32),
      ],
    });
    await writeGguf('Mtp-00002-of-00002.gguf', {
      kv: [kvU32('split.count', 2)],
      tensors: [tensor('blk.1.ffn_up.weight', [64, 16], GGML_F32)],
    });
    const head = await readGgufMetadata(first);
    assert.equal(head.lastBlockIndex, 1);
    assert.equal(head.lastBlockBytes, 64 * 32 * 4);
    const whole = await readSplitGgufMetadata(first);
    assert.equal(whole.lastBlockBytes, 64 * 32 * 4 + 64 * 16 * 4);
  });

  it('adds every shard\'s tensor bytes for a split GGUF, including a PLE-only shard', async () => {
    const first = await writeGguf('Split-00001-of-00002.gguf', {
      kv: [
        kvString('general.architecture', 'qwen4exp'),
        kvU32('qwen4exp.block_count', 1),
        kvU32('qwen4exp.attention.head_count', 16),
        kvU32('qwen4exp.context_length', 1048576),
        kvU32('split.count', 2),
      ],
      tensors: [
        tensor('token_embd.weight', [2048, 1024], GGML_F32),
        tensor('blk.0.ffn_up_exps.weight', [2048, 64, 8], GGML_F32),
      ],
    });
    await writeGguf('Split-00002-of-00002.gguf', {
      kv: [kvU32('split.count', 2)],
      tensors: [tensor('per_layer_token_embd.weight', [128, 4096], GGML_F32)],
    });
    const head = await readGgufMetadata(first);
    const whole = await readSplitGgufMetadata(first);
    assert.equal(head.hostResidentBytes, 0);
    assert.equal(whole.hostResidentBytes, 128 * 4096 * 4);
    assert.equal(whole.expertBytes, 2048 * 64 * 8 * 4);
    assert.equal(whole.fixedBytes, head.fixedBytes);
    assert.equal(whole.trainCtx, 1048576);
  });

  it('memoizes on path, size, and mtime', async () => {
    const filePath = path.join(tmpDir, 'llama.gguf');
    const first = await readGgufMetadata(filePath);
    const second = await readGgufMetadata(filePath);
    assert.ok(first);
    assert.equal(first, second);
  });
});
