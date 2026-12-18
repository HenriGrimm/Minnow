import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { toolApplyPatch } from '../../server/tools/apply-patch.js';
import { parsePatch, patchText } from '../../src/lib/apply-patch.mjs';
import { pathAccessStore } from '../../server/runtime/path-access.js';
import { blockPlanModeWrite } from '../../server/tools/plan-write-guard.js';
import { DEFAULT_HEADLESS_TOOL_IDS } from '../../server/runner/tool-set.js';
import { BUILT_IN_TOOLS } from '../../server/tools/builtin-catalog.js';
import { ALL_TOOL_IDS } from '../../server/config/tool-ids.js';
import { normalizeToolConfig } from '../../server/config/validators.js';

const patch = body => `*** Begin Patch\n${body}\n*** End Patch`;
async function workspace(t, fn) {
  const root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'minnow-patch-'));
  t.after(() => fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return pathAccessStore.run({ workspaceRootOverride: root, allowOutsideWorkspace: false }, () => fn(root));
}

test('ambiguous candidates refer to the on-disk lines after an earlier insertion', () => {
  const sections = [
    { before: ['start'], after: ['start', 'added'], anchor: '' },
    { before: ['same'], after: ['changed'], anchor: '', lineHint: 5 },
  ];
  // Lines 4 and 6 (after the insertion shifts them to 5 and 7) are equally near hint 5 + 1.
  const text = 'start\nx\nx\nsame\nx\nsame\nx\n';
  assert.throws(() => patchText(text, sections, 'doc'), /doc, hunk 2 of 2, 2 matches at lines 4, 6\)/);
  const first = [{ before: ['same'], after: ['changed'], anchor: '' }];
  assert.throws(() => patchText('same\n'.repeat(7), first, 'doc'), /doc, hunk 1 of 1, 7 matches at lines 1, 2, 3, 4, 5, …\)\. Add more surrounding lines/);
});

test('a repeated context goes after the previous hunk, its anchor, or nearest its line hint', () => {
  const hunks = body => parsePatch(patch(`*** Update File: a\n${body}`))[0].hunks;
  const file = 'fn a\n  return 1;\nfn b\n  return 1;\nfn c\n  return 1;\n';
  // A later hunk applies in file order: the first match after the previous hunk.
  assert.equal(patchText(file, hunks('@@\n fn b\n@@\n-  return 1;\n+  return 2;')),
    'fn a\n  return 1;\nfn b\n  return 2;\nfn c\n  return 1;\n');
  // An anchor places a first hunk.
  assert.equal(patchText(file, hunks('@@ fn c\n-  return 1;\n+  return 3;')),
    'fn a\n  return 1;\nfn b\n  return 1;\nfn c\n  return 3;\n');
  // A unified-diff header is a hint, not an anchor; section text after it is ignored.
  const hinted = hunks('@@ -4,1 +4,1 @@ fn b\n-  return 1;\n+  return 2;');
  assert.deepEqual([hinted[0].anchor, hinted[0].lineHint], ['', 4]);
  assert.equal(patchText(file, hinted), 'fn a\n  return 1;\nfn b\n  return 2;\nfn c\n  return 1;\n');
  assert.equal(patchText(file, hunks('@@ -6\n-  return 1;\n+  return 3;')),
    'fn a\n  return 1;\nfn b\n  return 1;\nfn c\n  return 3;\n');
  // Equally near two matches (line 5 sits between 4 and 6) is still ambiguous.
  assert.throws(() => patchText(file, hunks('@@ -5\n-  return 1;\n+  return 3;')), /3 matches at lines 2, 4, 6/);
  // A hint shifts by the lines earlier hunks added.
  assert.equal(patchText(file, hunks('@@\n fn a\n+// a\n@@ -6\n-  return 1;\n+  return 3;')),
    'fn a\n// a\n  return 1;\nfn b\n  return 1;\nfn c\n  return 3;\n');
  // A unique match ignores the hint entirely.
  assert.equal(patchText(file, hunks('@@ -1\n-fn c\n+fn z')), 'fn a\n  return 1;\nfn b\n  return 1;\nfn z\n  return 1;\n');
});

