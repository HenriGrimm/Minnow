import os from 'node:os';
import { readFile, readdir } from 'node:fs/promises';
import { runProcess } from '../process-runner.js';
import { detectHardware, resolvePowershellExe } from './hardware.js';
import { parseNvidiaSmiVram } from './vram.js';

const GIB = 1024 ** 3;

export function parseGpuUsage(text, backend) {
  if (backend === 'metal') {
    const bytes = /"In use system memory"\s*=\s*(\d+)/.exec(text)?.[1];
    return bytes ? Number(bytes) / GIB : null;
  }
  if (backend === 'cuda') {
    const cards = text.trim().split(/\r?\n/).map(parseNvidiaSmiVram);
    if (cards.some(c => !c.available || c.usedMb < 0 || c.usedMb > c.totalMb)) return null;
    return cards.reduce((sum, c) => sum + c.usedMb, 0) / 1024;
  }
  // Windows fallback hardware detection reports one adapter. Don't mix
  // counters from multiple adapters with that single capacity.
  return /^\d+$/.test(text.trim()) ? Number(text) / GIB : null;
}

async function gpuUsage(hw) {
  if (!hw.gpuVramGb) return null;
  let command;
  let args;
  if (hw.backend === 'metal') {
    command = '/usr/sbin/ioreg';
    args = ['-r', '-c', 'IOAccelerator', '-l', '-d', '1'];
  } else if (hw.backend === 'cuda') {
    command = 'nvidia-smi';
    args = ['--query-gpu=memory.used,memory.total', '--format=csv,noheader,nounits'];
  } else if (hw.os === 'windows') {
    command = resolvePowershellExe();
    args = ['-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUAdapterMemory | Select-Object -ExpandProperty DedicatedUsage'];
  } else if (hw.backend === 'rocm') {
    const cards = (await readdir('/sys/class/drm')).filter(name => /^card\d+$/.test(name));
    const used = [];
    for (const card of cards) {
      const base = `/sys/class/drm/${card}/device`;
      if ((await readFile(`${base}/vendor`, 'utf8')).trim() !== '0x1002') continue;
      const bytes = (await readFile(`${base}/mem_info_vram_used`, 'utf8')).trim();
      if (!/^\d+$/.test(bytes)) return null;
      used.push(Number(bytes));
    }
    return used.length === hw.gpuCount ? used.reduce((a, b) => a + b, 0) / GIB : null;
  } else return null;
  const result = await runProcess(command, args, { timeout: 3000 });
  if (result.code || result.accumulationTruncated) return null;
  return parseGpuUsage(result.stdout, hw.backend);
}

export async function memoryUsage() {
  const hw = await detectHardware();
  const gpuUsed = await gpuUsage(hw).catch(() => null);
  const total = os.totalmem();
  // Physical occupancy includes reclaimable cache. Never use the model-fit
  // availableRamGb estimate here, or the Metal working-set limit as RAM size.
  return {
    ramTotal: total / GIB,
    ramUsed: (total - os.freemem()) / GIB,
    gpuTotal: hw.backend === 'metal' ? total / GIB : hw.gpuVramGb,
    gpuUsed,
    shared: hw.unifiedMemory,
  };
}
