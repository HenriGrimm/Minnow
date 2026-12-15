import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { getMinnowHome, onMinnowHomeReset } from '../config/home.js';
import { normalizeWorkspacePathKey } from '../workspace/root.js';

// Linked worktrees share a project ledger without recording their merge twice.
export function activityWorkspaceKey(root) {
  let project = root;
  try {
    const marker = fs.readFileSync(path.join(root, '.git'), 'utf8').trim();
    if (marker.startsWith('gitdir:')) {
      const gitDir = path.resolve(root, marker.slice(7).trim());
      const common = path.resolve(gitDir, fs.readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim());
      if (path.basename(common) === '.git') project = path.dirname(common);
    }
  } catch { /* A normal repository or a folder without Git. */ }
  return normalizeWorkspacePathKey(project);
}

// One open connection per ledger, closed after a quiet spell. Opening and
// migrating the database cost ~9 ms of synchronous work on every agent edit.
const IDLE_CLOSE_MS = 30_000;
const connections = new Map();

/** Close every cached ledger connection (tests, home switches, shutdown). */
export function closeActivityDatabases() {
  for (const entry of connections.values()) { clearTimeout(entry.timer); try { entry.db.close(); } catch { /* already closed */ } }
  connections.clear();
}
onMinnowHomeReset(closeActivityDatabases);

function database(root) {
  const dir = path.join(getMinnowHome(), 'activity');
  const key = createHash('sha256').update(activityWorkspaceKey(root)).digest('hex');
  const file = path.join(dir, `${key}.sqlite`);
  let entry = connections.get(file);
  if (entry?.db.open && fs.existsSync(file)) {
    clearTimeout(entry.timer);
  } else {
    if (entry) { clearTimeout(entry.timer); try { entry.db.close(); } catch { /* replaced */ } }
    entry = { db: openDatabase(dir, file), timer: null };
    connections.set(file, entry);
  }
  entry.timer = setTimeout(() => {
    if (connections.get(file) === entry) connections.delete(file);
    try { entry.db.close(); } catch { /* already closed */ }
  }, IDLE_CLOSE_MS);
  entry.timer.unref?.();
  return entry.db;
}

const ledgerFile = key => path.join(getMinnowHome(), 'activity', `${createHash('sha256').update(key).digest('hex')}.sqlite`);

/**
 * A project moved: carry its ledger to the new path. Both arguments are
 * `activityWorkspaceKey` values; `rebase` renames the checkout each edit was made in.
 * Safe to repeat.
 */
