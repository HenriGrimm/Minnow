/**
 * Code queries over every folder of a workspace.
 *
 * Each folder keeps its own index. A query runs once per folder, inside that
 * folder's scope, and the answers are merged here: the main folder keeps the
 * relative paths it always had, an added folder's are absolute so a tool can use
 * them as they are. Nothing links a call in one folder to a symbol in another.
 */

import fs from 'node:fs';
import path from 'node:path';
import { getEffectiveWorkspaceFolders, runWithToolContext } from '../../runtime/path-access.js';
import { folderForPath } from '../../workspace/folders.js';
import { findFolder, folderLabel } from '../folders.js';
import { brainWorkspaceKeyFromPath } from '../paths.js';
import { ensureIndexFreshForQuery, isReindexJobRunning } from './cascade.js';
import { getIndexProgress } from './index-progress.js';
import { ensureWarmCodeIndex, findSymbol, readSymbol, repoMap, whoCalls } from './query.js';
import { estimateTokens } from './rank.js';
import { prepareRepoMapSymbolsForInjection } from './repo-map-symbols.js';
import { codeDbPath, getCodeDb, getIndexStats } from './schema.js';

/** @typedef {import('../../workspace/folders.js').WorkspaceFolder} WorkspaceFolder */

/** Run a query against one folder's own index and files. */
const inFolder = (folder, fn) => runWithToolContext(fn, { workspaceRoot: folder.path, workspaceFolders: [] });

/** A file of `folder` as tool output names it. */
export function folderFilePath(folder, file) {
  return folder.isMain || path.isAbsolute(file) ? file : path.join(folder.path, file).replace(/\\/g, '/');
}

const inOutput = (folder, row) => (row && !folder.isMain ? { ...row, file: folderFilePath(folder, row.file) } : row);

/**
 * Split a reference that names a folder (`@api/src/a.ts`, `@api/login`, an
 * absolute path) from the part that means something inside it.
 * @param {string} ref
 * @param {WorkspaceFolder[]} folders
 * @returns {{ folder: WorkspaceFolder | null, rest: string }}
 */
export function splitFolderRef(ref, folders) {
  const raw = String(ref ?? '').trim();
  const alias = /^@([^/\\]+)(?:[/\\]+(.*))?$/.exec(raw);
  const named = alias ? findFolder(`@${alias[1]}`, folders.filter((folder) => !folder.isMain)) : null;
  if (named) return { folder: named, rest: alias[2] ?? '' };
  if (path.isAbsolute(raw)) {
    const folder = folderForPath(raw, folders);
    if (folder) return { folder, rest: path.relative(folder.path, raw).replace(/\\/g, '/') };
  }
  return { folder: null, rest: raw };
}

/**
 * Bring an added folder's index up to date, or say why it can't answer yet. The
 * first question starts its index; only one is built at a time, so adding several
 * folders doesn't start a language server for each at once.
 * @returns {Promise<'ready' | 'indexing' | 'missing'>}
 */
async function prepareAdded(folder) {
  const present = await fs.promises.stat(folder.path).then((stat) => stat.isDirectory(), () => false);
  if (!present) return 'missing';
  const repo = brainWorkspaceKeyFromPath(folder.path);
  const cold = () => !getIndexStats(getCodeDb(repo), repo).symbolCount;
  if (cold() && isReindexJobRunning()) return 'indexing';
  await ensureIndexFreshForQuery();
  return cold() && getIndexProgress(repo).indexing ? 'indexing' : 'ready';
}

/**
 * Run `fn` in each folder. The main folder behaves exactly as it does on its own
 * and its errors are the query's errors; an added folder that fails is left out.
 * @template T
 * @param {WorkspaceFolder[]} folders
 * @param {(folder: WorkspaceFolder) => Promise<T>} fn
 */
async function eachFolder(folders, fn) {
  let turn = Promise.resolve();
  const states = await Promise.all(folders.map(async (folder) => {
    if (folder.isMain) return 'ready';
    // One after the other, so each sees a job the one before it started.
    const mine = turn.then(() => inFolder(folder, () => prepareAdded(folder)));
    turn = mine.catch(() => {});
    return mine.catch((error) => {
      if (error?.name === 'AbortError') throw error;
      console.warn(`[brain] code index for ${folder.name} could not be read:`, error?.message);
      return 'missing';
    });
  }));
  const answers = await Promise.all(folders.map(async (folder, index) => {
    if (folder.isMain) return { folder, value: await inFolder(folder, () => fn(folder)) };
    if (states[index] === 'missing') return null;
    try {
      return { folder, value: await inFolder(folder, () => fn(folder)) };
    } catch (error) {
      if (error?.name === 'AbortError') throw error;
      console.warn(`[brain] code query in ${folder.name} failed:`, error?.message);
      return null;
    }
  }));
  return {
    answers: answers.filter(Boolean),
    indexing: folders.filter((_, index) => states[index] === 'indexing'),
    missing: folders.filter((_, index) => states[index] === 'missing'),
  };
}

