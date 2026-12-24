/**
 * Carry one checkout to another clone of the same repository: its commits, what
 * is staged, and what is not, in a Git bundle that goes straight between the
 * computers. The source checkout, its index and its branches are never touched.
 *
 * The bundle holds one ref whose history is
 *   … ─ HEAD ─ (staged) ─ (working tree)
 * so the other side can rebuild all three exactly.
 *
 * Files arrive with the bytes and modes they had, whatever line endings either
 * computer's Git prefers. The one exception is a tracked file whose Windows line
 * endings are only how Git checked it out there: that arrives as committed.
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { slugifyGitRefName } from '../../src/lib/git-branch-slug.mjs';
import { runProcess } from '../process-runner.js';
import { runWithToolContext } from '../runtime/path-access.js';
import { prepareWorktreeDependencies, queueChatInstall } from '../worktree/prepare-dependencies.js';
import { createChatWorktree } from '../worktree/worktree-ops.js';
import { ComputerError } from './client.js';

const TIMEOUT_MS = 10 * 60_000;
const MAX_HAVES = 200;
const MAX_LEFT_BEHIND = 20;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** Fixed, so a machine without a Git name can still pack its work. */
const IDENTITY = {
  GIT_AUTHOR_NAME: 'Minnow', GIT_AUTHOR_EMAIL: 'minnow@localhost',
  GIT_COMMITTER_NAME: 'Minnow', GIT_COMMITTER_EMAIL: 'minnow@localhost',
};

const refuse = message => new ComputerError(message, 'refused', 409);