test('one patch adds, edits with CRLF, moves, deletes, and reports all changed paths', t => workspace(t, async root => {
  await fs.writeFile(path.join(root, 'edit.txt'), 'one\r\ntwo\r\nthree\r\n');
  await fs.writeFile(path.join(root, 'old.txt'), 'before\n');
  await fs.writeFile(path.join(root, 'delete.txt'), 'gone\n');
  const result = await toolApplyPatch({ patch: patch('*** Add File: nested/new.txt\n+new\n*** Update File: edit.txt\n@@\n one\n-two\n+TWO\n three\n*** Update File: old.txt\n*** Move to: renamed.txt\n@@\n-before\n+after\n*** Delete File: delete.txt') });
  assert.equal(await fs.readFile(path.join(root, 'edit.txt'), 'utf8'), 'one\r\nTWO\r\nthree\r\n');
  assert.equal(await fs.readFile(path.join(root, 'nested/new.txt'), 'utf8'), 'new\n');
  assert.equal(await fs.readFile(path.join(root, 'renamed.txt'), 'utf8'), 'after\n');
  await assert.rejects(fs.stat(path.join(root, 'old.txt')), { code: 'ENOENT' });
  await assert.rejects(fs.stat(path.join(root, 'delete.txt')), { code: 'ENOENT' });
  assert.equal(result.codeChange.additions, 3);
  assert.equal(result.codeChange.deletions, 3);
  assert.deepEqual(result.codeChange.paths, ['nested/new.txt', 'edit.txt', 'old.txt', 'renamed.txt', 'delete.txt']);
  assert.deepEqual(result.codeChange.files.map(f => [f.path, f.additions, f.deletions]), [
    ['nested/new.txt', 1, 0], ['edit.txt', 1, 1], ['renamed.txt', 1, 1], ['delete.txt', 0, 1],
  ]);
  assert.deepEqual(result.codeChange.files[1].diffLines.filter(l => l.type !== 'unchanged'), [
    { type: 'remove', text: 'two' }, { type: 'add', text: 'TWO' },
  ]);
}));

test('late mismatch and outside paths do not apply earlier valid edits', t => workspace(t, async root => {
  await fs.writeFile(path.join(root, 'a'), 'old\n');
  for (const tail of ['*** Update File: a\n@@\n-missing\n+new', '*** Add File: ../escape\n+bad']) {
    await assert.rejects(toolApplyPatch({ patch: patch(`*** Add File: new\n+new\n${tail}`) }));
    await assert.rejects(fs.stat(path.join(root, 'new')), { code: 'ENOENT' });
    assert.equal(await fs.readFile(path.join(root, 'a'), 'utf8'), 'old\n');
  }
}));

test('refuses overwrites, duplicate targets, binary files, and symlinks', t => workspace(t, async root => {
  await fs.writeFile(path.join(root, 'a'), 'old\n');
  await fs.writeFile(path.join(root, 'b'), 'keep\n');
  await fs.writeFile(path.join(root, 'binary'), Buffer.from([0xff, 0]));
  for (const body of ['*** Add File: a\n+bad', '*** Update File: a\n*** Move to: b\n@@\n-old\n+bad', '*** Add File: c\n+c\n*** Add File: c\n+c', '*** Update File: binary\n@@\n+bad']) {
    await assert.rejects(toolApplyPatch({ patch: patch(body) }));
  }
  await fs.mkdir(path.join(root, 'target'));
  await fs.symlink(path.join(root, 'target'), path.join(root, 'link'), 'junction');
  await assert.rejects(toolApplyPatch({ patch: patch('*** Add File: link/bad\n+bad') }), /symbolic link/);
  assert.equal(await fs.readFile(path.join(root, 'b'), 'utf8'), 'keep\n');
}));

test('a binary file can be deleted whole but never patched', t => workspace(t, async root => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0x00, 0xfe]);
  await fs.writeFile(path.join(root, 'hero.png'), png);
  await fs.writeFile(path.join(root, 'a'), 'old\n');
  await assert.rejects(toolApplyPatch({ patch: patch('*** Update File: hero.png\n@@\n+bad') }), /Cannot patch binary file: hero\.png/);
  // A later hunk that fails validation leaves the binary file untouched.
  await assert.rejects(toolApplyPatch({ patch: patch('*** Delete File: hero.png\n*** Update File: a\n@@\n-missing\n+new') }), /context/i);
  assert.deepEqual(await fs.readFile(path.join(root, 'hero.png')), png);
  const out = await toolApplyPatch({ patch: patch('*** Delete File: hero.png') });
  assert.match(out.result, /Delete: hero\.png/);
  assert.deepEqual(out.codeChange.paths, ['hero.png']);
  await assert.rejects(fs.stat(path.join(root, 'hero.png')), { code: 'ENOENT' });
}));

test('strict parsing, anchors, EOF, empty files, and missing trailing newline', () => {
  assert.throws(() => parsePatch('bad'), /Begin Patch/);
  assert.throws(() => parsePatch(patch('*** Update File: a')), /hunk/);
  const hunks = body => parsePatch(patch(`*** Update File: a\n${body}`))[0].hunks;
  assert.throws(() => patchText('a\na\n', hunks('@@\n-a\n+b')), /Ambiguous/);
  assert.equal(patchText('a\na\n', hunks('@@\n-a\n+b\n*** End of File')), 'a\nb\n');
  assert.equal(patchText('anchor\na', hunks('@@ anchor\n-a\n+b')), 'anchor\nb');
  assert.equal(patchText('', hunks('@@\n+new')), 'new\n');
  assert.equal(patchText('existing\n', hunks('@@\n+new')), 'existing\nnew\n');
});

