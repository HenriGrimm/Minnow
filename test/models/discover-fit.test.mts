import assert from 'node:assert/strict';
import { test } from 'node:test';
import { discoverFit, formatDiscoverMemory, recommendDiscoverVariant } from '../../src/models/discover-fit.ts';
import recommended from '../../src/models/recommended.json' with { type: 'json' };
import type { HardwareSnapshot } from '../../src/models/types.ts';

const hardware = {
  hasGpu: true,
  gpuVramGb: 12,
  availableRamGb: 32,
  backend: 'cuda',
  unifiedMemory: false,
} as HardwareSnapshot;
const input = {
  name: 'Qwen3-4B',
  sizeBytes: 2.5 * 1024 ** 3,
  params: 4,
  context: 4096,
  maxContext: 40960,
  hardware,
};

test('unknown data is never presented as a fit', () => {
  assert.equal(discoverFit({ ...input, sizeBytes: null }).label, 'Fit unknown');
  assert.equal(discoverFit({ ...input, hardware: null }).fits, false);
});

test('context is never silently shortened to make a model fit', () => {
  const fit = discoverFit({ ...input, context: 65536 });
  assert.equal(fit.label, 'Context too long');
  assert.equal(fit.fits, false);
});

test('actual selected bytes affect memory and RAM fallback is explicit', () => {
  const small = discoverFit(input);
  const large = discoverFit({ ...input, sizeBytes: 14 * 1024 ** 3 });
  assert.equal(small.label, 'Fits GPU memory');
  assert.equal(large.label, 'Fits in RAM');
  assert.ok(large.memoryGb! > small.memoryGb!);
  assert.match(large.detail, /CPU execution/);
});

test('a vision download budgets projector memory separately from its GGUF weights', () => {
  const plain = discoverFit(input);
  const projectorSizeBytes = 1024 ** 3;
  const vision = discoverFit({ ...input, sizeBytes: input.sizeBytes + projectorSizeBytes, projectorSizeBytes });
  assert.ok(vision.memoryGb! > plain.memoryGb! + 1);
});

test('unified memory cannot exceed currently available system memory', () => {
  const fit = discoverFit({
    ...input,
    hardware: { ...hardware, unifiedMemory: true, gpuVramGb: 64, availableRamGb: 1 },
  });
  assert.equal(fit.fits, false);
});

test('recommends the curated variant within the fastest fitting tier', () => {
  const variant = (quant: string, sizeGb: number, filename = `${quant}.gguf`, error: string | null = null) => {
    const sizeBytes = sizeGb * 1024 ** 3;
    return {
      file: { filename, quant, files: [filename], sizeBytes, error },
      fit: discoverFit({ ...input, sizeBytes }),
    };
  };
  const small = variant('Q2_K', 1);
  const balanced = variant('Q4_K_M', 3);
  const curated = variant('Q4_0', 3, 'curated.gguf');
  const larger = variant('Q6_K', 5);
  const broken = variant('Q4_K_M', 2, 'broken.gguf', 'Missing shards');
  const ramOnly = variant('Q4_K_M', 15);
  const overBudget = variant('F16', 34);

  assert.equal(recommendDiscoverVariant([small, balanced, curated, larger], curated.file.filename), curated);
  assert.equal(recommendDiscoverVariant([small, balanced, larger]), balanced);
  assert.equal(recommendDiscoverVariant([small, broken, larger, ramOnly]), larger);
  assert.equal(recommendDiscoverVariant([ramOnly, overBudget]), ramOnly);
  assert.equal(recommendDiscoverVariant([overBudget, broken]), overBudget);
  assert.equal(recommendDiscoverVariant([broken]), undefined);
});

const qwen4 = recommended.find((pick) => pick.name === 'Qwen/Qwen4-35B-A3B')!;
const qwen4Input = (vram: number, ram: number, context = 32768) => ({
  name: qwen4.name,
  sizeBytes: qwen4.sizeBytes,
  params: qwen4.parameters,
  arch: qwen4.architecture,
  context,
  maxContext: qwen4.context,
  gguf: qwen4.gguf,
  hardware: { ...hardware, gpuVramGb: vram, availableRamGb: ram, totalRamGb: ram * 1.3 } as HardwareSnapshot,
});

test('the curated list carries header facts for every pick', () => {
  for (const pick of recommended) {
    assert.ok(pick.gguf && pick.gguf.nLayers! > 0 && pick.gguf.layerBytes! > 0, pick.name);
  }
});

test('the n-gram table llama.cpp keeps in RAM is not charged to the GPU', () => {
  const withHeader = discoverFit(qwen4Input(24, 48));
  const sizeOnly = discoverFit({ ...qwen4Input(24, 48), gguf: null });
  assert.equal(withHeader.tier, 'gpu');
  assert.equal(withHeader.label, 'Fits GPU memory');
  assert.ok(withHeader.memoryGb! < 22, `VRAM ${withHeader.memoryGb}`);
  assert.ok(withHeader.ramGb > 10, 'the table is reported as system RAM');
  assert.match(formatDiscoverMemory(withHeader), /GiB VRAM \+ \d+\.\d GiB RAM/);
  assert.match(withHeader.detail, /n-gram table/);
  assert.notEqual(sizeOnly.tier, 'gpu', 'the download size alone overstates VRAM');
});

test('MoE experts that overflow the card run from RAM when RAM allows', () => {
  const spill = discoverFit(qwen4Input(16, 32));
  assert.equal(spill.tier, 'gpu-ram');
  assert.equal(spill.fits, true);
  assert.ok(spill.memoryGb! <= 16);
  assert.match(spill.detail, /mixture-of-experts/);
  const tooLittleRam = discoverFit(qwen4Input(8, 11));
  assert.equal(tooLittleRam.fits, false);
  assert.equal(tooLittleRam.label, 'Exceeds memory budget');
});

test('header facts supply the trained window when the catalog has none', () => {
  const fit = discoverFit({ ...qwen4Input(24, 48, 2_000_000), maxContext: undefined });
  assert.equal(fit.label, 'Context too long');
  assert.match(fit.detail, /1,048,576/);
});

test('a fully on-GPU variant beats one that spills experts to RAM', () => {
  const variant = (quant: string, sizeGb: number) => {
    const sizeBytes = sizeGb * 1024 ** 3;
    return {
      file: { filename: `${quant}.gguf`, quant, files: [`${quant}.gguf`], sizeBytes, error: null },
      fit: discoverFit({ ...qwen4Input(24, 48), sizeBytes }),
    };
  };
  const small = variant('IQ4_XS', 29.8);
  const big = variant('Q8_0', 45);
  assert.equal(small.fit.tier, 'gpu');
  assert.equal(big.fit.tier, 'gpu-ram');
  assert.equal(recommendDiscoverVariant([big, small], big.file.filename), small);
});
