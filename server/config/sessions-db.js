import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { getMinnowHome } from './home.js';
import {
  sessionsDbPath,
  sessionsJsonMigratedPath,
  sessionsRootDir,
  sessionsSnapshotsDir,
} from './sessions-paths.js';
import {
  ensureColumn,
  initSessionsSchema,
  readSessionMeta,
  writeSessionMeta,
  SESSIONS_DB_SCHEMA_VERSION,
} from './sessions-schema.js';
import { importJsonSessionsIfNeeded } from './sessions-import.js';
import { restoreSessionsDbFromNewestSnapshot, rotateSessionsSnapshots, verifySessionsSnapshot } from './sessions-snapshot.js';
import {
  acknowledgeSessionsQuarantines,
  finishQuarantineManifest,
  pruneSessionsQuarantines,
  quarantineSessionsDbFiles,
  sessionsQuarantineDir,
  sessionsRecoveryMessage,
} from './sessions-recovery.js';
import { runSessionsMaintenance } from './sessions-maintenance.js';
import { checkMappedSessionsIntegrity } from './sessions-integrity.js';
import { writeFileAtomicSync } from '../runtime/atomic-file.js';

/** @type {Map<string, import('better-sqlite3').Database>} */
const dbByCacheKey = new Map();
const initializationByCacheKey = new Map();
const verifiedConnections = new WeakMap();
const FULL_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const MAPPED_CHECK_MIN_BYTES = 256 * 1024 * 1024;

export {
  ensureColumn,
  readSessionMeta,
  writeSessionMeta,
  SESSIONS_DB_SCHEMA_VERSION,
};

function sessionsDbCacheKey() {
  return `${getMinnowHome()}\0sessions`;
}