test('envelope slips models make still parse; hunk content stays strict', () => {
  const body = '*** Update File: a\n@@\n-x\n+y';
  const expected = parsePatch(patch(body));
  // Seen on a board: no `*** Begin Patch`, and `*** End of File` after `*** End Patch`.
  assert.deepEqual(parsePatch(`${body}\n*** End Patch`), expected);
  assert.deepEqual(parsePatch(`${patch(body)}\n*** End of File\n`), expected);
  assert.deepEqual(parsePatch(`*** Begin Patch\n${body}`), expected);
  assert.throws(() => parsePatch('here is my patch:\n' + body), /Begin Patch/);
  // A blank context line whose leading space was stripped.
  const hunks = parsePatch(patch('*** Update File: a\n@@\n one\n\n-two\n+TWO'))[0].hunks;
  assert.equal(patchText('one\n\ntwo\n', hunks), 'one\n\nTWO\n');
  // A trailing blank line before the next file is not context.
  const files = parsePatch(patch('*** Update File: a\n@@\n-x\n+y\n\n*** Delete File: b'));
  assert.deepEqual(files[0].hunks[0].before, ['x']);
  assert.equal(files[1].kind, 'Delete');
  // Run 4: a bare `@@` with no lines left before the next file header.
  const trailing = parsePatch(patch('*** Update File: a\n@@\n-x\n+y\n@@\n*** Update File: b\n@@\n-p\n+q'));
  assert.equal(trailing[0].hunks.length, 1);
  assert.equal(trailing[1].hunks[0].after[0], 'q');
  // An empty anchored hunk lends its anchor to the next one.
  const lent = parsePatch(patch('*** Update File: a\n@@ fn b\n@@\n-  return 1;\n+  return 2;'))[0].hunks;
  assert.equal(lent.length, 1);
  assert.equal(lent[0].anchor, 'fn b');
  assert.equal(patchText('fn a\n  return 1;\nfn b\n  return 1;\n', lent), 'fn a\n  return 1;\nfn b\n  return 2;\n');
  // A file with nothing but empty hunks is still refused.
  assert.throws(() => parsePatch(patch('*** Update File: a\n@@\n@@')), /at least one @@ hunk/);
});

test('whitespace-tolerant context only when exact finds nothing, and errors name the hunk', () => {
  const hunks = body => parsePatch(patch(`*** Update File: a\n${body}`))[0].hunks;
  assert.equal(patchText('  if (x) {  \n    go();\n  }\n', hunks('@@\n if (x) {\n-  go();\n+  stop();\n }')), '  if (x) {  \n  stop();\n  }\n');
  // Exact wins over a looser match elsewhere, so a tolerant pass never makes it ambiguous.
  assert.equal(patchText('a \na\n', hunks('@@\n-a\n+b')), 'a \nb\n');
  assert.throws(() => patchText('a \na \n', hunks('@@\n-a\n+b')), /Ambiguous.*2 matches/);
  assert.throws(
    () => patchText('one\ntwo\nthree\n', hunks('@@\n-one\n+ONE\n@@\n two\n-four\n+FOUR'), 'src/a.ts'),
    /src\/a\.ts, hunk 2 of 2; context matches from line 2 but diverges at line 3: expected "four", file has "three"/,
  );
});

test('hunks listed out of file order still apply when the earlier match is unique and untouched', () => {
  const hunks = body => parsePatch(patch(`*** Update File: pages.css\n${body}`))[0].hunks;
  const css = '.pulse {\n  gap: 4px;\n}\n.mid {\n  color: red;\n}\n.filter {\n  gap: 8px;\n}\n';
  // Run 3 listed `.filter` (line 7) before `.pulse` (line 1) twice in a row.
  assert.equal(
    patchText(css, hunks('@@\n .filter {\n-  gap: 8px;\n+  gap: 12px;\n+  wrap: yes;\n }\n@@\n .pulse {\n-  gap: 4px;\n+  gap: 6px;\n }')),
    '.pulse {\n  gap: 6px;\n}\n.mid {\n  color: red;\n}\n.filter {\n  gap: 12px;\n  wrap: yes;\n}\n',
  );
  // A later forward hunk still finds its place after the out-of-order one moved lines.
  assert.equal(
    patchText(css, hunks('@@\n .mid {\n-  color: red;\n+  color: blue;\n@@\n .pulse {\n-  gap: 4px;\n@@\n .filter {\n-  gap: 8px;\n+  gap: 9px;')),
    '.pulse {\n}\n.mid {\n  color: blue;\n}\n.filter {\n  gap: 9px;\n}\n',
  );
  // Context made of lines an earlier hunk wrote is not a place to land.
  assert.throws(() => patchText('a\nb\nc\n', hunks('@@\n-c\n+C\n@@\n-a\n+A\n+x\n@@\n x\n-b\n+B')), /context not found/);
  // Two matches above the previous hunk stay refused, with the way out.
  assert.throws(
    () => patchText('x\ny\nx\nz\n', hunks('@@\n-z\n+Z\n@@\n-x\n+X')),
    /hunk 2 of 2\); it matches 2 times above it, at lines 1, 3\. List hunks in file order/,
  );
});