/** One line on folders that are not fully covered yet, or ''. */
export function coverageNote({ indexing = [], missing = [] }) {
  return [
    indexing.length ? `Still indexing ${indexing.map(folderLabel).join(', ')}; use grep there for now.` : '',
    missing.length ? `Not available right now: ${missing.map(folderLabel).join(', ')}.` : '',
  ].filter(Boolean).join(' ');
}

const exactName = (row, query) => String(row.name ?? '').toLowerCase() === query.toLowerCase();

/**
 * `findSymbol` over every folder. Exact names come first, then each folder's own
 * ranking; scores from different indexes don't compare, so ties go by position.
 */
export async function findSymbolInFolders(query, limit, folders = getEffectiveWorkspaceFolders()) {
  const { folder: only, rest } = splitFolderRef(query, folders);
  const asked = rest || String(query ?? '');
  const { answers, ...coverage } = await eachFolder(only ? [only] : folders, (folder) =>
    (folder.isMain ? findSymbol(asked, limit) : findSymbol(asked, limit, { skipStalenessCheck: true, lsp: false })));
  const main = answers.find((answer) => answer.folder.isMain)?.value;
  const ranked = answers.flatMap(({ folder, value }, order) => value.matches.map((row, position) => (
    { row: inOutput(folder, row), exact: exactName(row, asked), position, order })));
  ranked.sort((a, b) => Number(b.exact) - Number(a.exact) || a.position - b.position || a.order - b.order);
  const max = Math.min(50, Math.max(1, Math.floor(limit)));
  return {
    matches: ranked.slice(0, max).map(({ row }) => row),
    indexCold: main?.indexCold ?? false,
    lspError: main?.lspError,
    error: main?.error ?? answers.find(({ value }) => value.error)?.value.error,
    note: coverageNote(coverage),
  };
}

/** How directly a reference names a symbol: its id, its name, its file, or a loose match. */
function directness(symbol, ref) {
  const qualified = String(symbol.id).slice(String(symbol.id).indexOf(':') + 1);
  if (symbol.id === ref || qualified === ref) return 0;
  if (symbol.name === ref) return 1;
  return symbol.file === ref.replace(/\\/g, '/') ? 2 : 3;
}

/** Symbols a reference resolves to, one per folder at most, the best match first. */
async function resolveInFolders(ref, query, folders) {
  const { folder: only, rest } = splitFolderRef(ref, folders);
  const asked = only ? rest : String(ref ?? '').trim();
  const { answers, ...coverage } = await eachFolder(only ? [only] : folders, (folder) =>
    query(asked, folder.isMain ? {} : { skipStalenessCheck: true }));
  const found = answers.filter(({ value }) => value.symbol)
    .map((answer) => ({ ...answer, rank: directness(answer.value.symbol, asked) }));
  const best = Math.min(...found.map(({ rank }) => rank));
  // A loose file match in one folder must not stand beside the real name in another.
  const hits = found.filter(({ rank }) => rank === best || rank <= 1).sort((a, b) => a.rank - b.rank);
  return { hits, error: answers.find(({ value }) => value.error)?.value.error, note: coverageNote(coverage) };
}

/** `whoCalls` over every folder: one entry per folder that defines the symbol. */
export async function whoCallsInFolders(ref, folders = getEffectiveWorkspaceFolders()) {
  const { hits, error, note } = await resolveInFolders(ref, whoCalls, folders);
  return {
    results: hits.map(({ folder, value }) => ({
      symbol: inOutput(folder, value.symbol),
      callers: value.callers.map((caller) => inOutput(folder, caller)),
    })),
    error, note,
  };
}

/** `readSymbol` over every folder: the best match, and where else the name is defined. */
export async function readSymbolInFolders(ref, folders = getEffectiveWorkspaceFolders()) {
  const { hits, error, note } = await resolveInFolders(ref, readSymbol, folders);
  const [first, ...others] = hits;
  if (!first) return { symbol: null, text: '', error, note, others: [] };
  return {
    symbol: inOutput(first.folder, first.value.symbol),
    text: first.value.text,
    folder: first.folder,
    others: others.map(({ folder, value }) => ({ folder, symbol: inOutput(folder, value.symbol) })),
    note,
  };
}

/**
 * The repo map of every folder inside one token budget. The main folder gets at
 * least half and whatever the others leave; they get what it leaves in turn.
 * @param {{ focus?: string, tokenBudget: number }} opts
 */
