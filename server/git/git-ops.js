import {
  assertActionWorktreeIdle,
  withWorktreeMutation,
  withCoordinatedWorktreeMutation,
} from './action-run-lock.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';

import { runProcess } from '../process-runner.js';
import { waitForGitIndex } from './index-lock.js';
import { moveToTrash } from '../lib/os-trash.js';
import { mayHaveGitRepository } from './repository-probe.js';
import { probeGitRepository } from '../tools/git-change-stats.js';
import { invalidateRegisteredWorktreeCache } from '../worktree/allowlist.js';
import { prepareWorktreeEnvironment } from '../worktree/local-environment.js';
import { mirrorBranchForCheckout } from '../worktree/multi-repo.js';
import { normalizeWorkspacePathKey } from '../workspace/root.js';
import {
  gitRefFolderName,
  slugifyGitRefName,
} from '../../src/lib/git-branch-slug.mjs';
import { expandGitmojiShortcodes } from '../../src/lib/gitmoji-shortcodes.mjs';
import { getEffectiveWorkspaceRoot } from '../runtime/path-access.js';
import {
  BRANCH_TREE_COMMIT_CAP,
  inferBranchParents,
  parseBranchReflogHead,
  parseUpstreamTrack,
} from './branch-tree.js';

const GIT_TIMEOUT_MS = 120_000;

function resolveCwd(cwd) {
  return cwd && String(cwd).trim() ? String(cwd).trim() : getEffectiveWorkspaceRoot();
}

async function git(args, cwd, env, signal) {
  // Background refreshes must not compete with staging or committing.
  if (args[0] === 'status' || args[0] === 'diff') args = ['--no-optional-locks', ...args];
  return runProcess('git', args, {
    cwd,
    timeout: GIT_TIMEOUT_MS,
    signal,
    ...(env && typeof env === 'object' ? { env } : {}),
  });
}

function processError(result) {
  const text = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim();
  return text || `git exited with code ${result.code}`;
}

async function requireGitRepo(cwd) {
  const root = resolveCwd(cwd);
  const probe = await probeGitRepository(root);
  if (probe.state === 'repo') return { ok: true, cwd: root };
  // Git missing or refusing the folder is not "no repository": Set up git
  // would write into an existing repo and then fail on Git's own error.
  if (probe.state === 'git-missing' || probe.state === 'dubious-ownership' || probe.state === 'error') {
    return { ok: false, error: probe.error, reason: probe.state,
      ...(probe.safeDirectoryCommand ? { safeDirectoryCommand: probe.safeDirectoryCommand } : {}) };
  }
  return { ok: false, error: 'Not a git repository' };
}

async function withIndexMutation(cwd, operation) {
  try { return await withCoordinatedWorktreeMutation(resolveCwd(cwd), operation); }
  catch (error) { return { ok: false, error: error.message }; }
}

/**
 * @param {string} text
 */
export function parsePorcelainStatus(text, nulDelimited = false) {
  const staged = [];
  const unstaged = [];
  const untracked = [];
  const conflicted = [];
  let branch = '';
  let ahead = 0;
  let behind = 0;
  let unborn = false;

  const lines = String(text ?? '').split(nulDelimited ? '\0' : '\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = nulDelimited ? lines[index] : lines[index].trimEnd();
    if (!line) continue;

    if (line.startsWith('##')) {
      // An unborn branch reads `## No commits yet on main[...origin/main [gone]]`
      // (`Initial commit on` before Git 2.15); a detached HEAD `## HEAD (no branch)`.
      const raw = line.slice(3).trim();
      const header = raw.replace(/^(?:No commits yet|Initial commit) on /, '');
      unborn = header !== raw;
      const branchPart = header.split('...')[0]?.trim() ?? '';
      branch = branchPart.startsWith('HEAD (') ? 'HEAD' : branchPart;

      const bracket = header.match(/\[(.+)\]/);
      if (bracket) {
        const aheadMatch = bracket[1].match(/ahead\s+(\d+)/);
        const behindMatch = bracket[1].match(/behind\s+(\d+)/);
        ahead = aheadMatch ? Number(aheadMatch[1]) : 0;
        behind = behindMatch ? Number(behindMatch[1]) : 0;
      }
      continue;
    }

    const x = line[0] ?? ' ';
    const y = line[1] ?? ' ';
    let path = line.slice(3);
    let status = y !== ' ' ? y : x;

    if (x === '?' && y === '?') {
      untracked.push({ path, status: '?' });
      continue;
    }

    if (x === 'R' || y === 'R' || x === 'C' || y === 'C') {
      status = 'R';
      if (nulDelimited) index += 1;
      const arrow = nulDelimited ? -1 : path.indexOf(' -> ');
      if (arrow !== -1) {
        path = path.slice(arrow + 4);
      }
    }

    const entry = { path, status };

    if (['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU'].includes(`${x}${y}`)) {
      conflicted.push({ path, status: 'U' });
    }

    if (x !== ' ' && x !== '?') {
      staged.push(entry);
    }
    if (y !== ' ' && y !== '?') {
      unstaged.push(entry);
    }
  }

  // `unborn`: the branch has no commits yet, so it is not a ref Git can resolve.
  return { branch, ahead, behind, staged, unstaged, untracked, conflicted, ...(unborn ? { unborn: true } : {}) };
}

/**
 * @param {string} text
 */
export function parseBranchList(text) {
  let current = '';
  const local = [];
  const lockedLocal = [];
  const remote = [];

  for (const rawLine of String(text ?? '').split('\n')) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    const isCurrent = line.startsWith('* ');
    const checkedOutElsewhere = line.startsWith('+ ');
    const name = line.slice(2).trim();
    if (!name) continue;
    if (isCurrent) {
      current = name;
    }
    if (name.startsWith('remotes/')) {
      remote.push(name);
    } else if (checkedOutElsewhere) {
      lockedLocal.push(name);
    } else {
      local.push(name);
    }
  }

  return { current, local, lockedLocal, remote };
}

export function isMinnowBoardBranch(name) {
  return typeof name === 'string' && name.startsWith('minnow/board/');
}

/**
 * @param {string} porcelain
 * @param {string} mainRepoRoot
 */
export function parseWorktreeLockedBranches(porcelain, mainRepoRoot) {
  const locked = new Set();
  const norm = (p) =>
    String(p ?? '')
      .replace(/\\/g, '/')
      .replace(/\/+$/, '')
      .toLowerCase();
  const main = norm(mainRepoRoot);
  let currentPath = '';

  for (const rawLine of String(porcelain ?? '').split('\n')) {
    const line = rawLine.trimEnd();
    if (line.startsWith('worktree ')) {
      currentPath = line.slice('worktree '.length);
      continue;
    }
    if (!line.startsWith('branch ') || !currentPath) continue;
    const branch = line.slice('branch '.length).replace(/^refs\/heads\//, '');
    if (norm(currentPath) !== main) {
      locked.add(branch);
    }
  }

  return locked;
}

/**
 * Checkout pickers: drop refs already used in another worktree.
 * Board branches (`minnow/board/…`) stay listed once unlocked (MIN-789).
 * @param {string[]} local
 * @param {Set<string>} [lockedElsewhere]
 */
export function filterUserFacingBranches(local, lockedElsewhere = new Set()) {
  return local.filter((b) => !lockedElsewhere.has(b));
}

/**
 * @param {string} line
 */
const LOG_RELATIVE_TIME =
  /^(.*) (\d+ seconds? ago|\d+ minutes? ago|\d+ hours? ago|\d+ days? ago|\d+ weeks? ago|\d+ months? ago|\d+ years? ago|just now)(?:\s+(.+))?\s*$/i;

function splitLogRefList(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) return [];
  const inner =
    trimmed.startsWith('(') && trimmed.endsWith(')') ? trimmed.slice(1, -1) : trimmed;
  return inner
    .split(',')
    .map((r) => r.trim())
    .filter(Boolean);
}

const LOG_FIELD_SEP = '\u001f';

export function parseLogLine(line) {
  const trimmed = String(line ?? '').trimEnd();
  if (!trimmed || trimmed.length < 42) return null;

  if (trimmed.includes(LOG_FIELD_SEP)) {
    const [hash, parentsField, subject, author, relativeTime, refsField] =
      trimmed.split(LOG_FIELD_SEP);
    if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(hash ?? '')) return null;
    return {
      hash,
      parents: (parentsField ?? '').split(' ').filter(Boolean),
      subject: (subject ?? '').trim(),
      author: (author ?? '').trim(),
      relativeTime: (relativeTime ?? '').trim(),
      refs: splitLogRefList(refsField ?? ''),
    };
  }

  const hash = trimmed.slice(0, 40);
  if (!/^[0-9a-f]{40}$/.test(hash)) return null;

  let pos = 41;
  const parents = [];
  while (pos < trimmed.length) {
    const slice = trimmed.slice(pos);
    const match = slice.match(/^([0-9a-f]{40})( |$)/);
    if (!match) break;
    parents.push(match[1]);
    pos += 40;
    if (match[2] === ' ') pos += 1;
  }

  let remainder = trimmed.slice(pos).trimStart();
  let refs = [];
  let relativeTime = '';

  const timeDecorMatch = remainder.match(LOG_RELATIVE_TIME);
  if (timeDecorMatch) {
    relativeTime = timeDecorMatch[2];
    remainder = timeDecorMatch[1];
    if (timeDecorMatch[3]) {
      refs = splitLogRefList(timeDecorMatch[3]);
    }
  } else {
    const parenRefMatch = remainder.match(/^(.*) (\([^)]+\))\s*$/);
    if (parenRefMatch) {
      refs = splitLogRefList(parenRefMatch[2]);
      remainder = parenRefMatch[1];
    } else {
      const headRefMatch = remainder.match(/^(.*) (HEAD -> .+)\s*$/);
      if (headRefMatch) {
        refs = splitLogRefList(headRefMatch[2]);
        remainder = headRefMatch[1];
      }
    }
  }

  const lastSpace = remainder.lastIndexOf(' ');
  let author = '';
  let subject = remainder;
  if (lastSpace !== -1) {
    author = remainder.slice(lastSpace + 1);
    subject = remainder.slice(0, lastSpace);
  }

  return { hash, parents, subject, author, relativeTime, refs };
}

/**
 * @param {string} text
 */
export function splitShowOutput(text) {
  const raw = String(text ?? '');
  const diffIdx = raw.search(/^diff --git /m);
  if (diffIdx === -1) {
    return { stat: raw.trimEnd(), patch: '' };
  }
  const before = raw.slice(0, diffIdx).trimEnd();
  const patch = raw.slice(diffIdx).trimEnd();
  const statLines = before.split('\n');
  const statStart = statLines.findIndex((l) => /\d+ files? changed/.test(l));
  const stat = statStart === -1 ? before : statLines.slice(statStart).join('\n');
  return { stat, patch };
}

