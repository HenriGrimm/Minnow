import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { moveToTrash, trashLocation } from '../../server/lib/os-trash.js';

async function scratch(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-os-trash-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return root;
}

test('each platform has its own trash, and MINNOW_TRASH_DIR overrides them all', () => {
  assert.deepEqual(trashLocation({ platform: 'darwin', home: '/Users/me', env: {} }), { files: path.join('/Users/me', '.Trash'), info: null });
  assert.deepEqual(trashLocation({ platform: 'linux', home: '/home/me', env: {} }),
    { files: path.join('/home/me/.local/share/Trash', 'files'), info: path.join('/home/me/.local/share/Trash', 'info') });
  assert.equal(trashLocation({ platform: 'linux', home: '/home/me', env: { XDG_DATA_HOME: '/data' } }).files, path.join('/data/Trash', 'files'));
  assert.equal(trashLocation({ platform: 'win32', env: {} }), null);
  assert.equal(trashLocation({ platform: 'win32', env: { MINNOW_TRASH_DIR: '/t' } }).files, path.join('/t', 'files'));
});

test('a second file with the same name gets a numbered name, and folders move whole', async (t) => {
  const root = await scratch(t);
  const env = { MINNOW_TRASH_DIR: path.join(root, 'trash') };
  await fs.mkdir(path.join(root, 'a')); await fs.mkdir(path.join(root, 'b/dir'), { recursive: true });
  await fs.writeFile(path.join(root, 'a/notes.txt'), 'one');
  await fs.writeFile(path.join(root, 'b/notes.txt'), 'two');
  await fs.writeFile(path.join(root, 'b/dir/inner.txt'), 'three');
  const result = await moveToTrash([path.join(root, 'a/notes.txt'), path.join(root, 'b/notes.txt'), path.join(root, 'b/dir'), path.join(root, 'gone.txt')], { env, now: new Date(2026, 11, 16, 9, 5, 7) });
  assert.equal(result.ok, true);
  assert.equal(result.trashed.length, 3);
  assert.equal(await fs.readFile(path.join(root, 'trash/files/notes.txt'), 'utf8'), 'one');
  assert.equal(await fs.readFile(path.join(root, 'trash/files/notes 2.txt'), 'utf8'), 'two');
  assert.equal(await fs.readFile(path.join(root, 'trash/files/dir/inner.txt'), 'utf8'), 'three');
  assert.match(await fs.readFile(path.join(root, 'trash/info/notes 2.txt.trashinfo'), 'utf8'), /DeletionDate=2026-12-16T09:05:07/);
});

test('Windows uses the Recycle Bin with the path passed outside the script text', async (t) => {
  const root = await scratch(t);
  const file = path.join(root, "it's; $(here).txt");
  await fs.writeFile(file, 'x');
  const calls = [];
  const result = await moveToTrash([file], { platform: 'win32', env: {}, run: async (cmd, args, opts) => {
    calls.push({ cmd, args, path: opts.env.MINNOW_TRASH_PATH });
    return { code: 0 };
  } });
  assert.equal(result.ok, true);
  assert.equal(calls[0].cmd, 'powershell.exe');
  assert.equal(calls[0].path, file);
  assert.equal(calls[0].args.join(' ').includes(file), false);
  assert.match(calls[0].args.at(-1), /SendToRecycleBin/);
});
