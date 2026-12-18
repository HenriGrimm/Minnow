/**
 * A damaged sessions store is quarantined with a manifest, the user is told
 * (until they dismiss it), the damaged files are kept out of backups and are
 * never pruned before that, and copies are taken often enough to restore from.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, beforeEach, describe, test } from 'node:test';
import Database from 'better-sqlite3';
import { useScratchHome } from '../helpers/scratch-home.mjs';
import { createConfigTestServer, httpRequest } from './test-helpers.js';

const ALPHA = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';

let home;
let db;
let paths;
let repo;
let snap;
let server;
let baseUrl;
before(async () => {
  home = useScratchHome('sessions-recovery');
  db = await import('../../server/config/sessions-db.js');
  paths = await import('../../server/config/sessions-paths.js');
  repo = await import('../../server/config/sessions-repo.js');
  snap = await import('../../server/config/sessions-snapshot.js');
  server = createConfigTestServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  snap.stopSessionsSnapshotLoop?.();
  await new Promise((resolve) => server.close(resolve));
  db.closeSessionsDb();
  home.restore();
});
beforeEach(() => {
  db.closeSessionsDb();
  fs.rmSync(path.join(home.dir, 'sessions'), { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  fs.mkdirSync(path.join(home.dir, 'sessions'), { recursive: true });
});

function seed() {
  repo.writeWholeSessionState({
    version: 6, activeId: ALPHA, sidebarCollapsed: false, lastActiveChatIdByWorkspace: {}, lastActiveChatIdByApp: {}, groups: [],
    chats: [{
      id: ALPHA, name: 'Alpha', workspacePath: '', modelId: '', modeId: 'build', lastStats: null, modelInfo: {},
      updatedAt: 1_700_000_000_000, lastMessageAt: 1_700_000_000_000,
      history: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'hi' }],
    }],
  });
}

/** Damage the messages b-tree so quick_check fails but the store still opens. */
function corrupt() {
  db.closeSessionsDb();
  const base = paths.sessionsDbPath();
  const probe = new Database(base);
  const pageSize = probe.pragma('page_size', { simple: true });
  const root = probe.prepare("SELECT rootpage FROM sqlite_master WHERE type='table' AND name='messages'").get().rootpage;
  probe.close();
  for (const suffix of ['-wal', '-shm']) fs.rmSync(base + suffix, { force: true });
  const fd = fs.openSync(base, 'r+');
  fs.writeSync(fd, Buffer.alloc(pageSize, 0xee), 0, pageSize, (root - 1) * pageSize);
  fs.closeSync(fd);
  return fs.readFileSync(base);
}

const quarantineRoot = () => path.join(home.dir, 'sessions', 'quarantine');
const readManifest = (id) => JSON.parse(fs.readFileSync(path.join(quarantineRoot(), id, 'manifest.json'), 'utf8'));

