import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';

let root, describeCheckout, packCheckout, readHaves, unpackCheckout;
const sh = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
const write = (dir, name, text) => { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), text); };
const read = (dir, name) => fs.readFileSync(path.join(dir, name), 'utf8');
const status = dir => sh(dir, 'status', '--porcelain', '-uall').split('\n').filter(Boolean).sort();

before(async () => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'minnow-move-git-')));
  process.env.MINNOW_HOME = path.join(root, 'home');
  ({ describeCheckout, packCheckout, readHaves, unpackCheckout } = await import('../../server/computers/move-git.js'));
});
after(() => fs.rmSync(root, { recursive: true, force: true }));

function clones(name) {
  const origin = path.join(root, name, 'origin'), here = path.join(root, name, 'here'), there = path.join(root, name, 'there');
  fs.mkdirSync(origin, { recursive: true });
  sh(origin, 'init', '-q', '-b', 'main');
  write(origin, 'a.txt', 'one\n'); write(origin, 'b.txt', 'bee\n'); write(origin, 'gone.txt', 'bye\n'); write(origin, '.gitignore', '.env\nnode_modules/\n');
  sh(origin, 'add', '-A'); sh(origin, 'commit', '-qm', 'first');
  // Git for Windows would otherwise check files out with its own line endings.
  for (const clone of [here, there]) sh(root, 'clone', '-q', '-c', 'core.autocrlf=false', origin, clone);
  return { here, there };
}

async function move(from, to, chatId, title = 'Fix login') {
  const file = path.join(root, `${chatId}.bundle`), moveId = `m${chatId}`;
  const packed = await packCheckout(from, { moveId, haves: await readHaves(to), file });
  return unpackCheckout(to, { moveId, chatId, title, file, packed });
}

test('commits, staged, unstaged, deleted and new files arrive as they were, and come back', async () => {
  const { here, there } = clones('round');
  sh(here, 'checkout', '-qb', 'feature');
  write(here, 'a.txt', 'one\ntwo\n'); sh(here, 'commit', '-qam', 'local commit');
  write(here, 'b.txt', 'staged\n'); sh(here, 'add', 'b.txt'); write(here, 'b.txt', 'staged\nand not staged\n');
  write(here, 'src/new file é.txt', 'new\n'); fs.rmSync(path.join(here, 'gone.txt'));
  write(here, 'data.bin', Buffer.from([0, 255, 10, 13]).toString('latin1'));
  write(here, '.env', 'SECRET=1\n');
  const before = status(here), index = sh(here, 'ls-files', '-s'), refs = sh(here, 'for-each-ref');

  const described = await describeCheckout(here);
  assert.equal(described.branch, 'feature');
  assert.equal(described.changedFiles, 4);
  assert.deepEqual(described.leftBehind, ['.env']);

  const moved = await move(here, there, 'chat1');
  assert.equal(moved.branch, 'feature');
  assert.deepEqual(status(moved.path), before);
  assert.equal(sh(moved.path, 'ls-files', '-s'), index);
  assert.equal(sh(moved.path, 'log', '-1', '--format=%s').trim(), 'local commit');
  assert.equal(read(moved.path, 'b.txt'), 'staged\nand not staged\n');
  assert.equal(fs.existsSync(path.join(moved.path, '.env')), false, 'ignored files stay');
  // The source is exactly as it was, and neither side keeps the travelling ref.
  assert.deepEqual(status(here), before);
  assert.equal(sh(here, 'ls-files', '-s'), index);
  assert.equal(sh(here, 'for-each-ref'), refs);
  assert.equal(sh(there, 'for-each-ref', 'refs/minnow').trim(), '');

  write(moved.path, 'c.txt', 'written there\n');
  const back = await move(moved.path, here, 'chat2');
  assert.equal(back.branch, 'feature-2', 'the branch still in use here is not overwritten');
  assert.deepEqual(status(back.path), [...before, '?? c.txt'].sort());
  assert.equal(read(back.path, 'b.txt'), 'staged\nand not staged\n');
});

test('a chat in the main checkout gets a branch of its own there', async () => {
  const { here, there } = clones('main');
  write(here, 'a.txt', 'changed\n');
  const moved = await move(here, there, 'chat3', 'Fix the login!');
  assert.match(moved.branch, /^minnow\/fix-the-login-\d{6}$/);
  assert.deepEqual(status(moved.path), [' M a.txt']);
  assert.deepEqual(status(there), []);
});

test('new files arrive where Git converts line endings and has no executable bit, as on Windows', async () => {
  const { here, there } = clones('windows');
  for (const [name, value] of [['core.autocrlf', 'true'], ['core.fileMode', 'false']]) sh(there, 'config', name, value);
  write(here, 'crlf.txt', 'one\r\ntwo\r\n'); write(here, 'a.txt', 'one\r\nnow windows\r\n'); write(here, 'run.sh', '#!/bin/sh\n');
  fs.chmodSync(path.join(here, 'run.sh'), 0o755);
  const moved = await move(here, there, 'chat5');
  assert.deepEqual(status(moved.path), [' M a.txt', '?? crlf.txt', '?? run.sh']);
  assert.equal(read(moved.path, 'crlf.txt'), 'one\r\ntwo\r\n');
  assert.equal(read(moved.path, 'a.txt'), 'one\r\nnow windows\r\n');
});

