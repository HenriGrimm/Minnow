/**
 * Atomic-write temp files: one helper, one name grammar, a backup filter that
 * knows every shape, and a boot sweep that removes only what is provably
 * abandoned.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { useScratchHome } from '../helpers/scratch-home.mjs';

const UUID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const DAY = 24 * 60 * 60 * 1000;

// Windows ignores a pid's low two bits, so probe for a pid that is gone.
function deadPid() {
  for (let pid = 999_996; pid > 4; pid -= 4) {
    try { process.kill(pid, 0); } catch (err) { if (err.code === 'ESRCH') return pid; }
  }
  throw new Error('no unused pid found');
}

let home;
before(() => { home = useScratchHome('atomic-temps'); });
after(() => home.restore());

/** @param {string} rel @param {string} body @param {number} [ageMs] */
function put(rel, body = '{}', ageMs = 0) {
  const file = path.join(home.dir, ...rel.split('/'));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  if (ageMs) {
    const when = new Date(Date.now() - ageMs);
    fs.utimesSync(file, when, when);
  }
  return file;
}

function tempsIn(dir) {
  return fs.readdirSync(dir).filter((name) => /tmp/.test(name));
}

describe('temp-name grammar', () => {
  test('the backup junk filter knows every temp shape the writers produce', async () => {
    const { isJunkName } = await import('../../server/backup/catalog.js');
    for (const name of [
      'config.json.tmp-1234-1700000000000',
      `config.json.tmp-1234-${UUID}`,
      `.key.tmp-${UUID}`,
      'vectors.json.1234.1700000000000.tmp',
      `page.md.${UUID}.tmp`,
      `page.md.${UUID}.bak.tmp`,
      '.devices.json.1234.0123456789abcdef.tmp',
      'capabilities.json.mntmp-1234-1700000000000-0a1b2c3d',
    ]) {
      assert.equal(isJunkName(name), true, name);
    }
    for (const name of ['notes.tmp', 'report.2024.tmp', 'config.json', 'draft.tmp.md']) {
      assert.equal(isJunkName(name), false, name);
    }
  });
});

describe('writeFileAtomic', () => {
  test('a failed verification or rename keeps the old file and leaves no temp', async () => {
    const { writeFileAtomic } = await import('../../server/runtime/atomic-file.js');
    const file = put('atomic/target.json', '{"v":1}');
    await assert.rejects(writeFileAtomic(file, '{"v":2}', {
      beforeRename: async () => { throw new Error('verify failed'); },
    }), /verify failed/);
    await assert.rejects(writeFileAtomic(file, '{"v":3}', {
      rename: async () => { throw Object.assign(new Error('cross-device'), { code: 'EXDEV' }); },
    }), /cross-device/);
    assert.equal(fs.readFileSync(file, 'utf8'), '{"v":1}');
    assert.deepEqual(tempsIn(path.dirname(file)), []);
    await writeFileAtomic(file, '{"v":4}');
    assert.equal(fs.readFileSync(file, 'utf8'), '{"v":4}');
    assert.deepEqual(tempsIn(path.dirname(file)), []);
  });
});