describe('recovery from a damaged store', () => {
  test('restores the snapshot, keeps the damaged file with a manifest, and tells the user until dismissed', async () => {
    seed();
    const taken = await snap.snapshotSessionsDb(db.getSessionsDb(), { force: true });
    assert.equal(taken.ok, true, taken.reason);
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(taken.file, twoHoursAgo, twoHoursAgo);
    const damaged = corrupt();

    db.getSessionsDb();
    const [id] = fs.readdirSync(quarantineRoot());
    const manifest = readManifest(id);
    assert.equal(manifest.source, 'snapshot');
    assert.equal(manifest.snapshotFile, path.basename(taken.file));
    assert.equal(manifest.acknowledgedAt, null);
    assert.notEqual(manifest.quickCheck, 'ok');
    const stored = manifest.files.find((file) => file.name === 'sessions.db');
    assert.equal(stored.bytes, damaged.length);
    assert.equal(stored.sha256, crypto.createHash('sha256').update(damaged).digest('hex'));
    assert.deepEqual(fs.readFileSync(path.join(quarantineRoot(), id, 'sessions.db')), damaged);

    const status = (await httpRequest(baseUrl, 'GET', '/api/config/status')).json;
    assert.equal(status.sessionsRecovery.source, 'snapshot');
    assert.equal(status.sessionsRecovery.quarantinePath, path.join(quarantineRoot(), id));
    assert.equal(
      status.sessionsRecovery.message,
      'Minnow found a problem with your chat history and restored it from a copy saved 2 hours ago. Chats changed after that may be missing. The damaged file was kept.',
    );

    assert.equal((await httpRequest(baseUrl, 'POST', '/api/config/sessions/recovery/ack')).status, 200);
    assert.equal((await httpRequest(baseUrl, 'GET', '/api/config/status')).json.sessionsRecovery, undefined);
    assert.ok(readManifest(id).acknowledgedAt);
  });

  test('with no copy to restore from, says so and still keeps the damaged file', async () => {
    seed();
    corrupt();
    db.getSessionsDb();
    const [id] = fs.readdirSync(quarantineRoot());
    assert.equal(readManifest(id).source, 'empty');
    const status = (await httpRequest(baseUrl, 'GET', '/api/config/status')).json;
    assert.equal(status.sessionsRecovery.message, "Minnow found a problem with your chat history and couldn't restore it. The damaged file was kept.");
  });

  test('keeps the newest three quarantines and never deletes one the user has not dismissed', async () => {
    const root = quarantineRoot();
    const old = (id, acknowledgedAt) => {
      fs.mkdirSync(path.join(root, id), { recursive: true });
      fs.writeFileSync(path.join(root, id, 'sessions.db'), 'damaged');
      fs.writeFileSync(path.join(root, id, 'manifest.json'), JSON.stringify({ id, detectedAt: `${id.slice(0, 10)}T00:00:00.000Z`, acknowledgedAt }));
    };
    old('2020-01-01T00-00-00-000Z', '2020-01-02T00:00:00.000Z');
    old('2020-02-01T00-00-00-000Z', null);
    old('2020-03-01T00-00-00-000Z', '2020-03-02T00:00:00.000Z');
    old('2020-04-01T00-00-00-000Z', '2020-04-02T00:00:00.000Z');
    seed();
    corrupt();
    db.getSessionsDb();
    const kept = fs.readdirSync(root).sort();
    assert.equal(kept.length, 4);
    assert.deepEqual(kept.slice(0, 3), ['2020-02-01T00-00-00-000Z', '2020-03-01T00-00-00-000Z', '2020-04-01T00-00-00-000Z']);
    // Dismissing lets the older unacknowledged one go.
    await httpRequest(baseUrl, 'POST', '/api/config/sessions/recovery/ack');
    assert.deepEqual(fs.readdirSync(root).sort().slice(0, 2), ['2020-03-01T00-00-00-000Z', '2020-04-01T00-00-00-000Z']);
    assert.equal(fs.readdirSync(root).length, 3);
  });

  test('backups leave the quarantine out and a restore keeps it', async () => {
    const { findRootForPath, isExcludedByRoot } = await import('../../server/backup/catalog.js');
    const rel = 'sessions/quarantine/2026-01-01T00-00-00-000Z/sessions.db';
    const { spec } = findRootForPath(rel);
    assert.equal(isExcludedByRoot(spec, rel), true);
    assert.ok(spec.exclude?.includes('quarantine'), 'exclude (kept on restore), not omit');
  });
});