function parseFileNumstat(result) {
  const stats = new Map();
  if (result.accumulationTruncated || (result.code !== 0 && result.code !== 1)) return stats;
  const fields = (result.stdout ?? '').split('\0');
  for (let index = 0; index < fields.length; index += 1) {
    const row = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(fields[index]);
    if (!row) continue;
    // With -z, a rename has a blank path field followed by the old and new paths.
    const file = row[3] || (index += 2, fields[index]);
    if (file && row[1] !== '-' && row[2] !== '-') {
      stats.set(file, { additions: Number(row[1]), deletions: Number(row[2]) });
    }
  }
  return stats;
}

async function withStatusLineStats(cwd, parsed) {
  const stagedArgs = ['diff', '--cached', '--numstat', '-z', '--'];
  const unstagedArgs = ['diff', '--numstat', '-z', '--'];
  const [staged, unstaged] = await Promise.all([
    parsed.staged.length ? git(stagedArgs, cwd).then(parseFileNumstat) : new Map(),
    parsed.unstaged.length ? git(unstagedArgs, cwd).then(parseFileNumstat) : new Map(),
  ]);
  const untracked = new Map();
  if (parsed.untracked.length <= 12) {
    const nullDevice = process.platform === 'win32' ? 'NUL' : '/dev/null';
    for (let index = 0; index < parsed.untracked.length; index += 4) {
      await Promise.all(parsed.untracked.slice(index, index + 4).map(async file => {
        const stat = await fs.lstat(path.join(cwd, file.path)).catch(() => null);
        if (!stat || (!stat.isFile() && !stat.isSymbolicLink()) || stat.size > 512_000) return;
        const rows = parseFileNumstat(await git(['diff', '--no-index', '--numstat', '-z', '--', nullDevice, file.path], cwd));
        const counts = rows.get(file.path) ?? (rows.size === 1 ? rows.values().next().value : undefined);
        if (counts) untracked.set(file.path, counts);
      }));
    }
  }
  return {
    ...parsed,
    staged: parsed.staged.map(file => ({ ...file, ...staged.get(file.path) })),
    unstaged: parsed.unstaged.map(file => ({ ...file, ...unstaged.get(file.path) })),
    untracked: parsed.untracked.map(file => ({ ...file, ...untracked.get(file.path) })),
  };
}

export async function status({ cwd, lineStats = false } = {}) {
  const repo = await requireGitRepo(cwd);
  if (!repo.ok) return repo;

  const result = await git(['status', '--porcelain=v1', '-z', '-b', '--untracked-files=all'], repo.cwd);
  if (result.code !== 0) {
    return { ok: false, error: processError(result) };
  }

  const status = parsePorcelainStatus(result.stdout, true);
  const parsed = lineStats === true ? await withStatusLineStats(repo.cwd, status) : status;
  // One rev-parse gives both: the root porcelain paths are relative to, and the git dir.
  const located = await git(['rev-parse', '--show-toplevel', '--absolute-git-dir'], repo.cwd);
  const [root, gitDir] = located.code === 0 ? located.stdout.trim().split(/\r?\n/) : [];
  const active = gitDir ? await gitOperationIn(gitDir) : await readGitOperation(repo.cwd);
  const operation = active === 'revert' || active === 'sequencer' ? undefined : active;
  return { ok: true, ...parsed, ...(root ? { root } : {}), ...(operation ? { operation } : {}) };
}

export async function readGitOperation(cwd) {
  const result = await git(['rev-parse', '--absolute-git-dir'], cwd);
  if (result.code !== 0) return undefined;
  return gitOperationIn(result.stdout.trim());
}

async function gitOperationIn(dir) {
  const [rebaseMerge, rebaseApply, merge, pick, revert, sequencer] = await Promise.all(
    ['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'sequencer'].map(
      (name) => fs.access(path.join(dir, name)).then(() => true, () => false),
    ),
  );
  if (rebaseMerge || rebaseApply) return 'rebase';
  if (merge) return 'merge';
  if (pick) return 'cherry-pick';
  if (revert) return 'revert';
  if (sequencer) return 'sequencer';
}

/** Untracked files a working-tree patch includes; the same caps as status line totals. */
const WORKING_TREE_UNTRACKED_FILES = 12;
const WORKING_TREE_UNTRACKED_BYTES = 512_000;

async function diffWorkingTree(repoCwd) {
  // -z keeps spaces and non-ASCII names unquoted; --untracked-files=all lists
  // each file in a new folder instead of one `newdir/` entry. The patch is
  // model input, so its headers keep non-ASCII names readable too.
  const [unstaged, statusResult, topResult] = await Promise.all([
    git(['-c', 'core.quotePath=false', 'diff'], repoCwd),
    git(['status', '--porcelain=v1', '-z', '--untracked-files=all'], repoCwd),
    git(['rev-parse', '--show-toplevel'], repoCwd),
  ]);
  if (unstaged.code !== 0) {
    return { ok: false, error: processError(unstaged) };
  }
  if (statusResult.code !== 0) {
    return { ok: false, error: processError(statusResult) };
  }

  const parts = [];
  if (unstaged.stdout?.trim()) parts.push(unstaged.stdout.trimEnd());

  // Porcelain paths are relative to the repository root, not the cwd.
  const top = topResult.code === 0 && topResult.stdout.trim() ? topResult.stdout.trim() : repoCwd;
  const included = [];
  for (const file of parsePorcelainStatus(statusResult.stdout, true).untracked) {
    if (included.length >= WORKING_TREE_UNTRACKED_FILES) break;
    const stat = await fs.lstat(path.join(top, file.path)).catch(() => null);
    if (!stat || (!stat.isFile() && !stat.isSymbolicLink()) || stat.size > WORKING_TREE_UNTRACKED_BYTES) continue;
    included.push(file.path);
  }

  const nullDev = process.platform === 'win32' ? 'NUL' : '/dev/null';
  for (let index = 0; index < included.length; index += 4) {
    const results = await Promise.all(included.slice(index, index + 4).map(
      (file) => git(['-c', 'core.quotePath=false', 'diff', '--no-index', '--', nullDev, file], top)));
    // --no-index exits 1 when the inputs differ; above 1 is an error.
    for (const untracked of results) {
      if (untracked.code <= 1 && untracked.stdout?.trim()) parts.push(untracked.stdout.trimEnd());
    }
  }

  return { ok: true, patch: parts.join('\n\n') };
}

/** Compact tracked-file totals, including staged changes, without transferring patches. */
export async function diffSummary({ cwd } = {}) {
  const repo = await requireGitRepo(cwd);
  if (!repo.ok) return repo;
  const head = await git(['rev-parse', '--verify', 'HEAD'], repo.cwd);
  const results = head.code === 0
    ? [await git(['diff', '--numstat', 'HEAD', '--'], repo.cwd)]
    : await Promise.all([git(['diff', '--numstat', '--'], repo.cwd), git(['diff', '--cached', '--numstat', '--'], repo.cwd)]);
  if (results.some(r => r.code !== 0)) return { ok: false, error: 'Could not read change totals' };
  let additions = 0, deletions = 0;
  for (const result of results) for (const line of (result.stdout ?? '').split('\n')) {
    const [added, removed] = line.split('\t');
    if (/^\d+$/.test(added) && /^\d+$/.test(removed)) { additions += Number(added); deletions += Number(removed); }
  }
  return { ok: true, additions, deletions };
}

