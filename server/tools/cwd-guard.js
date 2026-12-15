/**
 * Best-effort guard: detect and rewrite a leading absolute `cd` that escapes a worktree.
 *
 * Limitation: only the leading-`cd` form is caught.
 * Chained `... && cd /abs && ...` mid-command can still escape worktree isolation.
 */

import path from 'node:path';

/**
 * @typedef {{ command: string; redirected: boolean; originalTarget?: string }} GuardResult
 */

// `cd`, cmd's optional `/d`, then a quoted or bare target, then the separator.
const LEADING_CD = /^\s*cd\s+(?:\/d\s+(?=["']?[A-Za-z]:))?(?:"([^"]*)"|'([^']*)'|([^\s"';&|]+))[^\S\r\n]*(&&|\|\||[;&|\r\n]+)?\s*/i;

/** One comparable spelling: forward slashes, `..` collapsed, Git Bash `/c/` as `c:/`, case folded where the disk is. */
function comparable(value, onDrive) {
  let out = value.replace(/\\/g, '/');
  if (onDrive) out = out.replace(/^\/([A-Za-z])(?=\/|$)/, '$1:');
  out = path.posix.normalize(out).replace(/(.)\/+$/, '$1');
  return /^[A-Za-z]:/.test(out) || process.platform !== 'linux' ? out.toLowerCase() : out;
}

/**
 * Check whether `command` opens with an absolute `cd` that lands outside every allowed root.
 * When it does, rewrite to `cd "<first root>"` plus the rest of the command and return
 * redirected=true. When it doesn't match or the target is already inside a root, return the
 * original command unchanged with redirected=false.
 *
 * @param {string} command
 * @param {string | string[]} roots  Absolute paths. The first is where an escaping `cd` lands.
 * @returns {GuardResult}
 */
export function guardCdOutsideWorktree(command, roots) {
  const allowed = (Array.isArray(roots) ? roots : [roots]).filter(Boolean);
  const match = allowed.length ? LEADING_CD.exec(command) : null;
  const target = match ? match[1] ?? match[2] ?? match[3] ?? '' : '';
  if (!/^(?:[A-Za-z]:[\\/]|\/)/.test(target)) return { command, redirected: false };

  const inside = allowed.some((root) => {
    const onDrive = /^[A-Za-z]:/.test(root);
    const base = comparable(root, onDrive), candidate = comparable(target, onDrive);
    return candidate === base || candidate.startsWith(base.endsWith('/') ? base : `${base}/`);
  });
  if (inside) return { command, redirected: false };

  const home = `cd "${allowed[0]}"`;
  const rest = command.slice(match[0].length).trim();
  const separator = (match[4] ?? '').trim() || '&&';
  return { command: rest ? `${home} ${separator} ${rest}` : home, redirected: true, originalTarget: target };
}