describe('copies to restore from', () => {
  test('a new build copies the store aside before its schema code changes it', async () => {
    seed();
    const store = db.getSessionsDb();
    db.writeSessionMeta(store, 'schemaAppliedBy', '0.0.1+0');
    // An index the new build's schema code adds back: a real migration.
    store.exec('DROP INDEX idx_chats_group_id');
    db.closeSessionsDb();
    const before = snap.listSessionsSnapshots().length;
    db.getSessionsDb();
    const snapshots = snap.listSessionsSnapshots();
    assert.equal(snapshots.length, before + 1);
    assert.match(path.basename(snapshots[0]), /before-update\.db$/);
    assert.equal(snap.verifySessionsSnapshot(snapshots[0]), true);
    // Same build again: no new copy.
    db.closeSessionsDb();
    db.getSessionsDb();
    assert.equal(snap.listSessionsSnapshots().length, before + 1);
  });

  test('a new build whose schema code changes nothing takes no copy', async () => {
    seed();
    const store = db.getSessionsDb();
    db.writeSessionMeta(store, 'schemaAppliedBy', '0.0.1+0');
    const rows = store.prepare('SELECT COUNT(*) FROM chats').pluck().get();
    db.closeSessionsDb();
    const before = snap.listSessionsSnapshots().length;
    const reopened = db.getSessionsDb();
    assert.equal(snap.listSessionsSnapshots().length, before, 'no whole-store copy');
    assert.notEqual(db.readSessionMeta(reopened, 'schemaAppliedBy'), '0.0.1+0', 'the new stamp is recorded');
    assert.equal(reopened.prepare('SELECT COUNT(*) FROM chats').pluck().get(), rows);
    assert.equal(reopened.inTransaction, false);
  });

  test('the running snapshot skips a store that has not changed since the newest copy', async () => {
    seed();
    db.getSessionsDb();
    const first = await snap.snapshotSessionsDbIfDue({ minAgeMs: 0, onlyIfChanged: true });
    assert.equal(first.ok, true, first.reason);
    const idle = await snap.snapshotSessionsDbIfDue({ minAgeMs: 0, onlyIfChanged: true });
    assert.deepEqual(idle, { ok: false, reason: 'unchanged' });
    assert.equal(snap.listSessionsSnapshots().length, 1);
    assert.equal(typeof snap.startSessionsSnapshotLoop, 'function');
    const source = fs.readFileSync(path.resolve('server/runtime/bootstrap.js'), 'utf8');
    assert.match(source, /startSessionsSnapshotLoop\(\)/);
  });
});

describe('minnow run', () => {
  test('prints the recovery notice to stderr', async (t) => {
    const { warnAboutSessionsRecovery } = await import('../../src/headless/sessions-recovery-warning.ts');
    const message = "Minnow found a problem with your chat history and couldn't restore it. The damaged file was kept.";
    t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true, sessionsRecovery: { message, quarantinePath: '/q/1' } }));
    const lines = [];
    await warnAboutSessionsRecovery((line) => lines.push(line));
    assert.deepEqual(lines, [message, 'Damaged file kept in: /q/1']);
  });
});

describe('the app notice', () => {
  test('stays until dismissed, offers Show file, and Dismiss acknowledges it', async (t) => {
    const { Window } = await import('happy-dom');
    const win = new Window();
    const saved = { window: globalThis.window, document: globalThis.document, HTMLElement: globalThis.HTMLElement, raf: globalThis.requestAnimationFrame };
    Object.assign(globalThis, { window: win, document: win.document, HTMLElement: win.HTMLElement, requestAnimationFrame: (cb) => { cb(0); return 0; } });
    const calls = [];
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      calls.push([String(url), init?.method ?? 'GET']);
      return Response.json({ ok: true });
    });
    const { resetToastsForTests } = await import('../../src/ui/toast.ts');
    try {
      const { showSessionsRecoveryNotice } = await import('../../src/config/sessions-recovery-notice.ts');
      const message = 'Minnow found a problem with your chat history and restored it from a copy saved 2 hours ago. Chats changed after that may be missing. The damaged file was kept.';
      assert.equal(showSessionsRecoveryNotice({ recoveredAt: new Date().toISOString(), source: 'snapshot', snapshotTakenAt: null, quarantinePath: '/q/1', message }), true);
      const card = document.querySelector('.mn-toast');
      assert.ok(card?.textContent?.includes(message));
      const buttons = [...card.querySelectorAll('button')].map((button) => button.textContent?.trim());
      assert.ok(buttons.includes('Show file'));
      assert.ok(buttons.includes('Dismiss'));
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.ok(document.querySelector('.mn-toast'), 'no timeout closes it');
      [...card.querySelectorAll('button')].find((button) => button.textContent?.trim() === 'Dismiss').click();
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.deepEqual(calls.filter(([url]) => url.includes('/recovery/ack')), [['/api/config/sessions/recovery/ack', 'POST']]);
    } finally {
      resetToastsForTests();
      Object.assign(globalThis, { window: saved.window, document: saved.document, HTMLElement: saved.HTMLElement, requestAnimationFrame: saved.raf });
    }
  });
});
