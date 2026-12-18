import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { browseWorkspaceFolders } from '../../server/workspace/browse.js';

// The folder picker's path field sends what a person typed or pasted.
describe('workspace browse input', () => {
  const saved = {
    MINNOW_HOME: process.env.MINNOW_HOME,
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
  };
  let root = '';
  let project = '';

  before(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-browse-input-'));
    process.env.MINNOW_HOME = path.join(root, 'minnow-home');
    // os.homedir() reads USERPROFILE on Windows and HOME elsewhere.
    process.env.HOME = root;
    process.env.USERPROFILE = root;
    project = path.join(root, 'project');
    for (const name of ['src', '.git', 'docs', '.cache']) {
      await fs.mkdir(path.join(project, name), { recursive: true });
    }
    await fs.writeFile(path.join(project, 'README.md'), 'x', 'utf8');
  });

  after(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  test('marks dot-folders hidden and lists them after the rest', async () => {
    const listing = await browseWorkspaceFolders(project);
    assert.deepEqual(
      listing.entries.map((entry) => `${entry.name}:${entry.hidden}`),
      ['docs:false', 'src:false', '.cache:true', '.git:true'],
    );
  });

  test('drops the quotes of a pasted path', async () => {
    for (const pasted of [`"${project}"`, `'${project}'`]) {
      const listing = await browseWorkspaceFolders(pasted);
      assert.equal(path.resolve(listing.path), path.resolve(project));
    }
  });

  test('expands ~ to the home folder', async () => {
    assert.equal(path.resolve((await browseWorkspaceFolders('~')).path), path.resolve(root));
    const nested = await browseWorkspaceFolders(`~${path.sep}project`);
    assert.equal(path.resolve(nested.path), path.resolve(project));
  });

  test('a path to a file lists the folder that holds it', async () => {
    const listing = await browseWorkspaceFolders(path.join(project, 'README.md'));
    assert.equal(path.resolve(listing.path), path.resolve(project));
    assert.ok(listing.entries.some((entry) => entry.name === 'src'));
  });
});