test('line endings, bytes and executable files survive a trip to a computer with Windows settings and back', async () => {
  const { here, there } = clones('trip');
  for (const clone of [here, there]) fs.rmSync(clone, { recursive: true });
  const origin = path.join(root, 'trip', 'origin');
  write(origin, 'tool.sh', '#!/bin/sh\n'); write(origin, 'dos.bat', 'rem\n'); write(origin, 'plain.txt', 'one\ntwo\n');
  write(origin, '.gitattributes', '*.bat text eol=crlf\n*.txt text\n');
  sh(origin, 'add', '-A'); sh(origin, 'commit', '-qm', 'more');
  sh(root, 'clone', '-q', '-c', 'core.autocrlf=false', origin, here);
  sh(root, 'clone', '-q', '-c', 'core.autocrlf=true', '-c', 'core.fileMode=false', origin, there);
  assert.equal(read(there, 'plain.txt'), 'one\r\ntwo\r\n', 'Git converts there');

  const files = {
    'a.txt': 'mixed\r\nline\nends\r\n', 'crlf.txt': 'one\r\ntwo\r\n', 'new.txt': 'one\ntwo\n', 'odd.txt': 'x\r\ny\n', 'odd.bat': 'x\r\ny\n',
    'run.sh': '#!/bin/sh\necho hi\n', 'staged.txt': 'staged\n', 'dir/né w.sh': '#!/bin/sh\n',
  };
  for (const [name, text] of Object.entries(files)) write(here, name, text);
  for (const name of ['run.sh', 'dir/né w.sh', 'tool.sh']) fs.chmodSync(path.join(here, name), 0o755);
  sh(here, 'add', 'staged.txt');
  const before = status(here);
  const same = dir => {
    for (const [name, text] of Object.entries(files)) assert.equal(read(dir, name), text, name);
    assert.equal(read(dir, 'plain.txt'), 'one\ntwo\n', 'files the chat did not touch arrive as committed');
    assert.equal(read(dir, 'dos.bat'), 'rem\r\n', 'the project asks for these line endings');
  };
  const pc = await move(here, there, 'chat6');
  same(pc.path);
  assert.deepEqual(status(pc.path), before.filter(row => !row.includes('tool.sh')), 'Git ignores modes there');

  // Windows has no executable bit at all.
  for (const name of ['run.sh', 'dir/né w.sh', 'tool.sh']) fs.chmodSync(path.join(pc.path, name), 0o644);
  sh(pc.path, 'add', 'run.sh');
  const back = await move(pc.path, here, 'chat7');
  same(back.path);
  if (process.platform === 'win32') return;
  for (const name of ['run.sh', 'dir/né w.sh', 'tool.sh']) assert.ok(fs.statSync(path.join(back.path, name)).mode & 0o100, name);
  assert.equal(fs.statSync(path.join(back.path, 'new.txt')).mode & 0o100, 0);
});

test('Windows line endings that only come from the checkout do not travel', async () => {
  const { here, there } = clones('checkout');
  fs.rmSync(there, { recursive: true });
  sh(root, 'clone', '-q', '-c', 'core.autocrlf=true', path.join(root, 'checkout', 'origin'), there);
  write(there, 'a.txt', 'one\r\ntwo\r\n'); write(there, 'new.txt', 'mine\r\n');
  const moved = await move(there, here, 'chat8');
  assert.equal(read(moved.path, 'a.txt'), 'one\ntwo\n');
  assert.equal(read(moved.path, 'b.txt'), 'bee\n');
  assert.equal(read(moved.path, 'new.txt'), 'mine\r\n', 'a new file is as it was written');
  assert.equal(sh(moved.path, 'diff', '--stat').includes('1 insertion(+)'), true);
});

test('a copy that does not match what was sent is undone', async () => {
  const { here, there } = clones('bad');
  write(here, 'a.txt', 'changed\n');
  const file = path.join(root, 'bad.bundle');
  const packed = await packCheckout(here, { moveId: 'mbad', haves: await readHaves(there), file });
  await assert.rejects(unpackCheckout(there, { moveId: 'mbad', chatId: 'chat4', title: 'x', file, packed: { ...packed, tree: packed.head } }), /do not match/);
  assert.equal(sh(there, 'worktree', 'list').trim().split('\n').length, 1);
  assert.equal(sh(there, 'branch').trim(), '* main');
  assert.equal(sh(there, 'for-each-ref', 'refs/minnow').trim(), '');
});

test('work that a bundle would carry only in part is refused with the reason', async () => {
  const { here } = clones('refuse');
  write(here, '.gitattributes', '*.psd filter=lfs\n');
  await assert.rejects(describeCheckout(here), /Git LFS/);
  fs.rmSync(path.join(here, '.gitattributes'));
  fs.mkdirSync(path.join(here, 'inner')); sh(path.join(here, 'inner'), 'init', '-q'); write(here, 'inner/x', 'x'); sh(path.join(here, 'inner'), 'add', '-A'); sh(path.join(here, 'inner'), 'commit', '-qm', 'x');
  await assert.rejects(packCheckout(here, { moveId: 'mr', haves: [], file: path.join(root, 'r.bundle') }), /another Git repository/);
  fs.rmSync(path.join(here, 'inner'), { recursive: true });
  sh(here, 'checkout', '-qb', 'x'); write(here, 'a.txt', 'x\n'); sh(here, 'commit', '-qam', 'x'); sh(here, 'checkout', '-q', 'main'); write(here, 'a.txt', 'y\n'); sh(here, 'commit', '-qam', 'y');
  assert.throws(() => sh(here, 'merge', 'x'));
  await assert.rejects(describeCheckout(here), /merge/);
  await assert.rejects(describeCheckout(root), /not a Git repository/);
});