export function moveActivityLedger(fromKey, toKey, rebase = root => root) {
  const from = ledgerFile(fromKey), to = ledgerFile(toKey);
  if (from === to || !fs.existsSync(from)) return;
  closeActivityDatabases();
  const db = openDatabase(path.dirname(to), to);
  try {
    db.prepare('ATTACH ? AS old').run(from);
    db.transaction(() => {
      db.prepare('INSERT OR IGNORE INTO edits SELECT * FROM old.edits').run();
      db.exec(`UPDATE metadata SET value = min(value, coalesce((SELECT value FROM old.metadata WHERE key = 'trackingSince'), value))
        WHERE key = 'trackingSince'`);
      for (const { workspace } of db.prepare('SELECT DISTINCT workspace FROM edits').all()) {
        db.prepare('UPDATE edits SET workspace = ? WHERE workspace = ?').run(rebase(workspace), workspace);
      }
    })();
    db.exec('DETACH old');
  } finally { db.close(); }
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${from}${suffix}`, { force: true });
}

function openDatabase(dir, file) {
  fs.mkdirSync(dir, { recursive: true });
  const db = new Database(file);
  db.pragma('journal_mode = WAL');
  // A ledger of edit counts: WAL with NORMAL sync is crash-safe and skips an
  // fsync per insert (~4 ms each on Windows).
  db.pragma('synchronous = NORMAL');
  db.pragma('busy_timeout = 5000');
  db.exec(`CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS edits (
      id TEXT PRIMARY KEY, at TEXT NOT NULL, source TEXT NOT NULL,
      additions INTEGER NOT NULL, deletions INTEGER NOT NULL,
      paths TEXT NOT NULL, chatId TEXT, workspace TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS edits_at ON edits(at);`);
  db.prepare('INSERT OR IGNORE INTO metadata VALUES (?, ?)').run('trackingSince', new Date().toISOString());
  return db;
}

export function recordCodeActivity(root, event) {
  const { additions, deletions, source } = event;
  if (!['agent', 'completions'].includes(source) ||
      !Number.isSafeInteger(additions) || additions < 0 ||
      !Number.isSafeInteger(deletions) || deletions < 0 ||
      additions + deletions > 10_000_000) throw new Error('Invalid edit counts or source');
  if (additions + deletions === 0) return false;
  const db = database(root);
  {
    return db.prepare('INSERT OR IGNORE INTO edits VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      String(event.id || randomUUID()).slice(0, 160), new Date().toISOString(), source,
      additions, deletions, JSON.stringify((event.paths ?? []).filter(p => typeof p === 'string').slice(0, 100)),
      typeof event.chatId === 'string' ? event.chatId.slice(0, 160) : null, root,
    ).changes > 0;
  }
}

/** Calendar day (YYYY-MM-DD) of an ISO timestamp in `timeZone`; en-CA formats dates as ISO. */
function dayFormatter(timeZone) {
  const format = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  return (at) => format.format(new Date(at));
}

export function readCodeActivity(root, { source = 'all', day, timeZone = 'UTC' } = {}) {
  if (!['all', 'agent', 'completions'].includes(source)) throw new Error('Invalid source');
  if (day && !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error('Invalid day');
  let localDay;
  try { localDay = dayFormatter(timeZone); } catch { throw new Error('Invalid timeZone'); }
  const db = database(root);
  {
    const trackingSince = localDay(db.prepare('SELECT value FROM metadata WHERE key = ?').get('trackingSince').value);
    // Timestamps are stored in UTC; widen the window by a day so edge days survive the zone shift.
    const since = new Date(Date.now() - 367 * 86400000).toISOString();
    const totals = new Map();
    for (const row of db.prepare(`SELECT at, source, additions, deletions FROM edits
      WHERE at >= ? AND (? = 'all' OR source = ?)`).iterate(since, source, source)) {
      const key = `${localDay(row.at)}
${row.source}`;
      const value = totals.get(key) ?? { day: localDay(row.at), source: row.source, additions: 0, deletions: 0 };
      value.additions += row.additions; value.deletions += row.deletions;
      totals.set(key, value);
    }
    const days = [...totals.values()].sort((a, b) => a.day.localeCompare(b.day));
    let events = [];
    if (day) {
      const lo = new Date(Date.parse(`${day}T00:00:00Z`) - 86400000).toISOString();
      const hi = new Date(Date.parse(`${day}T00:00:00Z`) + 2 * 86400000).toISOString();
      events = db.prepare(`SELECT * FROM edits WHERE at >= ? AND at < ? AND (? = 'all' OR source = ?)
        ORDER BY at DESC`).all(lo, hi, source, source)
        .filter(r => localDay(r.at) === day).slice(0, 100)
        .map(r => ({ ...r, paths: JSON.parse(r.paths) }));
    }
    return { trackingSince, days, events };
  }
}

/**
 * One workspace's activity: its main folder's and its added folders' together.
 * Folders that are checkouts of one repository share a ledger and count once.
 * @param {string} root
 * @param {Array<{ path: string, name?: string }>} folders
 */
export function readWorkspaceActivity(root, folders, options = {}) {
  const main = readCodeActivity(root, options);
  const seen = new Set([activityWorkspaceKey(root)]);
  const totals = new Map(main.days.map(row => [`${row.day}\n${row.source}`, row]));
  for (const folder of folders) {
    const key = activityWorkspaceKey(folder.path);
    // A folder with no ledger has nothing to add; reading it would create one.
    if (seen.has(key) || !fs.existsSync(ledgerFile(key))) continue;
    seen.add(key);
    const own = readCodeActivity(folder.path, options);
    if (own.trackingSince < main.trackingSince) main.trackingSince = own.trackingSince;
    for (const row of own.days) {
      const total = totals.get(`${row.day}\n${row.source}`);
      if (total) { total.additions += row.additions; total.deletions += row.deletions; }
      else totals.set(`${row.day}\n${row.source}`, row);
    }
    const base = folder.path.replace(/\\/g, '/').replace(/\/+$/, '');
    main.events.push(...own.events.map(event => ({ ...event,
      paths: event.paths.map(file => path.isAbsolute(file) ? file : `${base}/${file}`) })));
  }
  if (seen.size > 1) {
    main.days = [...totals.values()].sort((a, b) => a.day.localeCompare(b.day));
    main.events = main.events.sort((a, b) => b.at.localeCompare(a.at)).slice(0, 100);
  }
  return main;
}
