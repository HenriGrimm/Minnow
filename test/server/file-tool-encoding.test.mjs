/**
 * Text edit tools write UTF-8. A Latin-1 or UTF-16 file decoded as UTF-8 and
 * written back would have every non-UTF-8 character replaced with U+FFFD, so
 * the tools refuse those files and leave their bytes alone.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { executeServerTool } from '../../server/runtime/tools-middleware.js';
import { setTestHome, rmTestHome } from '../config/test-helpers.js';

let home;
let workspace;
before(async () => {
  home = setTestHome(process.env, 'minnow-file-encoding');
  workspace = path.join(home, 'project');
  await fs.mkdir(workspace, { recursive: true });
});
after(async () => { await rmTestHome(home); });

const call = async (name, args) => {
  const out = await executeServerTool(name, args, { workspaceRoot: workspace, filesystemAccessCeiling: 'workspace' });
  return typeof out === 'string' ? out : String(out.result);
};
const file = name => path.join(workspace, name);

const LEGACY = {
  'Latin-1': {
    bytes: Buffer.from('café crème\nsecond line\n', 'latin1'),
    label: /is text in a legacy 8-bit encoding \(probably Latin-1 or Windows-1252\), not UTF-8/,
  },
  'UTF-16 LE': {
    bytes: Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('wörld\r\nsecond line\r\n', 'utf16le')]),
    label: /is UTF-16 LE text, not UTF-8/,
  },
};

const EDITS = {
  save_file: { content: 'rewritten\n' },
  append_file: { content: 'appended\n' },
  insert_at_line: { line_number: 1, content: 'inserted' },
  replace_text_in_file: { search: 'second line', replace: 'changed line' },
  apply_patch: name => ({ patch: `*** Begin Patch\n*** Update File: ${name}\n@@\n-second line\n+changed line\n*** End Patch` }),
};

for (const [encoding, { bytes, label }] of Object.entries(LEGACY)) {
  for (const [tool, edit] of Object.entries(EDITS)) {
    test(`${tool} refuses a ${encoding} file and leaves its bytes unchanged`, async () => {
      const name = `${tool}-${encoding.replace(/\W+/g, '')}.txt`;
      await fs.writeFile(file(name), bytes);
      const result = await call(tool, { path: name, ...(typeof edit === 'function' ? edit(name) : edit) });
      assert.match(result, /^Error:/);
      assert.match(result, label);
      if (tool === 'apply_patch') assert.match(result, /patching would damage it/);
      else {
        assert.match(result, /U\+FFFD/);
        assert.match(result, /nothing was written/);
        assert.match(result, /execute_command/);
      }
      assert.deepEqual(await fs.readFile(file(name)), bytes);
    });
  }
}

test('a binary file is refused as binary, not as text', async () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00, 0xfe]);
  await fs.writeFile(file('hero.png'), png);
  const result = await call('append_file', { path: 'hero.png', content: 'x' });
  assert.match(result, /is binary data, not UTF-8.*Text tools cannot edit binary files/);
  assert.deepEqual(await fs.readFile(file('hero.png')), png);
});

test('UTF-8 files with non-ASCII text still edit normally through every tool', async () => {
  const original = 'café ✓\nsecond line\n';
  const expected = {
    save_file: 'rewritten\n',
    append_file: `${original}appended\n`,
    insert_at_line: `inserted\n${original}`,
    replace_text_in_file: 'café ✓\nchanged line\n',
    apply_patch: 'café ✓\nchanged line\n',
  };
  for (const [tool, edit] of Object.entries(EDITS)) {
    const name = `${tool}-utf8.txt`;
    await fs.writeFile(file(name), original, 'utf8');
    const result = await call(tool, { path: name, ...(typeof edit === 'function' ? edit(name) : edit) });
    assert.doesNotMatch(result, /^Error:/, `${tool}: ${result}`);
    assert.equal(await fs.readFile(file(name), 'utf8'), expected[tool], tool);
  }
});

test('a UTF-8 byte-order mark survives an edit, and save_file creates new files as UTF-8', async () => {
  await fs.writeFile(file('bom.txt'), '﻿café\nsecond line\n', 'utf8');
  assert.doesNotMatch(await call('replace_text_in_file', { path: 'bom.txt', search: 'second', replace: 'next' }), /^Error:/);
  assert.equal(await fs.readFile(file('bom.txt'), 'utf8'), '﻿café\nnext line\n');

  const created = 'naïve ✓\n';
  assert.doesNotMatch(await call('save_file', { path: 'nested/new.txt', content: created }), /^Error:/);
  assert.deepEqual(await fs.readFile(file('nested/new.txt')), Buffer.from(created, 'utf8'));
  assert.doesNotMatch(await call('append_file', { path: 'nested/appended.txt', content: created }), /^Error:/);
  assert.deepEqual(await fs.readFile(file('nested/appended.txt')), Buffer.from(created, 'utf8'));
});

test('a replace that matches nothing reports an error, so it never counts as an edited file', async () => {
  await fs.writeFile(file('no-match.txt'), 'first line\n', 'utf8');
  const result = await call('replace_text_in_file', { path: 'no-match.txt', search: 'not in this file', replace: 'x' });
  assert.match(result, /^Error: .*no-match\.txt\. No changes written\.$/);
  assert.equal(await fs.readFile(file('no-match.txt'), 'utf8'), 'first line\n');
});
