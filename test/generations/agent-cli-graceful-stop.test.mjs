import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { stopAgentCliGracefully } from '../../server/generations/agent-cli/graceful-stop.js';

const start = (source) => spawn(process.execPath, ['-e', source], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });

test('an agent CLI that exits at stdin EOF finishes its own shutdown write before any kill', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-graceful-stop-'));
  try {
    const marker = path.join(root, 'credentials.json');
    // Stands in for Claude saving a renewed login on its way out.
    const child = start(`process.stdin.resume(); process.stdin.on('end', () => setTimeout(() => {
      require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'saved'); process.exit(0); }, 150));`);
    await new Promise(resolve => child.once('spawn', resolve));
    const began = Date.now();
    await stopAgentCliGracefully(child, { graceMs: 10_000 });
    assert.equal(child.exitCode, 0, 'the CLI exited on its own instead of being force-killed');
    assert.equal(await fs.readFile(marker, 'utf8'), 'saved');
    assert.ok(Date.now() - began < 10_000, 'a prompt exit does not wait out the grace');
  } finally { await fs.rm(root, { recursive: true, force: true, maxRetries: 5 }); }
});

test('an agent CLI that ignores EOF is force-killed after the grace', async () => {
  const child = start('process.stdin.resume(); setInterval(() => {}, 1000);');
  await new Promise(resolve => child.once('spawn', resolve));
  await stopAgentCliGracefully(child, { graceMs: 300 });
  await new Promise(resolve => child.exitCode != null || child.signalCode != null ? resolve() : child.once('exit', resolve));
  assert.ok(child.exitCode !== 0 || child.signalCode, 'the stuck CLI was terminated');
});

test('a custom exit request replaces stdin EOF', async () => {
  const child = start("process.stdin.on('data', d => { if (String(d).includes('\\x03')) process.exit(0); });");
  await new Promise(resolve => child.once('spawn', resolve));
  await stopAgentCliGracefully(child, { graceMs: 10_000, request: () => child.stdin.write('\x03') });
  assert.equal(child.exitCode, 0);
});