/** Full text versions for reviewing a changed file inside the code editor. */
export async function fileDiff({ cwd, cached, path: filePath } = {}) {
  const repo = await requireGitRepo(cwd);
  if (!repo.ok) return repo;
  const relative = String(filePath ?? '').replace(/\\/g, '/');
  if (!relative || path.isAbsolute(relative) || relative.split('/').includes('..')) {
    return { ok: false, error: 'A workspace-relative file path is required' };
  }
  const root = await fs.realpath(repo.cwd);
  const diskPath = path.resolve(root, relative);
  let exists = false;
  try {
    const real = await fs.realpath(diskPath);
    const rel = path.relative(root, real);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return { ok: false, error: 'File is outside the workspace' };
    if (!cached && (await fs.stat(real)).size > 512_000) {
      return { ok: false, error: 'File is too large for inline editor review (limit 512 KB)' };
    }
    exists = true;
  } catch (error) {
    if (error.code !== 'ENOENT') return { ok: false, error: error.message };
  }
  const readBlob = async (spec) => {
    const present = await git(['cat-file', '-e', spec], repo.cwd);
    if (present.code !== 0) return '';
    const result = await git(['show', spec], repo.cwd);
    if (result.code !== 0 || result.accumulationTruncated) throw new Error('Could not read complete Git file content');
    return result.stdout ?? '';
  };
  try {
    let oldPath = relative;
    if (cached) {
      const names = await git(['diff', '--cached', '--name-status', '-z', '--find-renames'], repo.cwd);
      if (names.code !== 0) throw new Error(processError(names));
      const fields = (names.stdout ?? '').split('\0');
      for (let i = 0; i < fields.length && fields[i];) {
        const status = fields[i++];
        const source = fields[i++];
        if (/^[RC]/.test(status)) {
          const target = fields[i++];
          if (target === relative) oldPath = source;
        }
      }
    }
    const [before, after] = await Promise.all([
      readBlob(`${cached ? 'HEAD' : ''}:${cached ? oldPath : relative}`),
      cached ? readBlob(`:${relative}`) : exists ? fs.readFile(diskPath, 'utf8') : '',
    ]);
    if (before.includes('\0') || after.includes('\0')) return { ok: true, binary: true };
    if (Buffer.byteLength(before) > 512_000 || Buffer.byteLength(after) > 512_000) {
      return { ok: false, error: 'File is too large for inline editor review (limit 512 KB)' };
    }
    return { ok: true, before, after, deleted: !exists };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

async function stagedCommitSnapshot(cwd) {
  const [head, branch, tree] = await Promise.all([
    git(['rev-parse', '--verify', '--quiet', 'HEAD'], cwd),
    git(['symbolic-ref', '--quiet', 'HEAD'], cwd),
    git(['write-tree'], cwd),
  ]);
  if (head.code > 1) throw new Error(processError(head));
  if (branch.code > 1) throw new Error(processError(branch));
  if (tree.code !== 0) throw new Error(processError(tree));
  return {
    headSha: head.code === 0 ? head.stdout.trim() : null,
    branch: branch.code === 0 ? branch.stdout.trim() : null,
    treeSha: tree.stdout.trim(),
  };
}

async function stagedCommitDiff(cwd) {
  return withCoordinatedWorktreeMutation(cwd, async () => {
    await waitForGitIndex(cwd);
    const commitSnapshot = await stagedCommitSnapshot(cwd);
    let base = commitSnapshot.headSha;
    if (!base) {
      const empty = await runProcess('git', ['hash-object', '-w', '-t', 'tree', '--stdin'], {
        cwd,
        timeout: GIT_TIMEOUT_MS,
        onSpawn: (child) => child.stdin.end(),
      });
      if (empty.code !== 0) throw new Error(processError(empty));
      base = empty.stdout.trim();
    }
    const args = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames'];
    const [patch, names] = await Promise.all([
      git([...args, base, commitSnapshot.treeSha, '--'], cwd),
      git([...args, '--name-status', '-z', base, commitSnapshot.treeSha, '--'], cwd),
    ]);
    if (patch.code !== 0) throw new Error(processError(patch));
    if (names.code !== 0 || names.accumulationTruncated) throw new Error('Could not read all staged file paths');
    const fields = names.stdout.split('\0');
    const files = [];
    for (let i = 0; i + 1 < fields.length; i += 2) {
      files.push({ status: fields[i], path: fields[i + 1] });
    }
    return { ok: true, patch: patch.stdout, files, commitSnapshot };
  });
}

export async function diff({ cwd, cached, path: filePath, workingTree, forCommit } = {}) {
  const repo = await requireGitRepo(cwd);
  if (!repo.ok) return repo;

  if (forCommit) {
    if (!cached || filePath || workingTree) return { ok: false, error: 'Commit diffs require the complete staged index' };
    try { return await stagedCommitDiff(repo.cwd); }
    catch (error) { return { ok: false, error: error.message }; }
  }

  if (workingTree) {
    return diffWorkingTree(repo.cwd);
  }

  const args = ['diff'];
  if (cached) args.push('--cached');
  if (filePath) args.push('--', String(filePath));

  const result = await git(args, repo.cwd);
  if (result.code !== 0) {
    return { ok: false, error: processError(result) };
  }

  // Untracked files have no index entry, so Git's normal diff is empty.
  if (filePath && !cached && !result.stdout?.trim()) {
    const untracked = await git(['ls-files', '--others', '--exclude-standard', '-z', '--', String(filePath)], repo.cwd);
    const paths = (untracked.stdout ?? '').split('\0').filter(Boolean);
    if (untracked.code === 0 && paths.length === 1 && paths[0] === String(filePath).replace(/\\/g, '/')) {
      const nullDev = process.platform === 'win32' ? 'NUL' : '/dev/null';
      const added = await git(['diff', '--no-index', '--', nullDev, paths[0]], repo.cwd);
      // --no-index exits 1 when the two inputs differ.
      if (added.code > 1) return { ok: false, error: processError(added) };
      return { ok: true, patch: added.stdout ?? '' };
    }
  }

  return { ok: true, patch: result.stdout ?? '' };
}

async function partitionStageablePaths(paths, cwd) {
  const listed = await git(['--literal-pathspecs', 'ls-files', '-z', '--', ...paths], cwd);
  const tracked = new Set(
    listed.code === 0
      ? (listed.stdout ?? '').split('\0').filter(Boolean).map((p) => p.replace(/\\/g, '/'))
      : paths.map((p) => p.replace(/\\/g, '/')),
  );

  const stageable = [];
  const skipped = [];
  for (const rel of paths) {
    if (tracked.has(rel.replace(/\\/g, '/'))) {
      stageable.push(rel);
      continue;
    }
    try {
      await fs.access(path.resolve(cwd, rel));
      stageable.push(rel);
    } catch {
      skipped.push(rel);
    }
  }
  return { stageable, skipped };
}

export function stage(input = {}) {
  return withIndexMutation(input.cwd, () => stagePaths(input));
}

async function stagePaths({ cwd, paths } = {}) {
  const repo = await requireGitRepo(cwd);
  if (!repo.ok) return repo;

  if (!Array.isArray(paths) || paths.length === 0) {
    return { ok: false, error: 'paths array is required' };
  }

  let requested;
  try { requested = changePaths(paths); } catch (error) { return { ok: false, error: error.message }; }
  await waitForGitIndex(repo.cwd);
  const { stageable, skipped } = await partitionStageablePaths(requested, repo.cwd);

  if (stageable.length === 0) {
    return { ok: true, stagedPaths: [], skippedPaths: skipped };
  }

  const result = await git(['--literal-pathspecs', 'add', '--', ...stageable], repo.cwd);
  if (result.code !== 0) {
    return { ok: false, error: processError(result) };
  }

  return { ok: true, stagedPaths: stageable, skippedPaths: skipped };
}

export function stageAll(input = {}) {
  return withIndexMutation(input.cwd, () => stageAllPaths(input));
}

async function stageAllPaths({ cwd } = {}) {
  const repo = await requireGitRepo(cwd);
  if (!repo.ok) return repo;

  await waitForGitIndex(repo.cwd);
  const result = await git(['add', '-A'], repo.cwd);
  if (result.code !== 0) {
    return { ok: false, error: processError(result) };
  }

  return { ok: true };
}

function changePaths(paths) {
  if (!Array.isArray(paths) || paths.length === 0) throw new Error('paths array is required');
  return [...new Set(paths.map((value) => {
    if (typeof value !== 'string' || !value || value.includes('\0') || path.isAbsolute(value)
      || /^[A-Za-z]:/.test(value) || value.includes('\\')
      || value.split('/').some((part) => part === '..' || part === '.' || part.toLowerCase() === '.git')) {
      throw new Error('A workspace-relative change path is required');
    }
    const relative = value.replace(/\/+$/, '');
    if (!relative) throw new Error('A workspace-relative change path is required');
    return relative;
  }))];
}

async function expandStagedRenamePaths(paths, cwd) {
  const result = await git(['diff', '--cached', '--name-status', '-z', '--find-renames'], cwd);
  if (result.code !== 0) throw new Error(processError(result));
  const names = (result.stdout ?? '').split('\0');
  const expanded = new Set(paths);
  for (let i = 0; i < names.length && names[i];) {
    const kind = names[i++];
    const source = names[i++];
    if (/^[RC]/.test(kind)) {
      const target = names[i++];
      if (kind.startsWith('R') && paths.some((p) => target === p || target.startsWith(`${p}/`))) expanded.add(source);
    }
  }
  return [...expanded];
}

export function unstage(input = {}) {
  return withIndexMutation(input.cwd, () => unstagePaths(input));
}

async function unstagePaths({ cwd, paths } = {}) {
  const repo = await requireGitRepo(cwd);
  if (!repo.ok) return repo;
  try {
    const requested = await expandStagedRenamePaths(changePaths(paths), repo.cwd);
    const head = await git(['rev-parse', '--verify', 'HEAD'], repo.cwd);
    const args = head.code === 0
      ? ['reset', 'HEAD', '--', ...requested]
      : ['rm', '--cached', '-r', '--ignore-unmatch', '--', ...requested];
    const result = await git(['--literal-pathspecs', ...args], repo.cwd);
    return result.code === 0 ? { ok: true } : { ok: false, error: processError(result) };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

/** Restore working files from the index; explicitly selected staged changes from HEAD. */
export async function discard({ cwd, paths, stagedPaths = [] } = {}) {
  const repo = await requireGitRepo(cwd);
  if (!repo.ok) return repo;
  try {
    const requested = changePaths(paths);
    const staged = stagedPaths.length ? changePaths(stagedPaths) : [];
    if (staged.some((file) => !requested.includes(file))) throw new Error('Staged paths must be selected changes');
    return await withWorktreeMutation(repo.cwd, async () => {
      const run = async (args) => {
        const result = await git(['--literal-pathspecs', ...args], repo.cwd);
        if (result.code !== 0) throw new Error(processError(result));
        return result.stdout ?? '';
      };
      const unmerged = (await run(['diff', '--name-only', '--diff-filter=U', '-z', '--', ...requested])).split('\0').filter(Boolean);
      for (const file of unmerged) if (!staged.includes(file)) staged.push(file);
      if (staged.length) {
        const restorePaths = await expandStagedRenamePaths(staged, repo.cwd);
        const head = await git(['rev-parse', '--verify', 'HEAD'], repo.cwd);
        if (head.code === 0) {
          await run(['restore', '--source=HEAD', '--staged', '--worktree', '--', ...restorePaths]);
        } else {
          await run(['rm', '--cached', '-r', '--ignore-unmatch', '--', ...staged]);
        }
      }
      const working = requested.filter((p) => !staged.includes(p));
      if (working.length) {
        const tracked = [...new Set((await run(['ls-files', '--cached', '-z', '--', ...working])).split('\0').filter(Boolean))];
        if (tracked.length) await run(['restore', '--worktree', '--', ...tracked]);
      }
      // Untracked files go to the OS trash, so a discard can be undone from there.
      // The dry run lists exactly what `git clean -d` would remove (ignored files stay).
      const doomed = (await run(['-c', 'core.quotePath=false', 'clean', '-n', '-d', '--', ...requested]))
        .split('\n')
        .map((line) => /^Would remove (.+)$/.exec(line)?.[1])
        .filter(Boolean)
        .map((entry) => path.join(repo.cwd, unquoteGitPath(entry).replace(/\/$/, '')));
      if (doomed.length) {
        const trashed = await moveToTrash(doomed);
        if (!trashed.ok) return { ok: false, error: trashed.error, trashed: trashed.trashed };
        return { ok: true, trashed: trashed.trashed };
      }
      return { ok: true };
    });
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

/** Undo Git's C-style quoting of a path ("a\\tb" → a<TAB>b); plain paths pass through. */
export function unquoteGitPath(text) {
  if (!text.startsWith('"') || !text.endsWith('"')) return text;
  const body = text.slice(1, -1);
  const bytes = [];
  const named = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch !== '\\') { bytes.push(...Buffer.from(ch, 'utf8')); continue; }
    const next = body[i + 1];
    if (/[0-7]/.test(next ?? '') && /^[0-7]{3}$/.test(body.slice(i + 1, i + 4))) {
      bytes.push(parseInt(body.slice(i + 1, i + 4), 8));
      i += 3;
    } else if (next !== undefined && next in named) {
      bytes.push(named[next]);
      i += 1;
    } else {
      bytes.push(92);
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

/** Append literal paths or extension rules without removing files from the index. */
export async function ignore({ cwd, paths, extensions } = {}) {
  const repo = await requireGitRepo(cwd);
  if (!repo.ok) return repo;
  try {
    const requested = paths?.length ? changePaths(paths) : [];
    if (requested.some((p) => /[\r\n]/.test(p))) throw new Error('Paths containing newlines cannot be added to .gitignore');
    if (extensions !== undefined && (!Array.isArray(extensions)
      || extensions.some((ext) => typeof ext !== 'string' || !/^\.[a-zA-Z0-9_-]+$/.test(ext)))) {
      throw new Error('Valid file extensions are required');
    }
    const rules = [...requested.map((p) => '/' + p.replace(/([\\*?\[\]#! ])/g, '\\$1')), ...(extensions ?? []).map((ext) => `*${ext}`)];
    if (!rules.length) throw new Error('Paths or extensions are required');
    return await withWorktreeMutation(repo.cwd, async () => {
      const rootResult = await git(['rev-parse', '--show-toplevel'], repo.cwd);
      if (rootResult.code !== 0) throw new Error(processError(rootResult));
      const ignorePath = path.join(rootResult.stdout.trim(), '.gitignore');
      const stat = await fs.lstat(ignorePath).catch((error) => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (stat && !stat.isFile()) throw new Error('.gitignore must be a regular file');
      const existing = stat ? await fs.readFile(ignorePath, 'utf8') : '';
      const existingRules = new Set(existing.split(/\r?\n/));
      const additions = [...new Set(rules)].filter((rule) => !existingRules.has(rule));
      if (additions.length) await fs.appendFile(ignorePath, `${existing && !existing.endsWith('\n') ? '\n' : ''}${additions.join('\n')}\n`);
      return { ok: true };
    });
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

export function commit(input = {}) {
  return withIndexMutation(input.cwd, () => commitIndex(input));
}

async function commitIndex({ cwd, message, stagedOnly = false, expectedSnapshot } = {}) {
  const repo = await requireGitRepo(cwd);
  if (!repo.ok) return repo;

  if (!message || typeof message !== 'string' || !message.trim()) {
    return { ok: false, error: 'message is required' };
  }

  await waitForGitIndex(repo.cwd);
  if (stagedOnly || expectedSnapshot !== undefined) {
    const current = await stagedCommitSnapshot(repo.cwd);
    if (expectedSnapshot !== undefined && (!expectedSnapshot || current.headSha !== expectedSnapshot.headSha
      || current.branch !== expectedSnapshot.branch || current.treeSha !== expectedSnapshot.treeSha)) {
      return { ok: false, error: 'The checkout or staged content changed. Retry Commit to generate a new message' };
    }
    const staged = await git(['diff', '--cached', '--quiet'], repo.cwd);
    if (staged.code === 0) return { ok: false, error: 'No staged changes to commit' };
    if (staged.code !== 1) return { ok: false, error: processError(staged) };
    return writeCommit(repo.cwd, message);
  }

  const cachedQuiet = await git(['diff', '--cached', '--quiet'], repo.cwd);
  if (cachedQuiet.code === 0) {
    const wtStatus = await git(['status', '--porcelain'], repo.cwd);
    if (!(wtStatus.stdout ?? '').trim()) {
      return { ok: false, error: 'nothing to commit, working tree clean' };
    }
    const addAll = await git(['add', '-A'], repo.cwd);
    if (addAll.code !== 0) {
      return { ok: false, error: processError(addAll) };
    }
  }

  return writeCommit(repo.cwd, message);
}

async function writeCommit(cwd, message) {
  const normalized = expandGitmojiShortcodes(message);

  const result = await git(['commit', '-m', normalized], cwd);
  if (result.code !== 0) {
    return { ok: false, error: processError(result) };
  }

  const shaResult = await git(['rev-parse', 'HEAD'], cwd);
  if (shaResult.code !== 0) {
    return { ok: false, error: processError(shaResult) };
  }

  // The branch the commit landed on, so Commit & push pushes this commit to it (#1481).
  const branchResult = await git(['symbolic-ref', '--short', '-q', 'HEAD'], cwd);
  const branch = branchResult.code === 0 ? (branchResult.stdout ?? '').trim() : '';
  return { ok: true, sha: (shaResult.stdout ?? '').trim(), ...(branch ? { branch } : {}) };
}

const SHA_RE = /^[0-9a-f]{7,64}$/i;

/**
 * Push one acknowledged commit to its branch's upstream, whatever HEAD is now.
 * Commit & push passes the commit it just made: if the checkout switched
 * branches in between, the new branch is never pushed (#1481).
 */
async function pushAcknowledged(cwd, { setUpstream, branch, sha }) {
  const name = branch.trim();
  if (!/^[A-Za-z0-9._/-]+$/.test(name) || name.startsWith('-') || name.includes('..')) return { ok: false, error: 'Invalid branch name' };
  const onBranch = await git(['merge-base', '--is-ancestor', sha, `refs/heads/${name}`], cwd);
  if (onBranch.code !== 0) {
    return { ok: false, code: 'checkout_changed', error: `Committed, not pushed: ${name} no longer has that commit. Push it from Source Control when ready.` };
  }
  if (setUpstream) {
    const pushed = await git(['push', 'origin', `${sha}:refs/heads/${name}`], cwd);
    if (pushed.code !== 0) return { ok: false, error: processError(pushed) };
    const tracked = await git(['branch', `--set-upstream-to=origin/${name}`, name], cwd);
    if (tracked.code !== 0) return { ok: true, stdout: (pushed.stdout ?? '').trim(), warning: 'Pushed, but the upstream could not be set.' };
    return { ok: true, stdout: (pushed.stdout ?? '').trim() };
  }
  const remote = await git(['config', '--get', `branch.${name}.remote`], cwd);
  const merge = await git(['config', '--get', `branch.${name}.merge`], cwd);
  const remoteName = (remote.stdout ?? '').trim();
  const mergeRef = (merge.stdout ?? '').trim();
  if (remote.code !== 0 || merge.code !== 0 || !remoteName || !mergeRef.startsWith('refs/heads/')) {
    return { ok: false, code: 'no_upstream', error: `${name} has no upstream branch to push to.` };
  }
  const pushed = await git(['push', remoteName, `${sha}:${mergeRef}`], cwd);
  if (pushed.code !== 0) return { ok: false, error: processError(pushed) };
  return { ok: true, stdout: (pushed.stdout ?? '').trim() };
}

export async function push({ cwd, setUpstream, branch, expectedSha } = {}) {
  const repo = await requireGitRepo(cwd);
  if (!repo.ok) return repo;

  if (expectedSha !== undefined) {
    if (typeof expectedSha !== 'string' || !SHA_RE.test(expectedSha) || typeof branch !== 'string' || !branch.trim()) {
      return { ok: false, error: 'A pinned push needs the commit and its branch' };
    }
    return pushAcknowledged(repo.cwd, { setUpstream: Boolean(setUpstream), branch, sha: expectedSha });
  }

  const args = ['push'];
  if (setUpstream) {
    if (!branch || typeof branch !== 'string' || !branch.trim()) {
      return { ok: false, error: 'branch is required when setUpstream is true' };
    }
    args.push('--set-upstream', 'origin', branch.trim());
  }

  const result = await git(args, repo.cwd);
  if (result.code !== 0) {
    return { ok: false, error: processError(result) };
  }

  return { ok: true, stdout: (result.stdout ?? '').trim() };
}

async function pullTarget(cwd) {
  const result = await git(['--no-optional-locks', 'status', '--porcelain=v2', '--branch', '--no-ahead-behind', '--untracked-files=no'], cwd);
  if (result.code !== 0) return null;
  const lines = result.stdout.split('\n');
  const header = (name) => {
    const prefix = `# branch.${name} `;
    return lines.find((line) => line.startsWith(prefix))?.slice(prefix.length).trimEnd();
  };
  const branch = header('head');
  const head = header('oid');
  const upstream = header('upstream');
  return branch && head && upstream ? { cwd: path.resolve(cwd), branch, head, upstream } : null;
}

export async function pull({ cwd, strategy, expectedTarget } = {}) {
  if (strategy !== undefined && strategy !== 'merge' && strategy !== 'rebase') {
    return { ok: false, error: 'Invalid pull strategy' };
  }
  const repo = await requireGitRepo(cwd);
  if (!repo.ok) return repo;

  return withIndexMutation(repo.cwd, async () => {
    if (strategy) {
      const target = await pullTarget(repo.cwd);
      if (!target || !expectedTarget ||
        target.cwd !== expectedTarget.cwd || target.branch !== expectedTarget.branch ||
        target.head !== expectedTarget.head || target.upstream !== expectedTarget.upstream) {
        return { ok: false, error: 'The checkout or upstream changed while you were choosing. Select Pull again.' };
      }
    }
    const args = ['pull'];
    if (strategy === 'merge') args.push('--no-rebase', '--no-edit');
    if (strategy === 'rebase') args.push('--rebase');
    const result = await git(args, repo.cwd, { LC_ALL: 'C' });
    if (result.code === 0) return { ok: true, stdout: (result.stdout ?? '').trim() };

    const error = processError(result);
    if (!strategy && /^fatal: Need to specify how to reconcile divergent branches\.\r?$/m.test(result.stderr ?? '')) {
      const target = await pullTarget(repo.cwd);
      if (target) return { ok: false, error, pullTarget: target };
    }
    if (/^fatal: Not possible to fast-forward, aborting\.\r?$/m.test(result.stderr ?? '')) {
      return { ok: false, error: `Git is set to fast-forward only, but both branches have new commits. That setting has not been changed.\n\n${error}` };
    }
    return { ok: false, error, conflict: isGitConflictOutput(error) };
  });
}

export async function fetch({ cwd } = {}) {
  const repo = await requireGitRepo(cwd);
  if (!repo.ok) return repo;

  const result = await git(['fetch', '--all'], repo.cwd);
  if (result.code !== 0) {
    return { ok: false, error: processError(result) };
  }

  return { ok: true };
}

export function historyLogArgs(count = 10, skip = 0, fullRefs = false, tip) {
  const bounded = (value, fallback, min, max) => {
    const n = Number(value);
    return Number.isFinite(n) ? Math.max(min, Math.min(Math.floor(n), max)) : fallback;
  };
  const size = bounded(count, 10, 1, 200);
  const offset = bounded(skip, 0, 0, 1_000_000);
  return {
    size,
    offset,
    args: ['log', '--topo-order', fullRefs ? '--decorate=full' : '--decorate=short',
      '--format=%H%x1f%P%x1f%s%x1f%an%x1f%ar%x1f%D', ...(tip ? [] : ['--exclude=refs/stash', '--all']),
      `--skip=${offset}`, '-n', String(size + 1), ...(tip ? [tip, '--'] : [])],
  };
}

export function historyLogPage(stdout, size, offset) {
  const records = String(stdout ?? '').split('\n').map(parseLogLine).filter(Boolean);
  const commits = records.slice(0, size);
  const hasMore = records.length > size;
  return { ok: true, commits, hasMore, nextSkip: hasMore ? offset + commits.length : null };
}

function isHistoryBranch(ref) {
  return /^(refs\/heads\/.+|refs\/remotes\/.+)$/.test(ref) && !/^refs\/remotes\/[^/]+\/HEAD$/.test(ref);
}

async function readHistoryRefs(cwd, ref) {
  const [shown, head] = await Promise.all([git(['show-ref', '--head'], cwd), git(['symbolic-ref', '-q', 'HEAD'], cwd)]);
  for (const result of [shown, head]) {
    if (result.code !== 0 && result.code !== 1) return { ok: false, error: processError(result) };
  }
  const lines = (shown.stdout ?? '').trim().split(/\r?\n/).sort();
  const refs = new Map();
  for (const line of lines) {
    const match = /^([0-9a-f]{40}(?:[0-9a-f]{24})?) (.+)$/.exec(line);
    if (match) refs.set(match[2], match[1]);
  }
  const key = createHash('sha256').update(JSON.stringify([ref ?? '', head.stdout?.trim(), lines])).digest('hex');
  return { ok: true, refs, key };
}

export async function log({ cwd, count = 10, skip = 0, fullRefs = false, historyKey, ifHistoryKey, ref } = {}) {
  const repo = await requireGitRepo(cwd);
  if (!repo.ok) return repo;
  if (ref !== undefined && (typeof ref !== 'string' || (ref !== 'HEAD' && !isHistoryBranch(ref)))) {
    return { ok: false, error: 'Choose HEAD or a local or remote branch.' };
  }

  const snapshot = await readHistoryRefs(repo.cwd, ref);
  if (!snapshot.ok) return snapshot;
  const { key, refs } = snapshot;
  if (historyKey && key !== historyKey) {
    return { ok: false, historyChanged: true, error: 'History changed. Refresh to load the current graph.' };
  }
  if (ifHistoryKey && key === ifHistoryKey) return { ok: true, historyUnchanged: true, historyKey: key };

  const tip = refs.get(ref);
  if (ref && ref !== 'HEAD' && !tip) return { ok: false, error: 'This branch no longer exists. Choose another branch.' };
  const { args, size, offset } = historyLogArgs(count, skip, fullRefs === true, tip);
  const result = ref === 'HEAD' && !tip ? { code: 0, stdout: '' } : await git(args, repo.cwd);
  if (result.code !== 0) return { ok: false, error: processError(result) };

  const latest = await readHistoryRefs(repo.cwd, ref);
  if (!latest.ok) return latest;
  if (key !== latest.key) {
    return { ok: false, historyChanged: true, error: 'History changed while loading. Refresh to try again.' };
  }
  return { ...historyLogPage(result.stdout, size, offset), historyKey: key,
    ...(fullRefs === true && offset === 0 ? { historyBranches: [...refs.keys()].filter(isHistoryBranch).sort() } : {}) };
}

export async function branches({ cwd } = {}) {
  const repo = await requireGitRepo(cwd);
  if (!repo.ok) return repo;

  const rootResult = await git(['rev-parse', '--show-toplevel'], repo.cwd);
  const repoRoot = (rootResult.stdout ?? '').trim();

  const [branchResult, wtResult] = await Promise.all([
    git(['branch', '-a'], repo.cwd),
    git(['worktree', 'list', '--porcelain'], repo.cwd),
  ]);
  if (branchResult.code !== 0) {
    return { ok: false, error: processError(branchResult) };
  }

  const parsed = parseBranchList(branchResult.stdout);
  const lockedElsewhere =
    repoRoot && wtResult.code === 0
      ? parseWorktreeLockedBranches(wtResult.stdout ?? '', repoRoot)
      : new Set();
  parsed.local = filterUserFacingBranches(parsed.local, lockedElsewhere);

  return { ok: true, ...parsed };
}

/** Read the checkout's merge status against main (or master), without fetching. */
export async function worktreeStatus({ cwd } = {}) {
  const repo = await requireGitRepo(cwd);
  if (!repo.ok) return repo;
  const snapshot = await status({ cwd: repo.cwd });
  if (!snapshot.ok) return snapshot;
  const dirty = [snapshot.staged, snapshot.unstaged, snapshot.untracked]
    .some((files) => files?.length > 0);
  for (const ref of ['refs/heads/main', 'refs/remotes/origin/main', 'refs/heads/master', 'refs/remotes/origin/master']) {
    const target = await git(['rev-parse', '--verify', `${ref}^{commit}`], repo.cwd);
    if (target.code !== 0) continue;
    const ancestry = await git(['merge-base', '--is-ancestor', 'HEAD', target.stdout.trim()], repo.cwd);
    if (ancestry.code !== 0 && ancestry.code !== 1) {
      return { ok: false, error: processError(ancestry) };
    }
    return { ok: true, branch: snapshot.branch, trunk: ref.replace(/^refs\/(heads|remotes)\//, ''), merged: ancestry.code === 0, dirty };
  }
  return { ok: true, branch: snapshot.branch, dirty, merged: null, trunk: null };
}

const BRANCH_TREE_FIELD_SEP = '';

/**
 * Local branches with inferred parents, tip metadata and upstream state, for
 * the Source Control branch tree. Board branches still checked out in their
 * worktree are transient agent work and stay hidden.
 */
export async function branchTree({ cwd } = {}) {
  const repo = await requireGitRepo(cwd);
  if (!repo.ok) return repo;

  const format = [
    '%(refname:short)',
    '%(objectname)',
    '%(upstream:short)',
    '%(upstream:track,nobracket)',
    '%(committerdate:iso-strict)',
    '%(subject)',
    '%(HEAD)',
  ].join('%1f');

  const [refsResult, revResult, rootResult, commonResult, wtResult] = await Promise.all([
    git(['for-each-ref', 'refs/heads', `--format=${format}`], repo.cwd),
    git(['rev-list', '--branches', '--parents', `--max-count=${BRANCH_TREE_COMMIT_CAP}`], repo.cwd),
    git(['rev-parse', '--show-toplevel'], repo.cwd),
    git(['rev-parse', '--git-common-dir'], repo.cwd),
    git(['worktree', 'list', '--porcelain'], repo.cwd),
  ]);
  if (refsResult.code !== 0) return { ok: false, error: processError(refsResult) };

  const repoRoot = (rootResult.stdout ?? '').trim();
  const lockedElsewhere = repoRoot && wtResult.code === 0
    ? parseWorktreeLockedBranches(wtResult.stdout ?? '', repoRoot)
    : new Set();
  // Branch → checkout path, so a branch held elsewhere can route there.
  const worktreePaths = new Map();
  if (wtResult.code === 0) {
    let wtPath = '';
    for (const raw of String(wtResult.stdout ?? '').split('\n')) {
      const line = raw.trimEnd();
      if (line.startsWith('worktree ')) wtPath = line.slice('worktree '.length);
      else if (line.startsWith('branch refs/heads/') && wtPath) worktreePaths.set(line.slice('branch refs/heads/'.length), path.normalize(wtPath));
    }
  }
  const commonDir = (commonResult.stdout ?? '').trim();
  const logsDir = commonDir ? path.resolve(repo.cwd, commonDir, 'logs', 'refs', 'heads') : '';

  let current = '';
  const rows = [];
  for (const line of String(refsResult.stdout ?? '').split('\n')) {
    if (!line.trim()) continue;
    const [name, sha, upstream, track, date, subject, head] = line.split(BRANCH_TREE_FIELD_SEP);
    if (!name || !sha) continue;
    const worktree = lockedElsewhere.has(name);
    if (worktree && isMinnowBoardBranch(name)) continue;
    if (head?.trim() === '*') current = name;
    rows.push({ name, sha, upstream: upstream ?? '', track: track ?? '', date: date ?? '', subject: subject ?? '', worktree,
      ...(worktree && worktreePaths.has(name) ? { worktreePath: worktreePaths.get(name) } : {}) });
  }

  const reflogs = await Promise.all(rows.map(async (row) => {
    if (!logsDir) return {};
    try {
      const handle = await fs.open(path.join(logsDir, ...row.name.split('/')), 'r');
      try {
        const { buffer, bytesRead } = await handle.read(Buffer.alloc(1024), 0, 1024, 0);
        return parseBranchReflogHead(buffer.subarray(0, bytesRead).toString('utf8'));
      } finally {
        await handle.close();
      }
    } catch {
      return {};
    }
  }));

  const names = new Set(rows.map((row) => row.name));
  const trunk = names.has('main') ? 'main' : names.has('master') ? 'master' : '';
  const inferred = inferBranchParents({
    branches: rows.map((row, i) => ({ name: row.name, sha: row.sha, ...reflogs[i] })),
    revList: revResult.code === 0 ? revResult.stdout ?? '' : '',
    trunk,
  });

  return {
    ok: true,
    current,
    trunk,
    branches: rows.map((row) => {
      const graph = inferred.get(row.name);
      const upstream = parseUpstreamTrack(row.track);
      return {
        name: row.name,
        sha: row.sha,
        subject: expandGitmojiShortcodes(row.subject),
        date: row.date,
        parent: graph?.parent ?? null,
        ahead: graph?.ahead ?? 0,
        behind: graph?.behind ?? 0,
        merged: graph?.merged ?? false,
        upstream: row.upstream || null,
        upstreamAhead: upstream.ahead,
        upstreamBehind: upstream.behind,
        upstreamGone: upstream.gone,
        worktree: row.worktree,
        ...(row.worktreePath ? { worktreePath: row.worktreePath } : {}),
      };
    }),
  };
}

export async function deleteRemoteBranch({ cwd, branch } = {}) {
  const repo = await requireGitRepo(cwd);
  if (!repo.ok) return repo;
  if (typeof branch !== 'string') return { ok: false, error: 'branch is required' };
  const name = branch.trim().replace(/^(?:refs\/)?remotes\//, '');
  const remotes = await git(['remote'], repo.cwd);
  const remote = (remotes.stdout ?? '').trim().split(/\r?\n/)
    .filter((value) => value && !value.startsWith('-') && name.startsWith(`${value}/`))
    .sort((a, b) => b.length - a.length)[0];
  if (!remote) return { ok: false, error: 'Unknown remote branch' };
  const shortName = name.slice(remote.length + 1);
  if (['main', 'master', 'HEAD'].includes(shortName)) {
    return { ok: false, error: 'Cannot delete a protected remote branch' };
  }
  const valid = await git(['check-ref-format', `refs/heads/${shortName}`], repo.cwd);
  if (valid.code !== 0) return { ok: false, error: 'Invalid remote branch name' };
  const exists = await git(['show-ref', '--verify', '--quiet', `refs/remotes/${name}`], repo.cwd);
  if (exists.code !== 0) return { ok: false, error: 'Remote-tracking branch not found; fetch to refresh branches' };
  const symbolic = await git(['symbolic-ref', '-q', `refs/remotes/${name}`], repo.cwd);
  if (symbolic.code === 0) return { ok: false, error: 'Cannot delete a symbolic remote ref' };
  const result = await git(['push', '--delete', remote, `refs/heads/${shortName}`], repo.cwd);
  return result.code === 0 ? { ok: true } : { ok: false, error: processError(result) };
}

export async function deleteBranch({ cwd, branch, force } = {}) {
  const repo = await requireGitRepo(cwd);
  if (!repo.ok) return repo;

  if (!branch || typeof branch !== 'string' || !branch.trim()) {
    return { ok: false, error: 'branch is required' };
  }

  const name = branch.trim();
  if (name === 'main' || name === 'master') {
    return { ok: false, error: 'Cannot delete the main or master branch' };
  }

  const currentResult = await git(['branch', '--show-current'], repo.cwd);
  if (currentResult.code === 0 && (currentResult.stdout ?? '').trim() === name) {
    return { ok: false, error: 'Cannot delete the current branch' };
  }

  const args = ['branch', force ? '-D' : '-d', name];
  const result = await git(args, repo.cwd);
  if (result.code !== 0) {
    return { ok: false, error: processError(result) };
  }

  return { ok: true };
}

/**
 * @param {string} repoCwd
 * @param {string} name
 * @returns {Promise<boolean>}
 */
async function localBranchExists(repoCwd, name) {
  const result = await git(['show-ref', '--verify', '--quiet', `refs/heads/${name}`], repoCwd);
  return result.code === 0;
}

/**
 * Map a UI/git ref to a remote-tracking name (`origin/foo`) when it exists.
 * Local `feature/foo` must not match this — only `refs/remotes/…`.
 * @param {string} repoCwd
 * @param {string} ref
 * @returns {Promise<{ remoteRef: string, shortName: string } | null>}
 */
async function resolveRemoteTrackingRef(repoCwd, ref) {
  const trimmed = String(ref ?? '').trim();
  if (!trimmed) return null;
  const display = trimmed.startsWith('remotes/') ? trimmed.slice('remotes/'.length) : trimmed;
  const candidates = [`refs/remotes/${display}`];
  if (display !== trimmed) candidates.push(`refs/remotes/${trimmed}`);
  for (const candidate of candidates) {
    const result = await git(['show-ref', '--verify', '--quiet', candidate], repoCwd);
    if (result.code !== 0) continue;
    const remoteRef = candidate.slice('refs/remotes/'.length);
    const slash = remoteRef.indexOf('/');
    const shortName = slash >= 0 ? remoteRef.slice(slash + 1) : remoteRef;
    if (!shortName) return null;
    return { remoteRef, shortName };
  }
  return null;
}

/**
 * Build `git worktree add` args. New branches use `-b`; checkout-existing attaches
 * a local ref or `--track -b` from a remote-tracking ref that has no local yet.
 * @param {string} repoCwd
 * @param {{ checkout: boolean, branchName: string, targetPath: string, baseRef?: string }} input
 * @returns {Promise<{ args: string[], checkoutName: string }>}
 */
async function buildWorktreeAddArgs(repoCwd, input) {
  const { checkout, branchName, targetPath, baseRef } = input;
  if (!checkout) {
    const args = ['worktree', 'add', '-b', branchName, targetPath];
    if (baseRef && String(baseRef).trim()) args.push(String(baseRef).trim());
    return { args, checkoutName: branchName };
  }

  const remote = await resolveRemoteTrackingRef(repoCwd, branchName);
  if (remote) {
    if (await localBranchExists(repoCwd, remote.shortName)) {
      return {
        args: ['worktree', 'add', targetPath, remote.shortName],
        checkoutName: remote.shortName,
      };
    }
    return {
      args: ['worktree', 'add', '--track', '-b', remote.shortName, targetPath, remote.remoteRef],
      checkoutName: remote.shortName,
    };
  }

  return {
    args: ['worktree', 'add', targetPath, branchName],
    checkoutName: branchName,
  };
}

export async function worktreeAdd({
  cwd,
  branch,
  path: worktreePath,
  baseRef,
  checkoutExisting,
  prepareEnvironment = true,
  signal,
} = {}) {
  const repo = await requireGitRepo(cwd);
  if (!repo.ok) return repo;

  if (!branch || typeof branch !== 'string' || !branch.trim()) {
    return { ok: false, error: 'branch is required' };
  }

  const checkout = Boolean(checkoutExisting);
  // Checkout-existing keeps the selected ref as-is so remotes are not slugified.
  const branchName = checkout ? branch.trim() : slugifyGitRefName(branch, 'worktree');
  const rootResult = await git(['rev-parse', '--show-toplevel'], repo.cwd);
  if (rootResult.code !== 0) {
    return { ok: false, error: processError(rootResult) };
  }
  const repoRoot = (rootResult.stdout ?? '').trim();

  const folderSource = checkout
    ? (await resolveRemoteTrackingRef(repo.cwd, branchName))?.shortName ?? branchName
    : branchName;
  const targetPath =
    typeof worktreePath === 'string' && worktreePath.trim()
      ? worktreePath.trim()
      : path.join(repoRoot, '.worktrees', gitRefFolderName(folderSource));

  const { args, checkoutName } = await buildWorktreeAddArgs(repo.cwd, {
    checkout,
    branchName,
    targetPath,
    baseRef,
  });

  let result = await git(args, repo.cwd, undefined, signal);
  if (result.code !== 0 && checkout && args.includes('--track')) {
    // --track needs a configured remote; a bare refs/remotes/… ref still works with -b.
    const fallbackArgs = args.filter((part) => part !== '--track');
    result = await git(fallbackArgs, repo.cwd, undefined, signal);
  }
  if (result.code !== 0) {
    return { ok: false, error: processError(result) };
  }

  invalidateRegisteredWorktreeCache();
  if (!prepareEnvironment) return { ok: true, path: targetPath, branch: checkoutName };
  const environment = await prepareWorktreeEnvironment(repoRoot, path.resolve(repo.cwd, targetPath));
  if (!environment.ok) return { ok: false, path: targetPath, branch: checkoutName, environment,
    error: `Worktree kept. Local environment setup failed: ${environment.failed.map(item => item.reason).join(' ')}` };
  return { ok: true, path: targetPath, branch: checkoutName };
}

/**
 * @param {string} repoCwd
 * @returns {Promise<string | null>}
 */
async function resolveMainWorktreePath(repoCwd) {
  const result = await git(['worktree', 'list', '--porcelain'], repoCwd);
  if (result.code !== 0) return null;
  for (const rawLine of String(result.stdout ?? '').split('\n')) {
    const line = rawLine.trimEnd();
    if (line.startsWith('worktree ')) {
      return line.slice('worktree '.length).trim();
    }
  }
  return null;
}

/**
 * Git's lock reason for one registered worktree: `undefined` when it is not
 * locked, `''` when it is locked without a reason.
 * @param {string} repoCwd
 * @param {string} worktreePath
 * @returns {Promise<string | undefined>}
 */
async function readWorktreeLock(repoCwd, worktreePath) {
  const result = await git(['worktree', 'list', '--porcelain'], repoCwd);
  if (result.code !== 0) return undefined;
  const key = normalizeWorkspacePathKey(worktreePath);
  let inTarget = false;
  for (const rawLine of String(result.stdout ?? '').split('\n')) {
    const line = rawLine.trimEnd();
    if (line.startsWith('worktree ')) inTarget = normalizeWorkspacePathKey(line.slice('worktree '.length).trim()) === key;
    else if (inTarget && (line === 'locked' || line.startsWith('locked '))) return line.slice('locked'.length).trim();
  }
  return undefined;
}

async function folderExists(target) {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * `unlock` clears a lock another tool left behind (Codex leaves `initializing`
 * on worktrees whose folders it already deleted, so `git worktree prune` never
 * drops them). It never weakens dirty protection: without `force` a checkout
 * with changes is refused before the lock is touched.
 */
export async function worktreeRemove({ cwd, path: worktreePath, force, unlock } = {}) {
  const repo = await requireGitRepo(cwd);
  if (!repo.ok) return repo;

  if (!worktreePath || typeof worktreePath !== 'string' || !worktreePath.trim()) {
    return { ok: false, error: 'path is required' };
  }

  const targetPath = worktreePath.trim();
  const absolutePath = path.resolve(repo.cwd, targetPath);
  if (await mirrorBranchForCheckout(absolutePath)) return { ok: false, error: 'This checkout is part of a chat worktree. The chat uses all of its repositories together.' };
  assertActionWorktreeIdle(absolutePath);
  const mainWorktreePath = await resolveMainWorktreePath(repo.cwd);
  if (
    mainWorktreePath &&
    normalizeWorkspacePathKey(targetPath) === normalizeWorkspacePathKey(mainWorktreePath)
  ) {
    return { ok: false, error: 'Cannot remove the main worktree' };
  }

  const gitCwd = mainWorktreePath ?? repo.cwd;
  const missing = !(await folderExists(absolutePath));
  const args = ['worktree', 'remove'];
  if (force) args.push('--force');
  args.push(targetPath);

  const result = await withWorktreeMutation(absolutePath, async () => {
    const lockReason = unlock ? await readWorktreeLock(gitCwd, absolutePath) : undefined;
    if (lockReason === undefined) return { removal: await git(args, gitCwd) };
    if (!missing && !force) {
      const status = await git(['status', '--porcelain', '--untracked-files=normal'], absolutePath);
      if (status.code === 0 && String(status.stdout ?? '').trim()) {
        return { refused: { ok: false, code: 'dirty', lockReason, missing,
          error: `'${targetPath}' contains modified or untracked files, use --force to delete it` } };
      }
    }
    const unlocked = await git(['worktree', 'unlock', targetPath], gitCwd);
    if (unlocked.code !== 0) return { removal: unlocked, lockReason };
    const removal = await git(args, gitCwd);
    // Leave the checkout exactly as we found it when removal still fails.
    if (removal.code !== 0) {
      await git(['worktree', 'lock', ...(lockReason ? ['--reason', lockReason] : []), targetPath], gitCwd);
    }
    return { removal, lockReason };
  });
  if (result.refused) return result.refused;
  if (result.removal.code !== 0) {
    const text = processError(result.removal);
    // Only a dirty tree warrants offering --force; other failures must not.
    const dirty = /contains modified or untracked files|use --force to delete/i.test(text);
    const locked = /is locked|locked working tree|use 'remove -f -f'/i.test(text);
    const lockReason = result.lockReason ?? (locked ? await readWorktreeLock(gitCwd, absolutePath) : undefined);
    return {
      ok: false,
      error: text,
      missing,
      ...(dirty ? { code: 'dirty' } : locked ? { code: 'locked' } : {}),
      ...(lockReason !== undefined ? { lockReason } : {}),
    };
  }

  invalidateRegisteredWorktreeCache();
  return { ok: true, ...(missing ? { missing } : {}) };
}

export async function checkout({ cwd, branch, create, startPoint } = {}) {
  const repo = await requireGitRepo(cwd);
  if (!repo.ok) return repo;
  assertActionWorktreeIdle(repo.cwd);

  if (!branch || typeof branch !== 'string' || !branch.trim()) {
    return { ok: false, error: 'branch is required' };
  }

  const name = create ? slugifyGitRefName(branch, 'branch') : branch.trim();
  const mirrorBranch = await mirrorBranchForCheckout(repo.cwd);
  if (mirrorBranch && (create || name !== mirrorBranch)) return { ok: false, error: `This chat’s worktree uses ${mirrorBranch}. Open another checkout to switch branches.` };
  if (name.startsWith('-')) return { ok: false, error: 'Invalid branch name' };
  // Branch-only: `git checkout <name>` would restore a file of that name over local edits (#1473).
  const args = create
    ? ['switch', '-c', name]
    : ['switch', name];
  if (create && startPoint && typeof startPoint === 'string' && startPoint.trim()) {
    if (startPoint.trim().startsWith('-')) return { ok: false, error: 'Invalid start point' };
    args.push(startPoint.trim());
  }
  const result = await withWorktreeMutation(repo.cwd, () => git(args, repo.cwd));
  if (result.code !== 0) {
    const message = processError(result);
    return { ok: false, error: message, ...(/invalid reference|not a valid (?:object name|ref)|did not match any/i.test(message) ? { code: 'missing_ref' } : {}) };
  }
  const head = await git(['symbolic-ref', '--short', '-q', 'HEAD'], repo.cwd);
  const actual = head.code === 0 ? (head.stdout ?? '').trim() : 'HEAD';
  if (actual !== name) return { ok: false, code: 'partial', branch: actual, error: `The checkout is on ${actual}, not ${name}.` };

  return { ok: true, branch: name };
}

export async function checkoutDetach({ cwd, sha } = {}) {
  const repo = await requireGitRepo(cwd);
  if (!repo.ok) return repo;
  assertActionWorktreeIdle(repo.cwd);
  if (await mirrorBranchForCheckout(repo.cwd)) return { ok: false, error: 'Open another checkout to detach HEAD. This chat uses its worktree branch.' };

  if (!sha || typeof sha !== 'string' || !sha.trim()) {
    return { ok: false, error: 'sha is required' };
  }

  const result = await withWorktreeMutation(repo.cwd, () => git(['checkout', '--detach', sha.trim()], repo.cwd));
  if (result.code !== 0) {
    return { ok: false, error: processError(result) };
  }

  return { ok: true };
}

export async function createTag({ cwd, name, sha } = {}) {
  const repo = await requireGitRepo(cwd);
  if (!repo.ok) return repo;

  if (!name || typeof name !== 'string' || !name.trim()) {
    return { ok: false, error: 'name is required' };
  }
  if (!sha || typeof sha !== 'string' || !sha.trim()) {
    return { ok: false, error: 'sha is required' };
  }

  const result = await git(['tag', name.trim(), sha.trim()], repo.cwd);
  if (result.code !== 0) {
    return { ok: false, error: processError(result) };
  }

  return { ok: true };
}

export async function remoteUrl({ cwd } = {}) {
  const repo = await requireGitRepo(cwd);
  if (!repo.ok) return repo;

  const result = await git(['remote', 'get-url', 'origin'], repo.cwd);
  if (result.code !== 0) {
    return { ok: false, error: processError(result) };
  }

  const url = (result.stdout ?? '').trim();
  if (!url) {
    return { ok: false, error: 'No origin remote configured' };
  }

  return { ok: true, url };
}

export async function show({ cwd, sha } = {}) {
  const repo = await requireGitRepo(cwd);
  if (!repo.ok) return repo;

  if (!sha || typeof sha !== 'string' || !sha.trim()) {
    return { ok: false, error: 'sha is required' };
  }

  const result = await git(['show', '--stat', '--patch', sha.trim()], repo.cwd);
  if (result.code !== 0) {
    return { ok: false, error: processError(result) };
  }

  const { stat, patch } = splitShowOutput(result.stdout);
  return { ok: true, patch, stat, stdout: result.stdout };
}

function runCheckoutMutation(cwd, args, reportConflict = false) {
  return withIndexMutation(cwd, async () => {
    const result = await git(args, cwd);
    if (result.code !== 0) {
      const error = processError(result);
      return { ok: false, error, ...(reportConflict ? { conflict: isGitConflictOutput(error) } : {}) };
    }
    return { ok: true, stdout: (result.stdout ?? '').trim() };
  });
}

function isGitConflictOutput(text) {
  const lower = String(text ?? '').toLowerCase();
  return (
    lower.includes('conflict') ||
    lower.includes('fix conflicts') ||
    lower.includes('unmerged paths')
  );
}

export async function merge({ cwd, branch, noFf, abort } = {}) {
  const repo = await requireGitRepo(cwd);
  if (!repo.ok) return repo;

  if (abort) {
    return runCheckoutMutation(repo.cwd, ['merge', '--abort']);
  }

  if (!branch || typeof branch !== 'string' || !branch.trim()) {
    return { ok: false, error: 'branch is required' };
  }

  const args = ['merge', branch.trim()];
  if (noFf) args.push('--no-ff');

  return runCheckoutMutation(repo.cwd, args, true);
}

export async function rebase({ cwd, onto, abort, continue: cont } = {}) {
  const repo = await requireGitRepo(cwd);
  if (!repo.ok) return repo;

  const args = ['rebase'];
  if (abort) {
    args.push('--abort');
  } else if (cont) {
    args.push('--continue');
  } else {
    if (!onto || typeof onto !== 'string' || !onto.trim()) {
      return { ok: false, error: 'onto is required' };
    }
    args.push(onto.trim());
  }

  return runCheckoutMutation(repo.cwd, args, true);
}

export async function stashList({ cwd } = {}) {
  const repo = await requireGitRepo(cwd);
  if (!repo.ok) return repo;

  const result = await git(['stash', 'list'], repo.cwd);
  if (result.code !== 0) {
    return { ok: false, error: processError(result) };
  }

  const entries = String(result.stdout ?? '')
    .split('\n')
    .map((line) => line.trim().replace(/\s+\[minnow-checkout:[A-Za-z0-9_-]+\]/g, ''))
    .filter(Boolean);

  return { ok: true, stashes: entries };
}

export async function stashPush({ cwd, message, paths } = {}) {
  const repo = await requireGitRepo(cwd);
  if (!repo.ok) return repo;

  const args = ['stash', 'push'];
  if (message && String(message).trim()) {
    args.push('-m', String(message).trim());
  }
  if (Array.isArray(paths) && paths.length > 0) {
    args.push('--', ...paths.map((p) => String(p)));
  }

  return runCheckoutMutation(repo.cwd, args);
}

export async function stashPop({ cwd, index } = {}) {
  const repo = await requireGitRepo(cwd);
  if (!repo.ok) return repo;

  const ref = typeof index === 'number' && index >= 0 ? `stash@{${index}}` : undefined;
  const args = ref ? ['stash', 'pop', ref] : ['stash', 'pop'];

  return runCheckoutMutation(repo.cwd, args, true);
}

export async function stashApply({ cwd, index } = {}) {
  const repo = await requireGitRepo(cwd);
  if (!repo.ok) return repo;

  const ref = typeof index === 'number' && index >= 0 ? `stash@{${index}}` : undefined;
  const args = ref ? ['stash', 'apply', ref] : ['stash', 'apply'];

  return runCheckoutMutation(repo.cwd, args, true);
}

export async function stashDrop({ cwd, index } = {}) {
  const repo = await requireGitRepo(cwd);
  if (!repo.ok) return repo;

  const ref = typeof index === 'number' && index >= 0 ? `stash@{${index}}` : undefined;
  const args = ref ? ['stash', 'drop', ref] : ['stash', 'drop'];

  const result = await git(args, repo.cwd);
  if (result.code !== 0) {
    return { ok: false, error: processError(result) };
  }

  return { ok: true };
}

export async function cherryPick({ cwd, sha, abort, continue: cont } = {}) {
  const repo = await requireGitRepo(cwd);
  if (!repo.ok) return repo;

  const args = ['cherry-pick'];
  if (abort) {
    args.push('--abort');
  } else if (cont) {
    args.push('--continue');
  } else {
    if (!sha || typeof sha !== 'string' || !sha.trim()) {
      return { ok: false, error: 'sha is required' };
    }
    args.push(sha.trim());
  }

  return runCheckoutMutation(repo.cwd, args, true);
}

/**
 * @param {string} text
 */
export function parseNameStatus(text) {
  const files = [];
  for (const rawLine of String(text ?? '').split('\n')) {
    const line = rawLine.trimEnd();
    if (!line) continue;
    const parts = line.split('\t');
    const statusRaw = (parts[0] ?? '').trim();
    if (!statusRaw) continue;
    const status = statusRaw[0] ?? statusRaw;
    const filePath =
      parts.length >= 3 ? String(parts[2] ?? '').trim() : String(parts[1] ?? '').trim();
    if (!filePath) continue;
    files.push({ status, path: filePath });
  }
  return files;
}

/**
 * @param {{ cwd?: string, message?: string }} [input]
 */
export function snapshotCreate({ cwd, message } = {}) {
  return captureSnapshot({ cwd, message });
}

export function snapshotCreateForCheckpoint({ cwd, message } = {}) {
  return captureSnapshot({ cwd, message, allowUnmerged: true });
}

async function captureConflictIndex(cwd, indexPath, env) {
  const listed = await git(['ls-files', '--stage', '-z', '--', ':/'], cwd, env);
  if (listed.code !== 0 || listed.accumulationTruncated) return { ok: false, error: 'Could not read the conflict index' };
  const blobs = new Set();
  let unmerged = false;
  for (const entry of listed.stdout.split('\0')) {
    if (!entry) continue;
    const match = /^(\d{6}) ([0-9a-f]{40}) ([0-3])\t/.exec(entry);
    if (!match) return { ok: false, error: 'Invalid conflict index entry' };
    const [, mode, sha, stage] = match;
    if (stage !== '0') unmerged = true;
    if (mode !== '160000' && !/^0+$/.test(sha)) blobs.add(sha);
  }
  if (!unmerged) return { ok: false };

  // Remove the split-index dependency from the private copy before saving it.
  const fullIndex = await git(['-c', 'core.splitIndex=false', 'update-index', '--no-split-index'], cwd, env);
  if (fullIndex.code !== 0) return { ok: false, error: processError(fullIndex) };
  const archived = await git(['hash-object', '-w', '--no-filters', '--', indexPath], cwd);
  if (archived.code !== 0) return { ok: false, error: processError(archived) };

  // The index blob alone cannot keep the staged objects reachable in Git.
  const entries = [`100644 blob ${archived.stdout.trim()}\tindex\0`];
  for (const sha of blobs) entries.push(`100644 blob ${sha}\t${sha}\0`);
  const tree = await runProcess('git', ['mktree', '-z'], {
    cwd, timeout: GIT_TIMEOUT_MS,
    onSpawn(child) {
      child.stdin.on('error', () => {}); // A rejecting Git process may close the pipe early.
      child.stdin.end(entries.join(''));
    },
  });
  if (tree.code !== 0) return { ok: false, error: processError(tree) };
  return { ok: true, treeSha: tree.stdout.trim() };
}

async function captureSnapshot({ cwd, message, allowUnmerged = false }) {
  const repo = { cwd: resolveCwd(cwd) };
  if (!await mayHaveGitRepository(repo.cwd)) return { ok: false, error: 'Not a git repository' };
  // rev-parse also validates repository membership. Avoid a separate Git
  // process for that check on every pre/post checkpoint, and overlap the two
  // independent metadata reads. Neither operation writes the user's index.
  const [indexResult, headResult] = await Promise.all([
    git(['rev-parse', '--git-path', 'index'], repo.cwd),
    git(['rev-parse', 'HEAD'], repo.cwd),
  ]);
  if (indexResult.code !== 0) return { ok: false, error: 'Not a git repository' };

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'minnow-git-snap-'));
  const indexPath = path.join(tmpDir, 'index');
  const env = { GIT_INDEX_FILE: indexPath };

  try {
    const sourceIndex = path.resolve(repo.cwd, indexResult.stdout.trim());
    try { await fs.copyFile(sourceIndex, indexPath); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      // An unborn repository may not have an index yet. Initialize only the
      // private one; creating the user's index is not part of taking a snapshot.
      const empty = await git(['read-tree', '--empty'], repo.cwd, env);
      if (empty.code !== 0) return { ok: false, error: processError(empty) };
    }
    const hasHead = headResult.code === 0;
    const headSha = hasHead ? (headResult.stdout ?? '').trim() : undefined;
    if (hasHead && !/^[0-9a-f]{40}$/i.test(headSha ?? '')) {
      return { ok: false, error: 'Could not resolve HEAD' };
    }

    // write-tree can update the cache-tree extension. Never run it against the
    // real index. Copying also retains stat data for unchanged tracked files.
    const indexTree = await git(['write-tree'], repo.cwd, env);
    let stagedTree = indexTree.stdout.trim();
    let indexMarker = 'Minnow-Index-V1';
    if (indexTree.code !== 0) {
      if (!allowUnmerged) return { ok: false, error: processError(indexTree) };
      const conflict = await captureConflictIndex(repo.cwd, indexPath, env);
      if (!conflict.ok) return { ok: false, error: conflict.error || processError(indexTree) };
      stagedTree = conflict.treeSha;
      indexMarker = 'Minnow-Conflict-Index-V1';
    }

    // The staged tree is immutable now. Creating its anchor object need not
    // delay collection of the working tree into the separate private index.
    const [indexCommit, add] = await Promise.all([
      git(['commit-tree', stagedTree, '-m', 'Minnow staged files'], repo.cwd),
      git(['add', '-A'], repo.cwd, env),
    ]);
    if (indexCommit.code !== 0) return { ok: false, error: processError(indexCommit) };
    if (add.code !== 0) {
      return { ok: false, error: processError(add) };
    }

    const writeTree = await git(['write-tree'], repo.cwd, env);
    if (writeTree.code !== 0) {
      return { ok: false, error: processError(writeTree) };
    }
    const treeSha = (writeTree.stdout ?? '').trim();
    if (!/^[0-9a-f]{40}$/i.test(treeSha)) {
      return { ok: false, error: 'write-tree did not return a tree sha' };
    }

    const msg =
      message && String(message).trim() ? String(message).trim() : 'minnow snapshot';
    const commitArgs = ['commit-tree', treeSha];
    if (hasHead && headSha) {
      commitArgs.push('-p', headSha);
    }
    // Preserve the working tree as the snapshot commit's tree for existing diff
    // and UI callers. A tagged parent keeps the independent index tree reachable.
    const indexSha = indexCommit.stdout.trim();
    commitArgs.push('-p', indexSha, '-m', msg, '-m', `${indexMarker}: ${indexSha}`);
    const commitTree = await git(commitArgs, repo.cwd);
    if (commitTree.code !== 0) {
      return { ok: false, error: processError(commitTree) };
    }
    const sha = (commitTree.stdout ?? '').trim();
    if (!/^[0-9a-f]{40}$/i.test(sha)) {
      return { ok: false, error: 'commit-tree did not return a commit sha' };
    }

    // Managed branch operations share the checkout boundary, but an external
    // Git client does not. Never advertise a capture as one stable HEAD when
    // its ref changed while the trees were being collected.
    const finalHead = await git(['rev-parse', 'HEAD'], repo.cwd);
    if ((finalHead.code === 0) !== hasHead || hasHead && finalHead.stdout.trim() !== headSha) {
      return { ok: false, error: 'HEAD changed during snapshot capture. Retry after the checkout is stable.' };
    }

    return {
      ok: true,
      sha,
      ...(headSha ? { headSha } : {}),
      treeSha,
    };
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * @param {{ cwd?: string, sha: string }} input
 */
export async function snapshotRestore(input = {}) {
  return withWorktreeMutation(resolveCwd(input.cwd), () => restoreSnapshot(input));
}

async function restoreSnapshot({ cwd, sha } = {}) {
  const repo = await requireGitRepo(cwd);
  if (!repo.ok) return repo;

  const target = typeof sha === 'string' ? sha.trim() : '';
  if (!target) {
    return { ok: false, error: 'sha is required' };
  }

  const commitParse = await git(['rev-parse', '--verify', `${target}^{commit}`], repo.cwd);
  if (commitParse.code !== 0) {
    return { ok: false, error: processError(commitParse) || `invalid snapshot sha: ${target}` };
  }
  const resolved = (commitParse.stdout ?? '').trim();

  const treeParse = await git(['show', '-s',
    '--format=%T%x00%P%x00%(trailers:key=Minnow-Index-V1,valueonly)%x00%(trailers:key=Minnow-Conflict-Index-V1,valueonly)',
    resolved], repo.cwd);
  if (treeParse.code !== 0) {
    return { ok: false, error: processError(treeParse) };
  }
  const [treeSha, parents, indexMarkers, conflictMarker] = treeParse.stdout.split('\0');
  if (conflictMarker?.trim()) {
    return { ok: false, error: 'This checkpoint records an unresolved Git conflict. Use Git to recover the conflict state.' };
  }
  const indexSha = indexMarkers?.trimEnd().split(/\r?\n/).at(-1);
  if (indexSha && (!/^[0-9a-f]{40}$/.test(indexSha) || !parents?.split(' ').includes(indexSha))) {
    return { ok: false, error: 'Invalid snapshot index parent' };
  }

  const safety = await snapshotCreate({
    cwd: repo.cwd,
    message: 'minnow undo safety',
  });
  if (!safety.ok) {
    return { ok: false, error: safety.error || 'safety snapshot failed' };
  }

  const headBefore = await git(['rev-parse', 'HEAD'], repo.cwd);
  const headBeforeSha =
    headBefore.code === 0 ? (headBefore.stdout ?? '').trim() : undefined;

  const readTree = await git(['read-tree', '--reset', '-u', treeSha], repo.cwd);
  if (readTree.code !== 0) {
    return { ok: false, error: processError(readTree), safetySha: safety.sha };
  }

  const clean = await git(['clean', '-fd'], repo.cwd);
  if (clean.code !== 0) {
    return { ok: false, error: processError(clean), safetySha: safety.sha };
  }

  // Clean while the restored untracked files are still represented in the
  // temporary staging layout. Then restore staging without touching disk again.
  // Older single-tree snapshots keep their original restore behavior.
  if (indexSha) {
    const indexRestore = await git(['read-tree', indexSha], repo.cwd);
    if (indexRestore.code !== 0) return { ok: false, error: processError(indexRestore), safetySha: safety.sha };
  }

  const headAfter = await git(['rev-parse', 'HEAD'], repo.cwd);
  const headAfterSha =
    headAfter.code === 0 ? (headAfter.stdout ?? '').trim() : undefined;
  if (headBeforeSha && headAfterSha && headBeforeSha !== headAfterSha) {
    return {
      ok: false,
      error: 'HEAD moved unexpectedly during snapshot restore',
      safetySha: safety.sha,
    };
  }

  return {
    ok: true,
    sha: resolved,
    safetySha: safety.sha,
    ...(headAfterSha ? { headSha: headAfterSha } : {}),
    treeSha,
  };
}

/**
 * @param {{ cwd?: string, fromSha: string, toSha?: string }} input
 */
export async function snapshotDiff({ cwd, fromSha, toSha } = {}) {
  const repo = await requireGitRepo(cwd);
  if (!repo.ok) return repo;

  const from = typeof fromSha === 'string' ? fromSha.trim() : '';
  if (!from) {
    return { ok: false, error: 'fromSha is required' };
  }

  const to = typeof toSha === 'string' ? toSha.trim() : '';
  const args = to
    ? ['diff', '--name-status', from, to]
    : ['diff', '--name-status', from];

  const result = await git(args, repo.cwd);
  if (result.code !== 0 && result.code !== 1) {
    return { ok: false, error: processError(result) };
  }

  const files = parseNameStatus(result.stdout ?? '');

  if (!to) {
    const others = await git(['ls-files', '--others', '--exclude-standard'], repo.cwd);
    if (others.code === 0) {
      for (const raw of String(others.stdout ?? '').split('\n')) {
        const filePath = raw.trim();
        if (!filePath) continue;
        if (!files.some((f) => f.path === filePath)) {
          files.push({ status: '?', path: filePath });
        }
      }
    }
  }

  return { ok: true, files };
}
