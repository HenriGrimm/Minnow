import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { readPersistedDefaultWorkspace } from '../../electron/default-workspace.ts';

let home: string;
const save = (workspace: unknown) => fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ workspace }));

beforeEach(() => { home = fs.mkdtempSync(path.join(os.tmpdir(), 'minnow-default-ws-')); });
afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

test('a cold boot lands in the chosen folder while it exists', () => {
  const folder = path.join(home, 'project');
  fs.mkdirSync(folder);
  save({ path: folder });
  assert.equal(readPersistedDefaultWorkspace(home), folder);
  save({ path: folder, userChosen: false });
  assert.equal(readPersistedDefaultWorkspace(home), '');
});

test('a moved or deleted folder, or a file in its place, opens the folder gate', () => {
  const folder = path.join(home, 'project');
  save({ path: folder });
  assert.equal(readPersistedDefaultWorkspace(home), '');
  fs.writeFileSync(folder, '');
  assert.equal(readPersistedDefaultWorkspace(home), '');
});

test('no usable config opens the folder gate', () => {
  assert.equal(readPersistedDefaultWorkspace(home), '');
  fs.writeFileSync(path.join(home, 'config.json'), '{');
  assert.equal(readPersistedDefaultWorkspace(home), '');
});
