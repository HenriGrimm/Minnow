/**
 * The agent's file tools replace a user's file through a flushed temp and a
 * rename, so a write that fails part-way (disk full, crash) never leaves the
 * file truncated. Files that must keep their identity are still written in
 * place.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { useScratchHome } from '../helpers/scratch-home.mjs';

let home;
let workspace;
before(async () => {
  home = useScratchHome('replace-user-file');
  workspace = path.join(home.dir, 'project');
  await fs.mkdir(workspace, { recursive: true });
});
after(() => home.restore());

const file = (name) => path.join(workspace, name);
const isWindows = process.platform === 'win32';

/** Names in the folder that look like a write's leftovers. */
async function leftovers() {
  return (await fs.readdir(workspace)).filter((name) => /minnow-|\.tmp/.test(name));
}

/**
 * Simulate a disk that fills up half-way through any write into the
 * workspace: plain `fs.writeFile` truncates and writes half, as the real
 * call would, and so does a FileHandle write.
 */
function fillDiskDuringWrites(t) {
  const inWorkspace = (target) => typeof target === 'string' && path.resolve(target).startsWith(workspace);
  const enospc = () => Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });
  const writeFile = fs.writeFile;
  t.mock.method(fs, 'writeFile', async (target, data, options) => {
    if (!inWorkspace(target)) return writeFile(target, data, options);
    const bytes = Buffer.from(data);
    await writeFile(target, bytes.subarray(0, Math.floor(bytes.length / 2)));
    throw enospc();
  });
  const open = fs.open;
  t.mock.method(fs, 'open', async (target, ...rest) => {
    const handle = await open(target, ...rest);
    if (inWorkspace(target) && /[wa]/.test(String(rest[0] ?? 'r'))) {
      const write = handle.writeFile.bind(handle);
      handle.writeFile = async (data) => {
        const bytes = Buffer.from(data);
        await write(bytes.subarray(0, Math.floor(bytes.length / 2)));
        throw enospc();
      };
    }
    return handle;
  });
}

describe('file tools under a failing disk', () => {
  test('every rewrite keeps the original file intact and leaves no temp behind', async (t) => {
    const { executeServerTool } = await import('../../server/runtime/tools-middleware.js');
    const call = async (name, args) => {
      try {
        const out = await executeServerTool(name, args, { workspaceRoot: workspace, filesystemAccessCeiling: 'workspace' });
        return typeof out === 'string' ? out : String(out.result);
      } catch (error) {
        return `Error: ${error.message}`;
      }
    };
    const original = `unique header\n${'line one\nline two\nline three\n'.repeat(200)}`;
    const cases = {
      save_file: { path: 'save.txt', content: 'replacement\n'.repeat(500) },
      replace_text_in_file: { path: 'replace.txt', search: 'line two', replace: 'LINE TWO' },
      insert_at_line: { path: 'insert.txt', line_number: 2, content: 'inserted' },
      import_workspace_file: { path: 'import.bin', content: Buffer.from('imported bytes\n'.repeat(500)).toString('base64') },
      apply_patch: {
        patch: '*** Begin Patch\n*** Update File: patch.txt\n@@\n unique header\n line one\n-line two\n+line 2\n*** End Patch\n',
      },
    };
    for (const name of ['save.txt', 'replace.txt', 'insert.txt', 'import.bin', 'patch.txt']) {
      await fs.writeFile(file(name), original);
    }
    fillDiskDuringWrites(t);
    for (const [tool, args] of Object.entries(cases)) {
      const out = await call(tool, args);
      assert.match(out, /ENOSPC|no space/i, `${tool} should report the failed write: ${out}`);
    }
    t.mock.restoreAll();
    for (const name of ['save.txt', 'replace.txt', 'insert.txt', 'import.bin', 'patch.txt']) {
      assert.equal(await fs.readFile(file(name), 'utf8'), original, `${name} must be untouched`);
    }
    assert.deepEqual(await leftovers(), []);
  });
});

describe('replaceUserFile', () => {
  test('replaces through a rename, keeps identity where a rename would break it, and cleans up', async (t) => {
    const { replaceUserFile } = await import('../../server/workspace/replace-user-file.js');

    // A plain file is replaced by rename and keeps its mode.
    await fs.writeFile(file('plain.sh'), 'old\n');
    if (!isWindows) await fs.chmod(file('plain.sh'), 0o750);
    assert.equal(await replaceUserFile(file('plain.sh'), 'new\n'), 'replaced');
    assert.equal(await fs.readFile(file('plain.sh'), 'utf8'), 'new\n');
    if (!isWindows) assert.equal((await fs.stat(file('plain.sh'))).mode & 0o777, 0o750);

    // A missing file is created.
    assert.equal(await replaceUserFile(file('fresh.txt'), 'hi'), 'created');
    assert.equal(await fs.readFile(file('fresh.txt'), 'utf8'), 'hi');

    // A hard link is written in place, so both names still share the content.
    await fs.writeFile(file('linked.txt'), 'old');
    await fs.link(file('linked.txt'), file('linked-twin.txt'));
    assert.equal(await replaceUserFile(file('linked.txt'), 'shared'), 'in-place');
    assert.equal(await fs.readFile(file('linked-twin.txt'), 'utf8'), 'shared');

    // A symlink stays a link; its target gets the new content.
    await fs.writeFile(file('real.txt'), 'old');
    let linked = true;
    try { await fs.symlink(file('real.txt'), file('alias.txt'), 'file'); } catch { linked = false; }
    if (linked) {
      assert.equal(await replaceUserFile(file('alias.txt'), 'via link'), 'replaced');
      assert.equal((await fs.lstat(file('alias.txt'))).isSymbolicLink(), true);
      assert.equal(await fs.readFile(file('real.txt'), 'utf8'), 'via link');
    }

    // A read-only file is not quietly replaced: the write fails as before.
    await fs.writeFile(file('locked.txt'), 'keep');
    await fs.chmod(file('locked.txt'), 0o444);
    const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
    if (!isRoot) {
      await assert.rejects(replaceUserFile(file('locked.txt'), 'nope'));
      assert.equal(await fs.readFile(file('locked.txt'), 'utf8'), 'keep');
    }
    await fs.chmod(file('locked.txt'), 0o644);

    // A file another program keeps open (rename refused) falls back to the in-place write.
    await fs.writeFile(file('busy.txt'), 'old');
    const busy = async () => { throw Object.assign(new Error('resource busy'), { code: 'EBUSY' }); };
    assert.equal(await replaceUserFile(file('busy.txt'), 'saved anyway', { rename: busy }), 'in-place');
    assert.equal(await fs.readFile(file('busy.txt'), 'utf8'), 'saved anyway');

    // Temps from an earlier crashed write are removed once stale; fresh ones are left alone.
    const stale = file('.plain.sh.minnow-999999-deadbeef.tmp');
    const fresh = file('.plain.sh.minnow-999999-cafebabe.tmp');
    await fs.writeFile(stale, 'x');
    await fs.writeFile(fresh, 'x');
    const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
    await fs.utimes(stale, old, old);
    await replaceUserFile(file('plain.sh'), 'newer\n');
    assert.deepEqual(await leftovers(), ['.plain.sh.minnow-999999-cafebabe.tmp']);
    await fs.rm(fresh);
    t.mock.restoreAll();
  });
});
