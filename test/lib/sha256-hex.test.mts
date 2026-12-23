import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sha256Hex } from '../../src/lib/sha256-hex.ts';

const ABC = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';

test('sha256Hex uses SubtleCrypto when available', async () => {
  assert.equal(await sha256Hex(new TextEncoder().encode('abc')), ABC);
  assert.equal(await sha256Hex(new TextEncoder().encode('abc').buffer), ABC);
});

test('sha256Hex hashes only the selected bytes of ordinary and shared views', async () => {
  for (const buffer of [new ArrayBuffer(5), new SharedArrayBuffer(5)]) {
    const bytes = new Uint8Array(buffer);
    bytes.set(new TextEncoder().encode('xabcy'));
    assert.equal(await sha256Hex(bytes.subarray(1, 4)), ABC);
  }
});

test('sha256Hex falls back on an HTTP origin without SubtleCrypto (paired phones, MIN-1302)', async () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto')!;
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: { getRandomValues: crypto.getRandomValues.bind(crypto) } });
  try {
    assert.equal(globalThis.crypto.subtle, undefined);
    assert.equal(await sha256Hex(new TextEncoder().encode('abc')), ABC);
  } finally {
    Object.defineProperty(globalThis, 'crypto', descriptor);
  }
});
