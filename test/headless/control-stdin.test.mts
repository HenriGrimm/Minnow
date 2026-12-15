/**
 * `minnow run --control-stdin`: the prompt is the first stdin line and the
 * end of stdin asks the run to stop (how Automations drives a run).
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { parseRunArgs } from '../../src/headless/argv.ts';
import { readControlHeader, watchControlClose } from '../../src/headless/control-stdin.ts';
import { makeScratchHome } from '../helpers/scratch-home.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

test('the header carries a prompt longer than a Windows command line, split across chunks', async () => {
  const input = new PassThrough();
  const prompt = 'x'.repeat(40_000);
  const line = `${JSON.stringify({ prompt })}\n`;
  const reading = readControlHeader(input);
  input.write(line.slice(0, 1000));
  input.write(line.slice(1000) + 'ignored after the header');
  assert.deepEqual(await reading, { ok: true, prompt });
});

test('ending stdin after the header is the stop request', async () => {
  const input = new PassThrough();
  const reading = readControlHeader(input);
  input.write('{"prompt":"Say OK"}\n');
  await reading;
  let stops = 0;
  watchControlClose(input, () => { stops += 1; });
  input.write('more control data is drained');
  input.end();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(stops, 1);
});

test('a missing or empty header is a usage error', async () => {
  const closed = new PassThrough();
  const reading = readControlHeader(closed);
  closed.end();
  assert.equal((await reading).ok, false);
  const empty = new PassThrough();
  const emptyReading = readControlHeader(empty);
  empty.write('{"prompt":"  "}\n');
  assert.equal((await emptyReading).ok, false);
});

test('--control-stdin replaces --prompt and does not combine with it', () => {
  const parsed = parseRunArgs(['--control-stdin', '--base-url', 'http://127.0.0.1:19487']);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.ok && parsed.options.controlStdin, true);
  assert.equal(parseRunArgs(['--control-stdin', '--prompt', 'Say OK']).ok, false);
});

test('the runner takes a 40,000-character prompt from stdin and goes on to its preflight', async () => {
  const home = makeScratchHome('control-stdin-');
  try {
    // Nothing listens on this port: getting as far as the preflight proves the
    // runner accepted the header (a usage error exits 2, a crash 1).
    const child = spawn(process.execPath, [path.join(repoRoot, 'bin', 'minnow.mjs'), 'run', '--control-stdin',
      '--base-url', 'http://127.0.0.1:19487', '--token', 'test-token'], {
      cwd: repoRoot, env: { ...process.env, MINNOW_HOME: home, MINNOW_TOKEN: 'test-token' }, windowsHide: true,
    });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.stdout.resume();
    child.stdin.write(`${JSON.stringify({ prompt: 'y'.repeat(40_000) })}\n`);
    const code = await new Promise((resolve) => child.once('close', resolve));
    assert.equal(code, 3, stderr);
    assert.match(stderr, /Server not reachable at http:\/\/127\.0\.0\.1:19487/);
  } finally {
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  }
});