describe('writers', () => {
  test('a vector store write that fails to rename leaves no multi-megabyte temp behind', async (t) => {
    const { createVectorStore } = await import('../../server/engine/vector-store.js');
    const dir = path.join(home.dir, 'brain-vectors');
    fs.mkdirSync(dir, { recursive: true });
    const store = createVectorStore(() => ({ vectorsPath: path.join(dir, 'vectors.json') }));
    await store.saveVectorStore({ model: 'm', vectors: {} });
    const rename = fsp.rename;
    const mocked = t.mock.method(fsp, 'rename', async (source, destination) => {
      if (String(destination).endsWith('vectors.json')) throw Object.assign(new Error('cross-device'), { code: 'EXDEV' });
      return rename(source, destination);
    });
    try {
      await assert.rejects(store.saveVectorStore({ model: 'm', vectors: { a: [1, 2, 3] } }));
    } finally {
      mocked.mock.restore();
    }
    assert.deepEqual(tempsIn(dir), []);
  });

  test('concurrent capability merges for one provider keep every model', async () => {
    const { mergeCapabilities, readCapabilities } = await import('../../server/providers/capabilities-store.js');
    await Promise.all(['alpha', 'beta', 'gamma', 'delta'].map((model) =>
      mergeCapabilities('merge-test', { [model]: { tools: true } })));
    const file = await readCapabilities('merge-test');
    assert.deepEqual(Object.keys(file.models).sort(), ['alpha', 'beta', 'delta', 'gamma']);
    assert.deepEqual(tempsIn(path.join(home.dir, 'providers', 'merge-test')), []);
  });
});

describe('boot sweep', () => {
  test('removes only abandoned temps of Minnow data, guarded by age, pid and target', async () => {
    const { sweepStaleTempFiles } = await import('../../server/runtime/temp-sweep.js');
    const dead = deadPid();
    const old = 3 * DAY;
    put('config.json');
    put(`config.json.tmp-${dead}-1700000000000`, '{}', old);
    put('brain/vectors.json');
    put(`brain/vectors.json.${dead}.1700000000000.tmp`, 'x'.repeat(4096), old);
    put('providers/p/capabilities.json');
    put(`providers/p/capabilities.json.mntmp-${dead}-1700000000000-0a1b2c3d`, '{}', old);
    put('auth/devices.json');
    put(`auth/.devices.json.${dead}.0123456789abcdef.tmp`, '{}', old);

    // Every one of these must survive.
    put('providers/p/profile.json');
    put(`providers/p/profile.json.tmp-${dead}-1700000000001`, '{}', 0); // fresh
    put(`providers/p/profile.json.tmp-${process.pid}-1700000000002`, '{}', old); // live writer
    put(`memory/missing.json.tmp-${dead}-1700000000003`, '{}', old); // only copy
    put('workspace/notes.json');
    put(`workspace/notes.json.tmp-${dead}-1700000000004`, '{}', old); // Sandbox: user files
    put('chats/a/b.json');
    put(`chats/a/b.json.tmp-${dead}-1700000000005`, '{}', old); // Sandbox: user files
    put('models/m.gguf.partial', 'x', old); // model download
    put('models/index.json');
    put(`models/index.json.tmp-${dead}-1700000000006`, '{}', old); // models are not swept
    put('skills/observations.json');
    put('skills/observations.json.tmp', '{}', old); // bare .tmp is never touched
    put('brain/notes.tmp', 'mine', old);
    put('pre-restore/x/config.json');
    put(`pre-restore/x/config.json.tmp-${dead}-1700000000007`, '{}', old);

    const result = await sweepStaleTempFiles({ home: home.dir });
    assert.deepEqual(result.removed.sort(), [
      'auth/.devices.json.' + dead + '.0123456789abcdef.tmp',
      `brain/vectors.json.${dead}.1700000000000.tmp`,
      `config.json.tmp-${dead}-1700000000000`,
      `providers/p/capabilities.json.mntmp-${dead}-1700000000000-0a1b2c3d`,
    ].sort());
    const reasons = Object.fromEntries(result.kept.map((row) => [row.path, row.reason]));
    assert.equal(reasons[`providers/p/profile.json.tmp-${dead}-1700000000001`], 'fresh');
    assert.equal(reasons[`providers/p/profile.json.tmp-${process.pid}-1700000000002`], 'live-writer');
    assert.equal(reasons[`memory/missing.json.tmp-${dead}-1700000000003`], 'target-missing');
    for (const rel of [
      `workspace/notes.json.tmp-${dead}-1700000000004`,
      `chats/a/b.json.tmp-${dead}-1700000000005`,
      'models/m.gguf.partial',
      `models/index.json.tmp-${dead}-1700000000006`,
      'skills/observations.json.tmp',
      'brain/notes.tmp',
      `pre-restore/x/config.json.tmp-${dead}-1700000000007`,
    ]) {
      assert.ok(fs.existsSync(path.join(home.dir, ...rel.split('/'))), `${rel} must survive`);
    }
    assert.ok(result.bytes >= 4096);
  });

  test('bootstrap runs the sweep', () => {
    const source = fs.readFileSync(path.resolve('server/runtime/bootstrap.js'), 'utf8');
    assert.match(source, /sweepStaleTempFilesAtBoot\(\)/);
  });
});

