import assert from 'node:assert/strict';
import test from 'node:test';
import { matchingCheckpoint } from '../../src/onboarding/managed-setup-core';
import type { LibraryModel } from '../../src/models/library';

test('setup reuses only the requested quantization, file and repository', () => {
  const q8 = { format: 'GGUF', repoId: 'a/b', path: '/weights/q8.gguf', quant: 'Q8_0' } as LibraryModel;
  const q4 = { ...q8, quant: 'Q4_K_M', path: 'C:\\models\\variant\\q4.gguf' };
  assert.equal(matchingCheckpoint([q8], 'a/b', q4.quant), undefined);
  assert.equal(matchingCheckpoint([q4], 'c/d', q4.quant), undefined);
  assert.equal(matchingCheckpoint([q4], 'a/b', q4.quant, 'other/q4.gguf'), undefined);
  assert.equal(matchingCheckpoint([{ ...q4, incomplete: true }], 'a/b', q4.quant), undefined);
  assert.equal(matchingCheckpoint([q8, q4], 'a/b', 'q4_k_m', 'variant/q4.gguf'), q4);
});
