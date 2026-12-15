import fs from 'node:fs/promises';
import path from 'node:path';
import { parsePatch, patchText } from '../../src/lib/apply-patch.mjs';
import { getEffectiveWorkspaceRoot, resolveSafePath, workspaceFolderOf } from '../runtime/path-access.js';
import { codeChangeFromDiff, MAX_CODE_CHANGE_DIFF_LINES } from './line-diff-stats.js';
import { withFileWriteLocks } from '../workspace/file-write-lock.js';
import { replaceUserFile } from '../workspace/replace-user-file.js';
import { decodeUtf8Strict } from '../../src/lib/text-encoding.mjs';

// Refuse symlink traversal even when a lexical path is inside the workspace.
async function checkPath(target) {
  const workspace = path.resolve(workspaceFolderOf(target)?.path ?? getEffectiveWorkspaceRoot());
  for (let current = target; ; current = path.dirname(current)) {
    // The workspace was already resolved and admitted. Ancestor aliases such
    // as macOS /var do not constitute symlink traversal within that checkout.
    if (path.relative(workspace, current) === '') break;
    try {
      if ((await fs.lstat(current)).isSymbolicLink()) throw new Error(`Patch path traverses a symbolic link: ${current}`);
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (path.dirname(current) === current) break;
  }
}

export async function toolApplyPatch(args) {
  const files = parsePatch(args.patch);
  const paths = files.flatMap(file => file.move ? [file.path, file.move] : [file.path]);
  return withFileWriteLocks(paths.map(name => resolveSafePath(name, { write: true })), () => applyLockedPatch(files));
}

async function applyLockedPatch(files) {
  const plans = [], targets = new Set();
  // Validate every path and every hunk before changing any file.
  for (const file of files) {
    const source = resolveSafePath(file.path, { write: true });
    const destination = file.move ? resolveSafePath(file.move, { write: true }) : source;
    // Repeated Update sections apply to the staged result, not stale disk text.
    // Colliding adds/deletes/moves remain errors; all validation still precedes IO.
    const prior = plans.find(p => p.source === source && p.destination === source);
    if (file.kind === 'Update' && !file.move && prior && prior.after !== null) {
      prior.after = patchText(prior.after, file.hunks, file.path);
      continue;
    }
    for (const target of new Set([source, destination])) {
      const key = process.platform === 'win32' ? target.toLowerCase() : target;
      if (targets.has(key)) throw new Error(`Repeated patch target: ${target}`);
      targets.add(key);
      await checkPath(target);
    }
    let before = null, binary = false;
    try {
      const bytes = await fs.readFile(source);
      const decoded = decodeUtf8Strict(bytes);
      if (decoded.ok) before = decoded.text;
      else {
        // A non-UTF-8 file can be deleted whole (rollback restores its bytes) but never patched.
        if (file.kind !== 'Delete') {
          throw new Error(decoded.encoding === 'binary'
            ? `Cannot patch binary file: ${file.path}`
            : `Cannot patch ${file.path}: it is ${decoded.label}, not UTF-8, and patching would damage it`);
        }
        binary = true;
        before = bytes;
      }
    }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (file.kind === 'Add' ? before !== null : before === null) throw new Error(`Cannot ${file.kind} ${file.path}: ${before === null ? 'file missing' : 'already exists'}`);
    if (destination !== source) {
      try { await fs.lstat(destination); throw new Error(`Move destination already exists: ${file.move}`); }
      catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    const after = file.kind === 'Delete' ? null : file.kind === 'Add' ? file.content : patchText(before, file.hunks, file.path);
    const mode = before === null ? undefined : (await fs.stat(source)).mode;
    plans.push({ file, source, destination, before, after, mode, binary, wrote: false, removed: false });
  }
  const applied = [];
  try {
    for (const plan of plans) {
      applied.push(plan);
      if (plan.after !== null) {
        await fs.mkdir(path.dirname(plan.destination), { recursive: true });
        if (plan.before === null || plan.destination !== plan.source) {
          const handle = await fs.open(plan.destination, 'wx', plan.mode);
          plan.wrote = true;
          try { await handle.writeFile(plan.after); } finally { await handle.close(); }
        } else {
          plan.wrote = true;
          await replaceUserFile(plan.destination, plan.after);
        }
      }
      if (plan.after === null || plan.destination !== plan.source) {
        await fs.unlink(plan.source);
        plan.removed = true;
      }
    }
  } catch (error) {
    const failures = [];
    for (const plan of applied.reverse()) {
      try {
        if (plan.before !== null && (plan.removed || (plan.wrote && plan.destination === plan.source))) {
          await replaceUserFile(plan.source, plan.before, { mode: plan.mode });
        } else if (plan.before === null && plan.wrote) await fs.rm(plan.source, { force: true });
        if (plan.destination !== plan.source && plan.wrote) await fs.rm(plan.destination, { force: true });
      } catch (rollback) { failures.push(rollback.message); }
    }
    throw new Error(`${error.message}${failures.length ? `; rollback errors: ${failures.join('; ')}` : ''}`);
  }
  const stats = plans.filter(p => !p.binary).flatMap(p => {
    const change = codeChangeFromDiff(p.before ?? '', p.after ?? '', p.file.move ?? p.file.path);
    if (!change) return [];
    return [{ ...change, status: p.before === null ? 'added' : p.after === null ? 'deleted' : 'modified' }];
  });
  let budget = MAX_CODE_CHANGE_DIFF_LINES;
  for (const file of stats) {
    file.diffTruncated ||= file.diffLines.length > budget;
    file.diffLines = file.diffLines.slice(0, budget);
    budget -= file.diffLines.length;
  }
  return {
    result: `Applied patch:\n${plans.map(p => `${p.file.kind}: ${p.file.path}${p.file.move ? ` -> ${p.file.move}` : ''}`).join('\n')}`,
    codeChange: {
      source: 'file-tool', paths: [...new Set(files.flatMap(f => f.move ? [f.path, f.move] : [f.path]))],
      additions: stats.reduce((n, s) => n + s.additions, 0),
      deletions: stats.reduce((n, s) => n + s.deletions, 0),
      files: stats,
    },
  };
}