describe('ledger', () => {
  // Writers that still build their own temp names. Shrink this list as they
  // move to writeFileAtomic; never grow it.
  const ALLOWED = new Map([
    ['server/auth/device-store.js', 'sync writer, unique hex name, removes its temp'],
    ['server/auth/handoff.js', 'unique hex name, removes its temp'],
    ['server/auth/mcp-store.js', 'unique hex name, removes its temp'],
    ['server/backup/restore-apply.js', 'store-free boot code, sync and flushed'],
    ['server/brain/store.js', 'atomicWritePage keeps a .bak copy; removes its temps'],
    ['server/config/store.js', 'flushed, exclusive, removes its temp; tests pin the name'],
    ['server/generations/agent-cli/checkpoints.js', 'outside the backed-up home'],
    ['server/generations/agent-cli/claude-state.js', 'outside the backed-up home'],
    ['server/generations/allowance.js', 'unique name, removes its temp'],
    ['server/godot/installer.js', 'replace-on-EPERM fallback of its own'],
    ['server/model-routers/store.js', 'unique name, removes its temp'],
    ['server/models/codex-cli-catalog.js', 'unique name, removes its temp'],
    ['server/models/mtplx-descriptor.js', 'cache under models/, not swept'],
    ['server/plugins/manager.js', 'unique name, removes its temp'],
    ['server/runtime/host-lock.js', 'sync heartbeat under run/'],
    ['server/security/secret-box.js', 'key publication by hard link'],
    ['server/skills/library/provenance.js', 'unique name, removes its temp'],
    ['server/voice/download.js', 'download staging'],
    ['server/workspace/folder-rebind.js', 'one-shot migration rewrite'],
    ['server/workspace/replace-user-file.js', "user files: its own temp shape in the user's folder, removes stale siblings"],
    ['server/worktree/local-environment.js', 'private env staging inside a worktree checkout'],
    ['server/worktree/multi-repo.js', 'inside a worktree checkout, removes its temp'],
  ]);
  const TEMP_NAME = /\$\{[^}]*\}[^`\s]*\.tmp(?:-|`)|['"]\.tmp-?['"]/;

  function serverSources() {
    const root = path.resolve('server');
    return fs.readdirSync(root, { recursive: true })
      .filter((file) => String(file).endsWith('.js'))
      .map((file) => ({
        rel: path.join('server', String(file)).replaceAll('\\', '/'),
        text: fs.readFileSync(path.join(root, String(file)), 'utf8'),
      }));
  }

  test('server writers build temp names only through writeFileAtomic', () => {
    const offenders = serverSources()
      .filter(({ rel, text }) => rel !== 'server/runtime/atomic-file.js' && !ALLOWED.has(rel) && TEMP_NAME.test(text))
      .map(({ rel }) => rel);
    assert.deepEqual(offenders, [], 'use writeFileAtomic from server/runtime/atomic-file.js');
    // Shrinking only: a writer that moved over must leave the list.
    const sources = new Map(serverSources().map(({ rel, text }) => [rel, text]));
    const stale = [...ALLOWED.keys()].filter((rel) => !TEMP_NAME.test(sources.get(rel) ?? ''));
    assert.deepEqual(stale, [], 'remove migrated writers from the allowlist');
  });
});
