/**
 * File tools judge a path by where it really leads: links (symlinks, Windows
 * junctions) are followed with one realpath per call, links inside the
 * workspace keep working, and Minnow's secret stores stay unreachable through
 * a link even with Full access.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';

const previousHome = process.env.MINNOW_HOME;
const base = fs.mkdtempSync(path.join(os.tmpdir(), 'minnow-path-links-'));
const home = path.join(base, 'home');
const ws = path.join(base, 'ws');
const side = path.join(base, 'side');
const outside = path.join(base, 'outside');
process.env.MINNOW_HOME = home;

const { resetMinnowHomeCache } = await import('../../server/config/home.js');
const pathAccess = await import('../../server/runtime/path-access.js');
const { resolveSafePath, runWithToolContext } = pathAccess;

/** Directory link that needs no privileges on Windows. */
const link = (target, at) => fs.symlinkSync(target, at, process.platform === 'win32' ? 'junction' : 'dir');

before(() => {
  resetMinnowHomeCache();
  for (const dir of [path.join(home, 'secrets'), path.join(ws, 'src'), side, outside]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(home, '.key'), 'k');
  fs.writeFileSync(path.join(home, 'notes.txt'), 'n');
  fs.writeFileSync(path.join(ws, 'src', 'a.ts'), 'a');
  fs.writeFileSync(path.join(side, 'b.ts'), 'b');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 's');
  link(home, path.join(ws, 'minnow-link'));
  link(outside, path.join(ws, 'out-link'));
  link(path.join(ws, 'src'), path.join(ws, 'src-link'));
  // Dangling links: one to a build folder not made yet, one out of the workspace.
  fs.mkdirSync(path.join(ws, 'dist'));
  link(path.join(ws, 'dist'), path.join(ws, 'dist-link'));
  fs.rmSync(path.join(ws, 'dist'), { recursive: true });
  fs.mkdirSync(path.join(base, 'gone'));
  link(path.join(base, 'gone'), path.join(ws, 'gone-link'));
  fs.rmSync(path.join(base, 'gone'), { recursive: true });
});

after(() => {
  if (previousHome === undefined) delete process.env.MINNOW_HOME;
  else process.env.MINNOW_HOME = previousHome;
  resetMinnowHomeCache();
  fs.rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const inWorkspace = (fn) => runWithToolContext(async () => fn(), { workspaceRoot: ws, allowOutsideWorkspace: false, enforceWorkspace: true });
const withFullAccess = (fn) => runWithToolContext(async () => fn(), { workspaceRoot: ws, allowOutsideWorkspace: true });

describe('links', () => {
  test("Minnow's secret stores stay out of reach through a link, even with Full access", async () => {
    await withFullAccess(() => {
      assert.throws(() => resolveSafePath('minnow-link/.key'), /secret stores/);
      assert.throws(() => resolveSafePath('minnow-link/secrets/new.json'), /secret stores/);
      assert.throws(() => resolveSafePath(path.join(home, '.key')), /secret stores/);
      // The rest of the Minnow home and the rest of the disk are Full access's to reach.
      assert.equal(resolveSafePath('minnow-link/notes.txt'), path.join(ws, 'minnow-link', 'notes.txt'));
      assert.equal(resolveSafePath('out-link/secret.txt'), path.join(ws, 'out-link', 'secret.txt'));
    });
  });

  test('a dangling link is judged by where it points', async () => {
    await inWorkspace(() => {
      assert.equal(resolveSafePath('dist-link/app.js'), path.join(ws, 'dist-link', 'app.js'));
      assert.throws(() => resolveSafePath('gone-link/x.txt'), /outside the workspace/);
      // Links out of the workspace are refused; links inside keep their names.
      assert.throws(() => resolveSafePath('out-link/secret.txt'), /outside the workspace/);
      assert.throws(() => resolveSafePath('out-link/new.txt'), /outside the workspace/);
      assert.equal(resolveSafePath('src-link/a.ts'), path.join(ws, 'src-link', 'a.ts'));
      assert.equal(resolveSafePath('src-link/new.ts'), path.join(ws, 'src-link', 'new.ts'));
    });
  });
});

describe('cost', () => {
  function countRealpaths(fn) {
    const owner = process.platform === 'win32' ? fs.realpathSync : fs;
    const key = process.platform === 'win32' ? 'native' : 'realpathSync';
    const original = owner[key];
    let calls = 0;
    owner[key] = Object.assign((...args) => { calls += 1; return original(...args); }, original);
    try { fn(); } finally { owner[key] = original; }
    return calls;
  }

  test('one realpath per call once the folders are known (two for a new file)', async () => {
    const folders = [{ id: 'side', name: 'side', path: side }];
    await runWithToolContext(async () => {
      resolveSafePath('src/a.ts');
      resolveSafePath(path.join(side, 'b.ts'));
      assert.equal(countRealpaths(() => resolveSafePath('src/a.ts')), 1);
      assert.equal(countRealpaths(() => resolveSafePath(path.join(side, 'b.ts'))), 1);
      assert.equal(countRealpaths(() => resolveSafePath('src/new.ts')), 2);
    }, { workspaceRoot: ws, workspaceFolders: folders, allowOutsideWorkspace: false, enforceWorkspace: true });
  });
});
