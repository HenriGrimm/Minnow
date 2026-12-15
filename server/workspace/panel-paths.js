/**
 * Paths inside saved panel state (`workspace.filePanelByPath`): open tabs, the
 * tree's open folders, previews and recent files.
 *
 * A file in the main folder is stored by its relative path, one in an added
 * folder by its absolute path with forward slashes (src/state/workspace-folders.ts).
 * So a folder that moves changes the absolute ones, and swapping the main folder
 * changes both kinds.
 */

import path from 'node:path';
import { checkoutKey } from '../chats/checkout-identity.js';
import { inside, rebasePath } from './folder-rebind.js';

const slashed = value => value.split(path.sep).join('/');
const folderKey = folder => slashed(path.resolve(folder)).replace(/\/+$/, '');
/** Attachments open under this prefix, which no folder really has. */
const isVirtual = value => value.startsWith('.minnow/attachments/');

/**
 * Apply `file` to every path of one panel row. It returns null for a path that
 * can't be named any more; that tab, selection or preview is then dropped.
 */
function mapPanel(row, file, recentFiles) {
  if (!row || typeof row !== 'object') return row;
  const one = value => (typeof value === 'string' && value.trim() ? file(value) : value);
  const many = list => (Array.isArray(list) ? [...new Set(list.map(one).filter(Boolean))] : list);
  const source = value => {
    if (value?.kind !== 'workspace' || value.workspaceRoot) return value;
    const mapped = one(value.path);
    return mapped ? { ...value, path: mapped } : null;
  };
  const next = { ...row };
  const set = (target, field, map) => { if (Object.hasOwn(target, field)) target[field] = map(target[field]); };
  set(next, 'expandedDirs', many);
  set(next, 'selectedPath', one);
  set(next, 'openViewerTabs', many);
  set(next, 'activeViewerTab', one);
  set(next, 'previewSource', source);
  set(next, 'previewTabs', tabs => (Array.isArray(tabs) ? tabs.map(tab => (tab?.source ? { ...tab, source: source(tab.source) } : tab)) : tabs));
  set(next, 'recentViewerFilesByWorkspace', recentFiles);
  set(next, 'rightPaneSplit', value => {
    if (!value || typeof value !== 'object') return value;
    const split = { ...value };
    for (const slot of ['primary', 'secondary']) {
      if (split[slot]?.kind === 'viewer') split[slot] = { ...split[slot], tabPath: one(split[slot].tabPath) ?? null };
      const tabs = split[`${slot}Tabs`];
      if (tabs && typeof tabs === 'object') {
        split[`${slot}Tabs`] = { ...tabs, viewerPaths: many(tabs.viewerPaths), activeViewerPath: one(tabs.activeViewerPath) ?? null };
      }
    }
    return split;
  });
  return next;
}

const mapEntries = (entries, file) => (Array.isArray(entries)
  ? entries.flatMap(entry => {
    const mapped = typeof entry?.path === 'string' && entry.path.trim() ? file(entry.path) : null;
    return mapped ? [{ ...entry, path: mapped }] : [];
  }) : entries);

/** The row after a folder moved. Only absolute paths into that folder change. */
export function rebasePanel(row, move) {
  const file = value => {
    const moved = rebasePath(move, value);
    return moved === value ? value : slashed(moved);
  };
  return mapPanel(row, file, recent => (!recent || typeof recent !== 'object' ? recent
    : Object.fromEntries(Object.entries(recent).map(([root, entries]) => [file(root), mapEntries(entries, file)]))));
}

/** The row after `to`, an added folder, became the main folder in place of `from`. */
export function swapPanel(row, { source: from, destination: to }) {
  if (!row || typeof row !== 'object') return row;
  const file = value => {
    if (isVirtual(value)) return null;
    if (path.isAbsolute(value)) return inside(to, value) ? slashed(path.relative(to, value)) || '.' : slashed(value);
    const absolute = path.resolve(from, value);
    return inside(from, absolute) ? folderKey(absolute) : null;
  };
  const same = (a, b) => path.isAbsolute(a) && checkoutKey(a) === checkoutKey(b);
  const next = mapPanel(row, file, recent => {
    if (!recent || typeof recent !== 'object') return recent;
    const old = Object.entries(recent).find(([root]) => same(root, from));
    return Object.fromEntries([...Object.entries(recent).filter(([root]) => !same(root, from) && !(old && same(root, to))),
      ...(old ? [[slashed(to), mapEntries(old[1], file)]] : [])]);
  });
  if (next.treeRoot) next.treeRoot = '.';
  // The tree keeps the main folder open unless told otherwise, and added ones closed.
  const open = Array.isArray(row.expandedDirs) ? row.expandedDirs.filter(dir => typeof dir === 'string') : [];
  next.mainFolderCollapsed = !open.some(dir => same(dir, to));
  next.expandedDirs = (next.expandedDirs ?? []).filter(dir => dir !== '.' && !same(dir, from));
  if (!row.mainFolderCollapsed) next.expandedDirs.push(folderKey(from));
  return next;
}
