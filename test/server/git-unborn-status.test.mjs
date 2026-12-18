import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { parsePorcelainStatus, status } from '../../server/git/git-ops.js';
import { makeScratchHome } from '../helpers/scratch-home.mjs';

const exec = promisify(execFile);

test('an unborn branch reports its name and that it has no commits yet', () => {
  for (const header of ['## No commits yet on main', '## Initial commit on main', '## No commits yet on main...origin/main [gone]']) {
    const parsed = parsePorcelainStatus(`${header}\0?? notes.txt\0`, true);
    assert.equal(parsed.branch, 'main', header);
    assert.equal(parsed.unborn, true, header);
  }
  const born = parsePorcelainStatus('## main...origin/main [ahead 1]\0', true);
  assert.equal(born.branch, 'main');
  assert.equal(born.unborn, undefined);
});

test('status of a freshly initialised repository is the branch, flagged unborn', async () => {
  const dir = makeScratchHome('git-unborn-');
  try {
    await exec('git', ['init', '-b', 'main'], { cwd: dir, windowsHide: true });
    await fs.writeFile(path.join(dir, 'README.md'), 'hello\n');
    const result = await status({ cwd: dir });
    assert.equal(result.ok, true);
    assert.equal(result.branch, 'main');
    assert.equal(result.unborn, true);
    assert.deepEqual(result.untracked.map((entry) => entry.path), ['README.md']);
  } finally {
    await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});