function openSessionsDatabase({ prepared = false } = {}) {
  fs.mkdirSync(sessionsRootDir(), { recursive: true });
  const db = new Database(sessionsDbPath());
  try {
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    db.pragma('busy_timeout = 5000');
    if (!prepared) {
      const stamp = schemaStamp();
      const migrating = snapshotBeforeMigration(db, stamp);
      initSessionsSchema(db);
      if (migrating) writeSessionMeta(db, SCHEMA_STAMP_KEY, stamp);
    }
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

const SCHEMA_STAMP_KEY = 'schemaAppliedBy';
let cachedSchemaStamp = null;

/** App version plus table-layout version: a new build may migrate the store. */
function schemaStamp() {
  if (cachedSchemaStamp) return cachedSchemaStamp;
  let version = 'unknown';
  try {
    version = String(JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version ?? 'unknown');
  } catch {
    /* an unreadable manifest still gets a stable stamp */
  }
  cachedSchemaStamp = `${version}+${SESSIONS_DB_SCHEMA_VERSION}`;
  return cachedSchemaStamp;
}

/**
 * Whether this build's schema code would change the store. It runs inside a
 * transaction that is always rolled back; any table, index or row change
 * counts. Most app updates change no schema code, so their first launch
 * skips the whole-store copy.
 * @param {import('better-sqlite3').Database} db
 */
export function schemaCodeWouldChangeStore(db) {
  const schemaVersion = () => db.pragma('schema_version', { simple: true });
  const userVersion = () => db.pragma('user_version', { simple: true });
  const totalChanges = () => db.prepare('SELECT total_changes()').pluck().get();
  const before = [schemaVersion(), userVersion(), totalChanges()];
  db.exec('BEGIN IMMEDIATE');
  try {
    initSessionsSchema(db);
    const after = [schemaVersion(), userVersion(), totalChanges()];
    return after.some((value, index) => value !== before[index]);
  } catch (error) {
    if (isSessionsCorruption(error)) throw error;
    return true;
  } finally {
    if (db.inTransaction) db.exec('ROLLBACK');
  }
}

/**
 * Copy an existing store aside before a new build runs its schema code on it,
 * so a bad migration can be undone from `snapshots/`. `VACUUM INTO` reads a
 * consistent copy (WAL included) without the async backup API. A new build
 * whose schema code would change nothing takes no copy.
 * @param {import('better-sqlite3').Database} db
 * @param {string} stamp
 * @returns {boolean} whether the schema code is about to run for a new stamp
 */
function snapshotBeforeMigration(db, stamp) {
  const hasStore = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='chats'").get();
  if (!hasStore) return true;
  let applied = null;
  try { applied = readSessionMeta(db, SCHEMA_STAMP_KEY); } catch { /* pre-meta layout */ }
  if (applied === stamp) return false;
  if (!schemaCodeWouldChangeStore(db)) return true;
  const dir = sessionsSnapshotsDir();
  const finalPath = path.join(dir, `sessions-${new Date().toISOString().replace(/[:.]/g, '-')}-before-update.db`);
  const partialPath = `${finalPath}.partial`;
  try {
    fs.mkdirSync(dir, { recursive: true });
    db.prepare('VACUUM INTO ?').run(partialPath);
    if (!verifySessionsSnapshot(partialPath)) throw new Error('the copy failed quick_check');
    fs.renameSync(partialPath, finalPath);
    rotateSessionsSnapshots();
  } catch (error) {
    if (isSessionsCorruption(error)) throw error;
    console.warn('[sessions] Could not snapshot the store before updating it:', error.message);
  } finally {
    fs.rmSync(partialPath, { force: true });
  }
  return true;
}

// The receipt is valid for one launch. It describes the file after SQLite
// checkpointed and closed, not a snapshot that could hide a pending WAL.
function closedStoreSignature(file) {
  for (const suffix of ['-wal', '-shm', '-journal']) {
    if (fs.statSync(file + suffix, { throwIfNoEntry: false })) return null;
  }
  const stat = fs.statSync(file, { bigint: true });
  if (!stat.isFile() || !stat.ino || !stat.size) return null;
  return [stat.dev, stat.ino, stat.size, stat.birthtimeNs, stat.mtimeNs, stat.ctimeNs].join(':');
}

function consumeCleanClose(file) {
  const receipt = file + '.clean';
  try {
    const raw = fs.readFileSync(receipt, 'utf8');
    fs.unlinkSync(receipt);
    const { checkedAt, signature, stamp } = JSON.parse(raw);
    const age = Date.now() - checkedAt;
    if (Number.isSafeInteger(checkedAt) && age >= 0 && age < FULL_CHECK_INTERVAL_MS
      && stamp === schemaStamp() && signature && signature === closedStoreSignature(file)) return checkedAt;
  } catch { /* Missing, malformed or unreadable: use normal verification. */ }
  return null;
}

/** Prepare and recover the store before synchronous repository consumers start. */
export function initializeSessionsDb({ onStage } = {}) {
  const cacheKey = sessionsDbCacheKey();
  const existing = dbByCacheKey.get(cacheKey);
  if (existing) return Promise.resolve(existing);
  const pending = initializationByCacheKey.get(cacheKey);
  if (pending) return pending;

  const previous = consumeCleanClose(sessionsDbPath());
  onStage?.(previous ? 'reopen' : 'verify');
  const initialization = runSessionsMaintenance('initialize', { previous }).then(checkedAt => {
    const db = openSessionsDatabase({ prepared: true });
    if (checkedAt) verifiedConnections.set(db, checkedAt);
    dbByCacheKey.set(cacheKey, db);
    return db;
  }).finally(() => initializationByCacheKey.delete(cacheKey));
  initializationByCacheKey.set(cacheKey, initialization);
  return initialization;
}

/** Attach a maintenance worker to an already initialized store for a consistent read. */
export function openSessionsDbForRead() {
  const db = new Database(sessionsDbPath(), { readonly: true, fileMustExist: true });
  db.pragma('busy_timeout = 5000');
  dbByCacheKey.set(sessionsDbCacheKey(), db);
  return db;
}

/** Materialize the store in the maintenance worker before the host can use it. */
export async function prepareSessionsDb(previous = null) {
  const filePath = sessionsDbPath();
  if (previous) {
    let db;
    try {
      // Still open SQLite normally and run schema/legacy maintenance. Only
      // the page-by-page integrity scan can be reused, not its timestamp.
      db = openSessionsDatabase();
      importJsonSessionsIfNeeded(db);
      return previous;
    } catch (error) {
      if (!isSessionsCorruption(error)) throw error;
      // Confirm via the regular buffered recovery path below.
    } finally {
      db?.close();
    }
  }
  if ((process.arch === 'x64' || process.arch === 'arm64')
    && (fs.statSync(filePath, { throwIfNoEntry: false })?.size ?? 0) >= MAPPED_CHECK_MIN_BYTES
    && await prepareWithMappedCheck(filePath)) return Date.now();

  const db = getSessionsDb();
  closeSessionsDb();
  return verifiedConnections.get(db) ?? null;
}

async function prepareWithMappedCheck(filePath) {
  let db;
  try {
    db = openSessionsDatabase();
    // The child reads a committed WAL snapshot. Fence other SQLite writers until it reports.
    db.exec('BEGIN IMMEDIATE');
    try {
      const before = fs.statSync(filePath, { bigint: true, throwIfNoEntry: false });
      if (!before || !await checkMappedSessionsIntegrity(filePath)) return false;
      const after = fs.statSync(filePath, { bigint: true, throwIfNoEntry: false });
      if (!after || before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size
        || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) return false;
    } finally {
      db.exec('ROLLBACK');
    }
    importJsonSessionsIfNeeded(db);
    return true;
  } catch (error) {
    if (!isSessionsCorruption(error)) throw error;
    return false;
  } finally {
    db?.close();
  }
}

function isSessionsCorruption(error) {
  return error.code === 'SQLITE_NOTADB' || /^SQLITE_CORRUPT(?:_|$)/.test(error.code);
}

/** @param {string} filePath */
function mtimeIso(filePath) {
  try { return fs.statSync(filePath).mtime.toISOString(); } catch { return null; }
}

/**
 * Move a damaged store into quarantine and rebuild from the best copy:
 * the newest verified snapshot (a whole DB: FTS index, runs, meta, revision),
 * else the legacy JSON blob, else an empty store. Every step is recorded so
 * the app can tell the user and keep the damaged file until they dismiss it.
 * @param {string} quickCheck
 */
function recoverCorruptSessionsDb(quickCheck) {
  const detectedAt = new Date();
  const quarantine = quarantineSessionsDbFiles({ quickCheck, detectedAt });
  const restored = restoreSessionsDbFromNewestSnapshot();
  const db = openSessionsDatabase();
  /** @type {'snapshot' | 'legacy-json' | 'empty'} */
  let source = 'empty';
  let snapshotTakenAt = null;
  if (restored) {
    source = 'snapshot';
    snapshotTakenAt = mtimeIso(restored.file);
  } else {
    const imported = importJsonSessionsIfNeeded(db, { recovery: true });
    if (imported.migrated) {
      source = 'legacy-json';
      snapshotTakenAt = mtimeIso(sessionsJsonMigratedPath());
    }
  }
  writeSessionMeta(db, 'dbCorruptRecoveredAt', detectedAt.toISOString());
  writeSessionMeta(db, 'dbCorruptQuickCheck', String(quickCheck));
  writeSessionMeta(db, 'dbCorruptQuarantineId', quarantine.id);
  writeSessionMeta(db, 'dbCorruptRecoverySource', source);
  writeSessionMeta(db, 'dbCorruptSnapshotTakenAt', snapshotTakenAt);
  if (restored) {
    writeSessionMeta(db, 'dbRestoredFromSnapshotAt', new Date().toISOString());
    writeSessionMeta(db, 'dbRestoredFromSnapshotFile', path.basename(restored.file));
  }
  finishQuarantineManifest(quarantine.id, {
    source,
    snapshotFile: restored ? path.basename(restored.file) : null,
    snapshotTakenAt,
  });
  pruneSessionsQuarantines({ acknowledgedBefore: readSessionMeta(db, 'dbCorruptAcknowledgedAt') });
  console.warn(`[sessions] ${sessionsRecoveryMessage({ source, snapshotTakenAt })} (${path.join(sessionsQuarantineDir(), quarantine.id)})`);
  return db;
}

/**
 * The last recovery, while the user has not dismissed it. Recovery and
 * acknowledgement are compared by time: a store restored from a snapshot
 * carries that snapshot's older stamps, and a new recovery is always later.
 * @param {import('better-sqlite3').Database} [db]
 */
export function readSessionsRecovery(db = getSessionsDb()) {
  const recoveredAt = readSessionMeta(db, 'dbCorruptRecoveredAt');
  if (!recoveredAt) return null;
  const acknowledgedAt = readSessionMeta(db, 'dbCorruptAcknowledgedAt');
  if (acknowledgedAt && Date.parse(acknowledgedAt) >= Date.parse(recoveredAt)) return null;
  const source = readSessionMeta(db, 'dbCorruptRecoverySource')
    ?? (readSessionMeta(db, 'dbRestoredFromSnapshotFile') ? 'snapshot' : 'empty');
  const snapshotTakenAt = readSessionMeta(db, 'dbCorruptSnapshotTakenAt');
  const quarantineId = readSessionMeta(db, 'dbCorruptQuarantineId');
  return {
    recoveredAt,
    source,
    snapshotTakenAt,
    quarantinePath: quarantineId ? path.join(sessionsQuarantineDir(), quarantineId) : null,
    message: sessionsRecoveryMessage({ source, snapshotTakenAt }),
  };
}

/** Dismiss the recovery notice; older acknowledged quarantines may now be pruned. */
export function acknowledgeSessionsRecovery(db = getSessionsDb(), at = new Date()) {
  writeSessionMeta(db, 'dbCorruptAcknowledgedAt', at.toISOString());
  acknowledgeSessionsQuarantines(at);
  pruneSessionsQuarantines({ acknowledgedBefore: at.toISOString() });
}

/**
 * @returns {import('better-sqlite3').Database}
 */
export function getSessionsDb() {
  const cacheKey = sessionsDbCacheKey();
  const existing = dbByCacheKey.get(cacheKey);
  if (existing) {
    return existing;
  }
  if (initializationByCacheKey.has(cacheKey)) {
    throw new Error('The sessions database is still being initialized');
  }

  let db;
  let quickCheck;
  try {
    db = openSessionsDatabase();
    quickCheck = db.pragma('quick_check', { simple: true });
  } catch (error) {
    db?.close();
    db = null;
    if (!isSessionsCorruption(error)) throw error;
    quickCheck = error.code;
  }
  if (quickCheck !== 'ok') {
    db?.close();
    db = recoverCorruptSessionsDb(String(quickCheck));
  } else {
    importJsonSessionsIfNeeded(db);
    verifiedConnections.set(db, Date.now());
  }

  dbByCacheKey.set(cacheKey, db);
  return db;
}

export function closeSessionsDb({ cleanShutdown = false } = {}) {
  const cacheKey = sessionsDbCacheKey();
  const db = dbByCacheKey.get(cacheKey);
  if (!db) return false;
  db.close();
  dbByCacheKey.delete(cacheKey);
  const checkedAt = verifiedConnections.get(db);
  if (cleanShutdown && checkedAt && Date.now() - checkedAt < FULL_CHECK_INTERVAL_MS) {
    try {
      const file = sessionsDbPath();
      const signature = closedStoreSignature(file);
      if (signature) writeFileAtomicSync(file + '.clean',
        JSON.stringify({ signature, checkedAt, stamp: schemaStamp() }), { mode: 0o600 });
    } catch { /* An optional optimization must never block shutdown. */ }
  }
  return true;
}

export function deleteSessionsDb() {
  if (initializationByCacheKey.has(sessionsDbCacheKey())) {
    throw new Error('Cannot delete the sessions database during initialization');
  }
  closeSessionsDb();
  const base = sessionsDbPath();
  let removed = false;
  for (const suffix of ['', '-wal', '-shm', '.clean']) {
    const filePath = `${base}${suffix}`;
    if (fs.existsSync(filePath)) {
      fs.rmSync(filePath, { force: true });
      if (!suffix) removed = true;
    }
  }
  return removed;
}

export function openSessionsDbCountForTests() {
  return dbByCacheKey.size;
}