export async function repoMapInFolders(opts, folders = getEffectiveWorkspaceFolders()) {
  const { folder: only, rest } = splitFolderRef(opts.focus, folders);
  const focus = (only ? rest : opts.focus) || undefined;
  const covered = only ? [only] : folders;
  const main = covered.find((folder) => folder.isMain);
  const warm = main ? await inFolder(main, () => ensureWarmCodeIndex()) : null;

  // Every folder rendered as if it had the whole budget; what is kept depends on the rest.
  const { answers, ...coverage } = await eachFolder(covered, async (folder) => {
    if (folder.isMain && !warm.symbolCount) return null;
    if (!folder.isMain) {
      const repo = brainWorkspaceKeyFromPath(folder.path);
      if (!getIndexStats(getCodeDb(repo), repo).symbolCount) return null;
    }
    const map = await repoMap({ focus, tokenBudget: opts.tokenBudget, skipStalenessCheck: !folder.isMain });
    return mapSections(map, folder);
  });
  const parts = answers.filter(({ value }) => value?.sections.length);
  const title = opts.focus ? `# Repo map (focus: ${opts.focus})` : '# Repo map';
  const shares = splitBudget(
    parts.map(({ value }) => value.tokens),
    parts.map(({ folder }) => (folder.isMain ? 1 : 0)),
    opts.tokenBudget - estimateTokens(title),
  );
  const text = parts.map(({ value }, index) => fitSections(value, shares[index])).filter(Boolean);
  return {
    text: [title, ...text].join('\n'),
    empty: !text.length,
    focus,
    mainCold: warm && !warm.symbolCount ? (warm.warming ? 'warming' : 'cold') : null,
    note: coverageNote(coverage),
  };
}

/** The rendered map as file blocks, so a smaller share can keep whole lines of it. */
function mapSections(map, folder) {
  const sections = [];
  for (const entry of map.entries) {
    if (entry.type === 'file') sections.push({ header: `\n## ${folderFilePath(folder, entry.file)}`, lines: [] });
    else if (entry.type === 'symbol') sections.at(-1).lines.push(entry.text);
  }
  const tokens = sections.reduce((sum, section) =>
    sum + estimateTokens(section.header) + section.lines.reduce((total, line) => total + estimateTokens(line), 0), 0);
  return { sections, tokens, truncated: map.truncated };
}

/** Share `budget` between needs: half of it is kept for the one marked main, spare goes to whoever is short. */
export function splitBudget(needs, main, budget) {
  const others = main.filter((flag) => !flag).length;
  const shares = needs.map((need, index) => Math.min(need,
    main[index] ? (others ? budget / 2 : budget) : (others < needs.length ? budget / 2 : budget) / Math.max(1, others)));
  for (let round = 0; round < needs.length; round += 1) {
    const spare = budget - shares.reduce((sum, share) => sum + share, 0);
    const short = needs.map((need, index) => index).filter((index) => needs[index] > shares[index]);
    if (spare < 1 || !short.length) break;
    for (const index of short) shares[index] = Math.min(needs[index], shares[index] + spare / short.length);
  }
  return shares.map(Math.floor);
}

function fitSections({ sections, truncated }, share) {
  const lines = [];
  let used = 0;
  for (const { header, lines: rows } of sections) {
    const headerTokens = estimateTokens(header);
    if (used + headerTokens + estimateTokens(rows[0] ?? '') > share) { truncated = true; break; }
    lines.push(header);
    used += headerTokens;
    for (const row of rows) {
      if (used + estimateTokens(row) > share) { truncated = true; break; }
      lines.push(row);
      used += estimateTokens(row);
    }
    if (truncated && used >= share - 1) break;
  }
  if (lines.length && truncated) lines.push('- … (truncated to token budget)');
  return lines.join('\n');
}

/**
 * Ranked symbols of the added folders for the per-send code map, from indexes that
 * already exist. A send never waits for, or starts, an index.
 * @param {number} limit
 */
export async function addedFolderSymbols(limit) {
  const out = [];
  for (const folder of getEffectiveWorkspaceFolders()) {
    if (folder.isMain) continue;
    try {
      const repo = brainWorkspaceKeyFromPath(folder.path);
      if (!fs.existsSync(codeDbPath(repo))) continue;
      const rows = getCodeDb(repo).prepare(
        `SELECT id, file, signature, kind, pagerank, usage_count, line_start FROM symbols
         WHERE repo = ? ORDER BY pagerank DESC, usage_count DESC, file, line_start LIMIT ?`,
      ).all(repo, limit);
      for (const symbol of prepareRepoMapSymbolsForInjection(rows)) {
        out.push({ ...symbol, relFile: symbol.file, file: folderFilePath(folder, symbol.file) });
      }
    } catch (error) {
      console.warn(`[brain] code map of ${folder.name} could not be read:`, error?.message);
    }
  }
  return out;
}