async function run(cwd, args, options = {}) {
  const prefix = process.platform === 'win32' ? ['-c', 'core.longpaths=true'] : [];
  // Not tied to the request: a dropped connection must not stop a clean-up halfway.
  return runProcess('git', [...prefix, ...args], { cwd, timeout: TIMEOUT_MS, signal: null, ...options,
    env: { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', ...options.env } });
}

async function git(cwd, args, options) {
  const result = await run(cwd, args, options);
  if (result.code !== 0) throw new Error((result.stderr || result.stdout || `git ${args[0]} failed`).trim().slice(0, 600));
  return result.stdout;
}

/** Output as bytes and without a size limit, for lists of paths and file contents. */
async function gitBytes(cwd, args, { input, ...options } = {}) {
  const chunks = [];
  await git(cwd, args, { ...options, onSpawn: child => {
    child.stdout.on('data', chunk => chunks.push(chunk));
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  } });
  return Buffer.concat(chunks);
}

const line = async (cwd, args, options) => (await git(cwd, args, options)).trim();
const list = output => output.split('\0').filter(Boolean);
const exists = file => fs.access(file).then(() => true, () => false);
const refFor = moveId => `refs/minnow/move/${moveId}`;

const paths = async (cwd, args, options) => list((await gitBytes(cwd, args, options)).toString('utf8'));
/** Written without any conversion, for as long as one Git command. */
const AS_COMMITTED = ['-c', 'core.autocrlf=false', '-c', 'core.eol=lf'];
/** Names Git's line-based lists cannot hold, or that are not text. */
const listable = name => !/[\n\r"\ufffd]/.test(name);
/** Executable files that this computer's Git cannot mark, kept beside the worktree's own Git state. */
const modesFile = async cwd => path.resolve(cwd, await line(cwd, ['rev-parse', '--git-path', 'minnow-executables.json']));

async function config(cwd, key, type) {
  return (await run(cwd, ['config', ...(type ? [`--type=${type}`] : []), '--get', key])).stdout.trim().toLowerCase();
}

/** @returns {Promise<Map<string, { mode: string, sha: string }>>} the regular files of an index */
async function readFiles(cwd, options) {
  const files = new Map();
  for (const row of await paths(cwd, ['ls-files', '--stage', '-z'], options)) {
    const [, mode, sha, name] = /^(\d+) ([0-9a-f]+) \d\t([\s\S]+)$/.exec(row) ?? [];
    if (mode?.startsWith('100')) files.set(name, { mode, sha });
  }
  return files;
}

async function hashDisk(cwd, names, write = false) {
  if (!names.length) return [];
  return (await gitBytes(cwd, ['hash-object', ...(write ? ['-w'] : []), '--no-filters', '--stdin-paths'], { input: `${names.join('\n')}\n` })).toString('utf8').trim().split('\n');
}

/** Tracked files whose line endings on disk are the person's, not how Git checked them out. */
async function ownLineEndings(cwd, options) {
  const converts = process.platform === 'win32' || await config(cwd, 'core.autocrlf') === 'true' || await config(cwd, 'core.eol') === 'crlf';
  return (await paths(cwd, ['ls-files', '--eol', '-z'], options)).flatMap(row => {
    const tab = row.indexOf('\t'), info = row.slice(0, tab);
    const crlfWanted = /eol=crlf/.test(info);
    const own = /w\/mixed/.test(info) || /i\/lf\s+w\/crlf/.test(info) && !converts && !crlfWanted || /w\/lf/.test(info) && crlfWanted;
    return own ? [row.slice(tab + 1)] : [];
  });
}

/** Trees of what is staged and of everything on disk, read through a copy of the index. */
async function readTrees(cwd) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-move-'));
  try {
    const index = path.join(dir, 'index');
    const env = { GIT_INDEX_FILE: index };
    const real = path.resolve(cwd, await line(cwd, ['rev-parse', '--git-path', 'index']));
    if (await exists(real)) await fs.copyFile(real, index);
    else await git(cwd, ['read-tree', 'HEAD'], { env });
    const staged = await line(cwd, ['write-tree'], { env });
    const untracked = await paths(cwd, ['ls-files', '--others', '--exclude-standard', '-z'], { env });
    const own = [...untracked, ...await ownLineEndings(cwd, { env })].filter(listable);
    await git(cwd, ['add', '-A', '--', '.'], { env });
    const files = await readFiles(cwd, { env });
    const exact = own.filter(name => files.has(name));
    const changed = new Map();
    (await hashDisk(cwd, exact, true)).forEach((sha, index) => {
      const file = files.get(exact[index]);
      if (sha !== file.sha) changed.set(exact[index], { ...file, sha });
    });
    for (const name of await readExecutables(cwd)) {
      const file = changed.get(name) ?? files.get(name);
      if (file) changed.set(name, { ...file, mode: '100755' });
    }
    if (changed.size) await gitBytes(cwd, ['update-index', '-z', '--index-info'], { env,
      input: [...changed].map(([name, { mode, sha }]) => `${mode} ${sha}\t${name}\0`).join('') });
    return { staged, working: await line(cwd, ['write-tree'], { env }), exact };
  } finally { await fs.rm(dir, { recursive: true, force: true }).catch(() => {}); }
}

async function readExecutables(cwd) {
  if (await config(cwd, 'core.fileMode', 'bool') !== 'false') return [];
  try { return JSON.parse(await fs.readFile(await modesFile(cwd), 'utf8')).filter(name => typeof name === 'string'); } catch { return []; }
}

/** Where Git ignores the executable bit, remember it for the files whose staged copy does not say so. */
async function keepExecutables(cwd, working, staged) {
  if (await config(cwd, 'core.fileMode', 'bool') !== 'false') return;
  const names = [...working].filter(([name, { mode }]) => mode === '100755' && staged.get(name)?.mode !== mode).map(([name]) => name);
  if (names.length) await fs.writeFile(await modesFile(cwd), JSON.stringify(names));
}

/** Put the exact bytes on disk where an attribute of the project made Git write something else. */
async function writeExactly(cwd, names, files) {
  const wrong = async list => (await hashDisk(cwd, list)).flatMap((sha, index) => sha === files.get(list[index]).sha ? [] : [list[index]]);
  const converted = await wrong(names);
  for (const name of converted) await fs.writeFile(path.join(cwd, name), await gitBytes(cwd, ['cat-file', 'blob', files.get(name).sha]));
  return !(await wrong(converted)).length;
}

/** Read as it streams: a large repository lists more than a captured output holds. */
async function hasNestedRepository(cwd, args) {
  let found = false, tail = '';
  await git(cwd, args, { onStdout: text => {
    tail += text;
    found ||= /(?:^|\0)160000 /.test(tail);
    tail = tail.slice(-16);
  } });
  return found;
}

/** Refuse what a bundle would carry only in part. */
async function assertMovable(cwd) {
  const top = await run(cwd, ['rev-parse', '--show-toplevel']);
  if (top.code !== 0) throw refuse('This project is not a Git repository, so its files cannot be moved.');
  if (await fs.realpath(top.stdout.trim()) !== await fs.realpath(cwd)) throw refuse('This project is a folder inside a larger repository. Moving works for chats opened at the top of a repository.');
  if ((await run(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD'])).code !== 0) throw refuse('Make a first commit before moving this chat.');
  if (await line(cwd, ['rev-parse', '--is-shallow-repository']) === 'true') throw refuse('This is a shallow clone. Run “git fetch --unshallow”, then try again.');
  for (const [name, label] of [['MERGE_HEAD', 'merge'], ['CHERRY_PICK_HEAD', 'cherry-pick'], ['REVERT_HEAD', 'revert'], ['rebase-merge', 'rebase'], ['rebase-apply', 'rebase'], ['BISECT_LOG', 'bisect']]) {
    if (await exists(path.resolve(cwd, await line(cwd, ['rev-parse', '--git-path', name])))) throw refuse(`Finish or cancel the ${label} in this project first.`);
  }
  if (await line(cwd, ['ls-files', '--unmerged'])) throw refuse('Resolve the conflicted files in this project first.');
  if (await hasNestedRepository(cwd, ['ls-files', '--stage', '-z'])) throw refuse('This project has Git submodules, which cannot be moved yet.');
  if ((await run(cwd, ['grep', '--untracked', '-q', '-E', 'filter=lfs', '--', '*.gitattributes'])).code === 0) throw refuse('This project uses Git LFS, which cannot be moved yet.');
}

/** What a move would carry, and what stays, without writing anything but loose objects. */
export async function describeCheckout(cwd) {
  await assertMovable(cwd);
  const head = await line(cwd, ['rev-parse', 'HEAD']);
  const branch = (await run(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout.trim();
  const changed = list(await git(cwd, ['diff', '--name-only', '-z', '--no-ext-diff', 'HEAD'])).length
    + list(await git(cwd, ['ls-files', '--others', '--exclude-standard', '-z'])).length;
  const ignored = list(await git(cwd, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '--no-empty-directory', '-z']));
  // Names a person recognises: files at the top first, then the folders.
  ignored.sort((a, b) => Number(a.includes('/')) - Number(b.includes('/')) || a.localeCompare(b));
  return { head, branch, changedFiles: changed, leftBehind: ignored.slice(0, MAX_LEFT_BEHIND), leftBehindCount: ignored.length };
}

/** Commits this clone already has, so the bundle carries only what is missing. */
export async function readHaves(cwd) {
  const output = await git(cwd, ['for-each-ref', `--count=${MAX_HAVES}`, '--sort=-committerdate', '--format=%(objectname)', 'refs/heads', 'refs/remotes']);
  return [...new Set(output.split('\n').filter(sha => SHA.test(sha)))];
}

/** Write the bundle. @returns {Promise<{ commit: string, head: string, branch: string, tree: string, exact: string[] }>} */
export async function packCheckout(cwd, { moveId, haves, file }) {
  await assertMovable(cwd);
  const head = await line(cwd, ['rev-parse', 'HEAD']);
  const branch = (await run(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout.trim();
  const { staged, working, exact } = await readTrees(cwd);
  if (await hasNestedRepository(cwd, ['ls-tree', '-r', '-z', working])) throw refuse('This project contains another Git repository that is not committed. Move or ignore that folder first.');
  const commit = async (tree, parent, message) => line(cwd, ['commit-tree', tree, '-p', parent, '-m', message], { env: IDENTITY });
  const stagedCommit = await commit(staged, head, 'Staged changes');
  const workingCommit = await commit(working, stagedCommit, `Unfinished changes ${moveId}`);
  const known = haves.filter(sha => SHA.test(sha)).slice(0, MAX_HAVES);
  const shared = known.length ? (await git(cwd, ['rev-list', '--no-walk', '--ignore-missing', ...known])).split('\n').filter(Boolean) : [];
  const ref = refFor(moveId);
  await git(cwd, ['update-ref', ref, workingCommit]);
  try {
    await git(cwd, ['bundle', 'create', file, ref, ...(shared.length ? ['--not', ...shared] : [])]);
  } finally { await run(cwd, ['update-ref', '-d', ref]); }
  return { commit: workingCommit, head, branch, tree: working, exact };
}

/** Free bytes where new checkouts go, or null when the system does not say. */
export async function freeBytes(dir) {
  try { const stats = await fs.statfs(dir); return stats.bavail * stats.bsize; } catch { return null; }
}

async function freeBranchName(cwd, branch, title, chatId) {
  const main = !branch || ['main', 'master', 'develop', 'trunk'].includes(branch);
  const suffix = String(Number.parseInt(crypto.createHash('sha256').update(chatId).digest('hex').slice(0, 8), 16) % 1_000_000).padStart(6, '0');
  const stem = main ? `minnow/${slugifyGitRefName(title, 'chat').slice(0, 48).replace(/[./-]+$/, '') || 'chat'}-${suffix}` : branch;
  for (let attempt = 1; attempt < 100; attempt += 1) {
    const name = attempt === 1 ? stem : `${stem}-${attempt}`;
    if ((await run(cwd, ['show-ref', '--verify', '--quiet', `refs/heads/${name}`])).code !== 0) return name;
  }
  throw refuse('Too many branches with this name exist there.');
}

/**
 * Rebuild the checkout in its own worktree and prove it is the same.
 * @returns {Promise<{ path: string, branch: string, undo: () => Promise<void> }>}
 */
export async function unpackCheckout(project, { moveId, chatId, title, file, packed }) {
  for (const sha of [packed.commit, packed.head, packed.tree]) if (!SHA.test(sha ?? '')) throw refuse('The other computer sent an unreadable copy.');
  const ref = refFor(moveId);
  const undo = [];
  const undoAll = async () => { for (const step of undo.reverse()) await step().catch(() => {}); };
  try {
    await git(project, ['bundle', 'verify', '--quiet', file]).catch(() => { throw refuse('The project on the receiving computer is missing commits this chat builds on. Fetch there, then try again.'); });
    undo.push(() => run(project, ['update-ref', '-d', ref]));
    await git(project, ['-c', 'transfer.fsckObjects=true', 'fetch', '--quiet', '--no-tags', '--no-write-fetch-head', file, `+${ref}:${ref}`]);
    const history = (await line(project, ['rev-list', '--first-parent', '--max-count=3', ref])).split('\n');
    if (history[0] !== packed.commit || history[2] !== packed.head) throw refuse('The copy that arrived does not match what was sent.');
    const branch = await freeBranchName(project, packed.branch, title, chatId);
    const created = await runWithToolContext(() => createChatWorktree({ chatId, branch, baseRef: packed.head,
      folderSet: null, requireNewBranch: true, prepareDependencies: false }), { workspaceRoot: project });
    if (!created.ok) throw new Error(created.error || created.output || 'Could not create the worktree.');
    undo.push(() => run(project, ['branch', '-D', created.branch]), () => run(project, ['worktree', 'remove', '--force', created.path]));
    const mismatch = () => refuse('The files that arrived do not match the ones that were sent. Nothing was changed.');
    // Compared while the index still holds these files: adding them afresh would apply this
    // computer's line endings and file modes, and call a faithful copy different.
    await git(created.path, [...AS_COMMITTED, 'read-tree', '--reset', '-u', history[0]]);
    if (process.platform === 'win32' || await config(project, 'core.autocrlf') === 'true' || await config(project, 'core.eol') === 'crlf') {
      // The new worktree already converted the files this chat did not change.
      await git(created.path, ['read-tree', history[0]]);
      await git(created.path, [...AS_COMMITTED, 'checkout-index', '--all', '--force', '--index']);
    }
    if (await line(created.path, ['write-tree']) !== packed.tree) throw mismatch();
    const files = await readFiles(created.path);
    const exact = (Array.isArray(packed.exact) ? packed.exact : []).filter(name => typeof name === 'string' && listable(name) && files.has(name));
    const known = new Set(exact);
    if ((await paths(created.path, [...AS_COMMITTED, 'diff-files', '--name-only', '-z'])).some(name => !known.has(name))
      || !await writeExactly(created.path, exact, files)) throw mismatch();
    await git(created.path, ['read-tree', history[1]]);
    await keepExecutables(created.path, files, await readFiles(created.path));
    await run(created.path, ['update-index', '-q', '--refresh']);
    await run(project, ['update-ref', '-d', ref]);
    return { path: created.path, branch: created.branch, undo: undoAll };
  } catch (error) {
    await undoAll();
    throw error;
  }
}

/** Packages and local settings from the project there. The chat is usable meanwhile. */
export function prepareMovedCheckout(project, checkout) {
  void queueChatInstall(() => prepareWorktreeDependencies(project, checkout))
    .catch(error => console.warn('[computers] could not prepare the moved chat’s packages:', error?.message ?? error));
}