test('a mismatch quotes the current file lines so the retry needs no re-read', () => {
  const hunks = body => parsePatch(patch(`*** Update File: a\n${body}`))[0].hunks;
  const file = Array.from({ length: 40 }, (_, n) => `line ${n + 1}`).join('\n') + '\n';
  // Diverging context: quote from just above the match.
  const diverged = (() => { try { patchText(file, hunks('@@\n line 20\n line 21\n-line 99\n+new')); } catch (error) { return error.message; } })();
  assert.match(diverged, /diverges at line 22: expected "line 99", file has "line 22"\)\. The file now reads \(lines 18-26\):\n18\| line 18\n/);
  assert.match(diverged, /26\| line 26\nRewrite the hunk against these lines\.$/);
  // First line stale but a later context line is unique: quote around where the hunk should be.
  const stale = (() => { try { patchText(file, hunks('@@\n gone\n line 31\n-line 32\n+new')); } catch (error) { return error.message; } })();
  assert.match(stale, /first context line: "gone"\)\. The file now reads \(lines 28-36\):\n28\| line 28/);
  // Nothing recognisable: no quote, just the re-read advice.
  assert.throws(() => patchText(file, hunks('@@\n-nope\n+new')), /first context line: "nope"\)\. Re-read the file before retrying\.$/);
});

test('repeated updates share staged text and stats, and late mismatches write nothing', t => workspace(t, async root => {
  const target = path.join(root, 'a');
  await fs.writeFile(target, 'one\ntwo\n');
  const first = '*** Update File: a\n@@\n-one\n+ONE';
  await assert.rejects(toolApplyPatch({ patch: patch(first + '\n*** Update File: a\n@@\n-missing\n+bad') }), /context not found/);
  assert.equal(await fs.readFile(target, 'utf8'), 'one\ntwo\n');
  const out = await toolApplyPatch({ patch: patch(first + '\n*** Update File: a\n@@\n ONE\n-two\n+TWO') });
  assert.equal(await fs.readFile(target, 'utf8'), 'ONE\nTWO\n');
  assert.deepEqual(out.codeChange.paths, ['a']);
  assert.equal(out.codeChange.additions, 2);
  assert.equal(out.codeChange.deletions, 2);
}));

test('write failures restore earlier edits', t => workspace(t, async root => {
  const a = path.join(root, 'a'), b = path.join(root, 'b');
  await fs.writeFile(a, 'old-a\n');
  await fs.writeFile(b, 'old-b\n');
  // Edits replace the file through a temp and a rename; fail b's publication.
  const rename = fs.rename.bind(fs);
  let fail = true;
  t.mock.method(fs, 'rename', async (source, target) => {
    if (target === b && fail) { fail = false; throw Object.assign(new Error('simulated write failure'), { code: 'EIO' }); }
    return rename(source, target);
  });
  await assert.rejects(toolApplyPatch({ patch: patch('*** Update File: a\n@@\n-old-a\n+new-a\n*** Update File: b\n@@\n-old-b\n+new-b') }), /simulated write failure/);
  assert.equal(await fs.readFile(a, 'utf8'), 'old-a\n');
  assert.equal(await fs.readFile(b, 'utf8'), 'old-b\n');
}));

test('patch is catalogued and builder-only; Plan refuses even plan-document patches', () => {
  assert.ok(ALL_TOOL_IDS.includes('apply_patch'));
  assert.ok(BUILT_IN_TOOLS.some(t => t.id === 'apply_patch'));
  assert.ok(DEFAULT_HEADLESS_TOOL_IDS.includes('apply_patch'));
  assert.ok(blockPlanModeWrite('plan', 'apply_patch', { patch: patch('*** Add File: documentation/plans/a.md\n+plan') }));
});

test('existing editors get patch with Ask permission, preserving explicit off', () => {
  assert.equal('permissions' in normalizeToolConfig({ permissions: { default: { save_file: 'full' } } }), false);
  assert.equal('permissions' in normalizeToolConfig({ permissions: { default: { save_file: 'full', apply_patch: 'off' } } }), false);
  assert.equal('permissions' in normalizeToolConfig({ enabled: { save_file: true, apply_patch: false } }), false);
});
