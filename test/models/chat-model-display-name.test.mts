/**
 * The model name at the top of a chat: the picker's label, never the raw library id.
 */
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { encodeModelSelectKey } from '../../src/lib/model-select-key.ts';
import {
  chatModelDisplayName,
  readableModelId,
  setModelCatalogEntries,
} from '../../src/models/selection.ts';

const QWEN4_ID =
  'gguf:unsloth/Qwen4-35B-A3B-GGUF:85a51187d937d87d799be9a10fa30732ee31432c/UD-IQ4_XS/Qwen4-35B-A3B-UD-IQ4_XS-00001-of-00002.gguf';

describe('chat model display name', () => {
  test('uses the picker label when the catalog lists the model', () => {
    setModelCatalogEntries([
      { value: encodeModelSelectKey('minnow-library', QWEN4_ID), label: 'Qwen4 35B A3B · UD-IQ4_XS' },
    ]);
    assert.equal(
      chatModelDisplayName({ providerId: 'minnow-library', modelId: QWEN4_ID }),
      'Qwen4 35B A3B · UD-IQ4_XS',
    );
    setModelCatalogEntries([]);
  });

  test('falls back to the provider row name, then to a readable form of the id', () => {
    assert.equal(chatModelDisplayName({ providerId: 'lmstudio', modelId: 'qwen/qwen3-8b' }, 'Qwen3 8B'), 'Qwen3 8B');
    assert.equal(
      chatModelDisplayName({ providerId: 'minnow-library', modelId: QWEN4_ID }, QWEN4_ID),
      'Qwen4-35B-A3B-UD-IQ4_XS',
    );
  });

  test('readableModelId strips the GGUF path and shard suffix and leaves other ids alone', () => {
    assert.equal(readableModelId(QWEN4_ID), 'Qwen4-35B-A3B-UD-IQ4_XS');
    assert.equal(readableModelId('gguf:org/Repo:Model-Q4_K_M.gguf'), 'Model-Q4_K_M');
    assert.equal(readableModelId('C:\\models\\Llama-3.1-8B.gguf'), 'Llama-3.1-8B');
    assert.equal(readableModelId('claude-opus-5-5'), 'claude-opus-5-5');
  });
});
