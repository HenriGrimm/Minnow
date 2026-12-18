import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { detectIndentation, editorConfigGlob, editorConfigIndent, resolveFormattingOptions } from '../../server/lsp/format-options.js';

test('a 2-space file stays 2 spaces, a 4-space file 4, a tab file tabs', () => {
  const two = 'function a() {\n  if (x) {\n    return 1;\n  }\n}\n';
  const four = 'def a():\n    if x:\n        return 1\n    return 2\n';
  const tabs = 'func a() {\n\tif x {\n\t\treturn 1\n\t}\n}\n';
  assert.deepEqual(detectIndentation(two), { insertSpaces: true, tabSize: 2 });
  assert.deepEqual(detectIndentation(four), { insertSpaces: true, tabSize: 4 });
  assert.deepEqual(detectIndentation(tabs), { insertSpaces: false, tabSize: 4 });
  assert.equal(detectIndentation('one line\nanother\n'), null);
  // JSDoc continuation lines (" * ") are not a 1-space indent.
  assert.deepEqual(detectIndentation('/**\n * doc\n */\nfunction a() {\n  return 1;\n}\n'), { insertSpaces: true, tabSize: 2 });
});

test('EditorConfig globs match like EditorConfig', () => {
  assert.equal(editorConfigGlob('*').test('src/a.ts'), true);
  assert.equal(editorConfigGlob('*.{js,ts}').test('src/a.ts'), true);
  assert.equal(editorConfigGlob('*.{js,ts}').test('src/a.md'), false);
  assert.equal(editorConfigGlob('src/*.ts').test('src/a.ts'), true);
  assert.equal(editorConfigGlob('src/*.ts').test('lib/src/a.ts'), false);
  assert.equal(editorConfigGlob('**.py').test('a/b/c.py'), true);
  assert.equal(editorConfigGlob('Makefile').test('tools/Makefile'), true);
});

test('.editorconfig wins over the file, nearer files win, and root stops the walk', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-editorconfig-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  await fs.mkdir(path.join(root, 'project/packages/go'), { recursive: true });
  await fs.writeFile(path.join(root, '.editorconfig'), '[*]\nindent_style = tab\n');
  await fs.writeFile(path.join(root, 'project/.editorconfig'), 'root = true\n\n[*]\nindent_style = space\nindent_size = 4\n\n[*.{json,yml}]\nindent_size = 2\n');
  await fs.writeFile(path.join(root, 'project/packages/go/.editorconfig'), '[*.go]\nindent_style = tab\n');
  const project = path.join(root, 'project');
  assert.deepEqual(await editorConfigIndent(path.join(project, 'src/a.ts'), project), { insertSpaces: true, tabSize: 4 });
  assert.deepEqual(await editorConfigIndent(path.join(project, 'package.json'), project), { insertSpaces: true, tabSize: 2 });
  assert.deepEqual(await editorConfigIndent(path.join(project, 'packages/go/main.go'), project), { insertSpaces: false, tabSize: 4 });
  const twoSpaceFile = 'a:\n  b: 1\n';
  assert.deepEqual(await resolveFormattingOptions({ absolutePath: path.join(project, 'src/a.ts'), workspaceRoot: project, text: twoSpaceFile, tabSize: 8 }),
    { insertSpaces: true, tabSize: 4 });
  assert.deepEqual(await resolveFormattingOptions({ absolutePath: path.join(root, 'elsewhere/x.ts'), workspaceRoot: path.join(root, 'elsewhere'), text: twoSpaceFile, tabSize: 4 }),
    { insertSpaces: true, tabSize: 2 });
});
