import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-file-drop-')));
process.env.MINNOW_HOME = home;
const { transferProjectFiles } = await import('../../server/workspace/project-file-drop.js');
after(() => fs.rm(home, { recursive: true, force: true }));

async function fixture() {
  const source = await fs.mkdtemp(path.join(home, 'alpha-'));
  const target = await fs.mkdtemp(path.join(home, 'beta-'));
  const run = (paths, fields = {}, current = () => true) =>
    transferProjectFiles(source, target, { paths, ...fields }, home, current);
  return { source, target, run };
}

test('copies bytes to a new basename only; collisions never replace either file', async () => {
  const { source, target, run } = await fixture();
  const bytes = Buffer.from([255, 0, 42]);
  const file = path.join(source, 'nested', 'art.png');
  await fs.mkdir(path.dirname(file));
  await fs.writeFile(file, bytes);
  const results = await Promise.all([run(['nested/art.png'], { nativePaths: [file] }), run([file])]);
  assert.equal(results.filter(result => !result.error).length, 1);
  const out = path.join(target, 'art.png');
  assert.deepEqual(await fs.readFile(out), bytes);
  await fs.writeFile(out, 'keep');
  assert.match((await run([file])).error, /already exists/);
  assert.equal(await fs.readFile(out, 'utf8'), 'keep');
  assert.deepEqual(await fs.readFile(file), bytes);
});

test('shares immutable content, not a path or an on-disk copy in the receiving project', async () => {
  const { source, target, run } = await fixture();
  await fs.writeFile(path.join(source, 'plan.md'), 'source');
  await fs.writeFile(path.join(target, 'plan.md'), 'different');
  const image = Buffer.from([0x89, 80, 78, 71]);
  await fs.writeFile(path.join(source, 'art.png'), image);
  const result = await run(['plan.md', 'art.png'], { chatId: 'chat' });
  await fs.writeFile(path.join(source, 'plan.md'), 'changed');
  assert.deepEqual(result.attachments, [
    { name: 'plan.md', bytes: Buffer.from('source') },
    { name: 'art.png', bytes: image },
  ]);
  assert.deepEqual(await fs.readdir(target), ['plan.md']);
  assert.equal(await fs.readFile(path.join(target, 'plan.md'), 'utf8'), 'different');
});

test('rejects malformed, foreign, sensitive, oversized and stale requests before copying', async () => {
  const { source, target, run } = await fixture();
  const bad = ['.env.local', 'session-token', 'auth.json', 'id_rsa', 'private.pem', '.npmrc', '.git-credentials'];
  for (const file of [...bad, 'ok.md']) await fs.writeFile(path.join(source, file), 'x');
  await fs.mkdir(path.join(source, '.git'));
  await fs.writeFile(path.join(source, '.git', 'config'), 'x');
  const outside = path.join(target, 'outside.txt');
  await fs.writeFile(outside, 'x');
  for (const file of [...bad, '.git/config', '.git', outside, '../' + path.basename(target) + '/outside.txt',
    'ok.md:stream', 'ok.md\0', 'ok.md ', 'ok.md/../ok.md']) {
    assert.ok((await run([file])).error, file);
    assert.ok((await run([file], { chatId: 'c' })).error, file);
  }
  assert.ok((await run(['outside.txt'], { root: target })).error);
  assert.ok((await run(['ok.md'], { nativePaths: [outside] })).error);
  assert.ok((await run(['ok.md'], {}, () => false)).error);
  assert.ok((await run(['ok.md', '.env.local'])).error);
  assert.ok((await run(['ok.md', 'ok.md'])).error);
  assert.ok((await run(Array(11).fill('ok.md'), { chatId: 'c' })).error);
  await fs.truncate(path.join(source, 'ok.md'), 10 * 1024 * 1024 + 1);
  assert.match((await run(['ok.md'], { chatId: 'c' })).error, /10 MB/);
  assert.deepEqual(await fs.readdir(target), ['outside.txt']);
});

test('rejects linked directories inside source, hard links, and destination redirects', async () => {
  const { source, target, run } = await fixture();
  const other = await fs.mkdtemp(path.join(home, 'outside-'));
  await fs.writeFile(path.join(other, 'keep.txt'), 'outside');
  await fs.symlink(other, path.join(source, 'link'), 'junction');
  await fs.link(path.join(other, 'keep.txt'), path.join(source, 'alias.txt'));
  await fs.writeFile(path.join(source, 'keep.txt'), 'source');
  assert.ok((await run(['link/keep.txt'])).error);
  assert.ok((await run(['alias.txt'], { chatId: 'c' })).error);
  await fs.rename(target, target + '-old');
  await fs.symlink(other, target, 'junction');
  assert.ok((await run(['keep.txt'])).error);
  assert.equal(await fs.readFile(path.join(other, 'keep.txt'), 'utf8'), 'outside');
});

test('a registered source worktree is read in place, never substituted with the main file', async () => {
  const { source, run } = await fixture();
  const root = path.join(source + '-branch');
  const git = (...args) => execFileSync('git', ['-c', 'user.email=qa@example.invalid', '-c', 'user.name=QA',
    '-c', 'commit.gpgSign=false', ...args], { cwd: source, stdio: 'pipe' });
  git('init');
  git('commit', '--allow-empty', '-m', 'init');
  git('worktree', 'add', '--detach', root);
  await fs.writeFile(path.join(source, 'plan.md'), 'main');
  await fs.writeFile(path.join(root, 'plan.md'), 'branch');
  assert.deepEqual((await run(['plan.md'], { chatId: 'c', root })).attachments,
    [{ name: 'plan.md', bytes: Buffer.from('branch') }]);
});
