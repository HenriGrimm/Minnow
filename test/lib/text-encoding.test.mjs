import assert from 'node:assert/strict';
import { test } from 'node:test';
import { decodeForDisplay, decodeUtf8Strict } from '../../src/lib/text-encoding.mjs';

const bom = (...bytes) => Buffer.from(bytes);

test('UTF-8 decodes, keeping a BOM unless asked to strip it', () => {
  const text = 'café ✓\n';
  assert.deepEqual(decodeUtf8Strict(Buffer.from(text)), { ok: true, text });
  const withBom = Buffer.concat([bom(0xef, 0xbb, 0xbf), Buffer.from(text)]);
  assert.equal(decodeUtf8Strict(withBom).text, `﻿${text}`);
  assert.equal(decodeUtf8Strict(withBom, { stripBom: true }).text, text);
  assert.deepEqual(decodeUtf8Strict(new Uint8Array(0)), { ok: true, text: '' });
});

test('anything that is not lossless UTF-8 is refused and named', () => {
  const cases = [
    [Buffer.from('café\n', 'latin1'), 'legacy-8bit'],
    [Buffer.from([0x93, 0x71, 0x94, 0x0a]), 'legacy-8bit'], // Windows-1252 smart quotes
    [Buffer.concat([bom(0xff, 0xfe), Buffer.from('hello\r\n', 'utf16le')]), 'utf-16le'],
    [Buffer.concat([bom(0xfe, 0xff), Buffer.from('hello\r\n', 'utf16le').swap16()]), 'utf-16be'],
    [Buffer.from('hello without a byte-order mark\r\n', 'utf16le'), 'utf-16le'],
    [Buffer.from('hello without a byte-order mark\r\n', 'utf16le').swap16(), 'utf-16be'],
    [bom(0xff, 0xfe, 0, 0, 0x68, 0, 0, 0), 'utf-32le'],
    [bom(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00, 0xfe), 'binary'],
    [Buffer.from('valid UTF-8 with a NUL\0 inside'), 'binary'],
  ];
  for (const [bytes, encoding] of cases) {
    const decoded = decodeUtf8Strict(bytes);
    assert.equal(decoded.ok, false, encoding);
    assert.equal(decoded.encoding, encoding);
    assert.equal(typeof decoded.label, 'string');
  }
});

test('refused files still read correctly for display', () => {
  assert.equal(decodeForDisplay(Buffer.from('café', 'latin1'), 'legacy-8bit'), 'café');
  assert.equal(decodeForDisplay(Buffer.from([0x93, 0x71, 0x94]), 'legacy-8bit'), '“q”');
  const utf16 = Buffer.concat([bom(0xff, 0xfe), Buffer.from('wörld', 'utf16le')]);
  assert.equal(decodeForDisplay(utf16, 'utf-16le'), 'wörld');
});
