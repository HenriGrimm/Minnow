import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { parseNvidiaSmiVram } from '../../server/system/vram.js';
import os from 'node:os';
import { memoryUsage, parseGpuUsage } from '../../server/system/memory-usage.js';

test('rail samples physical free RAM independently of cached model-fit estimates', async (t) => {
  const total = os.totalmem() / 1024 ** 3;
  t.mock.method(os, 'freemem', () => os.totalmem() / 4);
  const sample = await memoryUsage();
  assert.equal(sample.ramTotal, total);
  assert.equal(sample.ramUsed, total * 0.75);
  if (process.platform === 'darwin' && sample.shared) assert.equal(sample.gpuTotal, total);
});

test('rail uses resident Metal bytes, not allocation or the model budget', () => {
  assert.equal(parseGpuUsage('"Alloc system memory"=4294967296,"In use system memory"=1610612736', 'metal'), 1.5);
  assert.equal(parseGpuUsage('"Alloc system memory"=4294967296', 'metal'), null);
});

test('rail aggregates NVIDIA cards and rejects incomplete telemetry', () => {
  assert.equal(parseGpuUsage('1024, 8192\r\n512, 4096', 'cuda'), 1.5);
  assert.equal(parseGpuUsage('1024, 8192\nN/A, 4096', 'cuda'), null);
});

test('Windows dedicated counters distinguish idle, missing and ambiguous adapters', () => {
  assert.equal(parseGpuUsage('2147483648\r\n', 'cpu_x86'), 2);
  assert.equal(parseGpuUsage('0', 'cpu_x86'), 0);
  assert.equal(parseGpuUsage('', 'cpu_x86'), null);
  assert.equal(parseGpuUsage('1024\n2048', 'cpu_x86'), null);
});

describe('parseNvidiaSmiVram', () => {
  test('parses first GPU CSV row', () => {
    const result = parseNvidiaSmiVram('18234, 24576\n');
    assert.deepEqual(result, { available: true, usedMb: 18234, totalMb: 24576 });
  });

  test('returns unavailable for empty output', () => {
    assert.deepEqual(parseNvidiaSmiVram(''), { available: false });
    assert.deepEqual(parseNvidiaSmiVram('not,a,number'), { available: false });
  });
});
