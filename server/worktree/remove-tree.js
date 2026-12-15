/**
 * Removing checkouts Minnow made, without reaching through links.
 *
 * Dependency folders in a worktree are often junctions into the live project,
 * and a `file:../api` install links one copy into another. A recursive delete
 * that followed one would empty the folder it points at.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { getWorktreesRoot } from './paths.js';

async function unlink(target) {
  // A directory junction needs rmdir on some Windows versions. Neither follows it.
  await fs.unlink(target).catch(() => fs.rmdir(target));
}

const lstat = (target) => fs.lstat(target).catch((error) => { if (error.code === 'ENOENT') return null; throw error; });

/** Throws unless `dir` is below the worktrees folder with no link on the way to it. */
async function assertManaged(dir) {
  const resolved = path.resolve(dir);
  const root = path.resolve(getWorktreesRoot());
  for (const base of new Set([root, await fs.realpath(root)])) {
    const rel = path.relative(base, resolved);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    let at = base;
    for (const part of rel.split(path.sep).slice(0, -1)) {
      at = path.join(at, part);
      if ((await lstat(at))?.isSymbolicLink()) throw new Error(`${at} is a link. Minnow will not remove anything through it.`);
    }
    return;
  }
  throw new Error('Refusing to remove a folder outside the worktrees folder.');
}

async function unlinkBelow(dir) {
  for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
    const target = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) await unlink(target);
    else if (entry.isDirectory()) await unlinkBelow(target);
  }
}

/** Remove every link below a managed checkout, leaving what they point at alone. */
export async function unlinkTreeLinks(dir) {
  await assertManaged(dir);
  const stat = await lstat(dir);
  if (stat?.isSymbolicLink()) throw new Error(`${dir} is a link. Minnow will not remove anything through it.`);
  if (stat) await unlinkBelow(dir);
}

/** Delete one managed checkout directory. Retries, because Windows tools hold files briefly. */
export async function removeCheckoutTree(dir) {
  if (!(await lstat(dir))) return;
  await unlinkTreeLinks(dir);
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
