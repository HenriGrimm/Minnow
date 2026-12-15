/**
 * Agent-facing Brain code-index tools — repo map, symbol search, call graph, read def.
 *
 * Output format is a token budget, not a style choice: these results land in an
 * agent's context, so every line drops what the agent can already derive (the
 * repo prefix on an id, the file path repeated per caller, a signature that
 * restates the name) and keeps what it cannot (path, line, kind).
 *
 * A workspace with added folders is searched folder by folder and merged
 * (`brain/code/folders.js`) within the same limits.
 */

import {
  ensureWarmCodeIndex,
  explainSymbol,
  findSymbol,
  loadBrainCodeConfig,
  readSymbol,
  repoMap,
  whoCalls,
} from '../brain/code/query.js';
import { clampRepoMapTokenBudget, REPO_MAP_TOOL_DEFAULT_TOKEN_BUDGET } from '../brain/code/config.js';
import {
  findSymbolInFolders,
  readSymbolInFolders,
  repoMapInFolders,
  whoCallsInFolders,
} from '../brain/code/folders.js';
import { folderLabel, resolveFolderProjects } from '../brain/folders.js';
import { memoryScopeOfPath } from '../brain/memory/scope.js';
import { getEffectiveWorkspaceFolders, runWithToolContext } from '../runtime/path-access.js';

/** Callers listed in full before `who_calls` summarizes the tail. */
const WHO_CALLS_MAX = 60;

async function ensureCodeEnabled() {
  const code = await loadBrainCodeConfig();
  if (!code.enabled) {
    return 'Error: Brain code index is disabled in Settings → Brain → Code.';
  }
  return null;
}

const hasSeveralFolders = () => getEffectiveWorkspaceFolders().length > 1;

/** Add a note on folders that could not be searched, if there is one. */
const withNote = (text, note) => (note ? `${text}\n\n${note}` : text);

/** Strip the `repo:` prefix from a symbol id — constant across every row. */
function shortSymbolId(id) {
  const raw = String(id ?? '');
  const colon = raw.indexOf(':');
  return colon >= 0 ? raw.slice(colon + 1) : raw;
}

/**
 * Token-budgeted signature map of the indexed repo.
 * @param {Record<string, unknown>} args
 */
export async function toolRepoMap(args) {
  const disabled = await ensureCodeEnabled();
  if (disabled) return disabled;

  if (hasSeveralFolders()) return repoMapOfFolders(args);

  const warm = await ensureWarmCodeIndex();
  if (!warm.symbolCount) {
    if (warm.warming) {
      return 'Code index is cold; indexing just started in the background (this takes a few minutes on a large repo). Use `grep` for now and retry repo_map later.';
    }
    return 'Code index is cold. Reindex failed or workspace has no indexable files. Use `grep` as fallback.';
  }

  const map = await repoMap({
    focus: args?.focus != null ? String(args.focus) : undefined,
    tokenBudget: await repoMapToolBudget(args),
  });
  return map.text;
}

/** Tokens one `repo_map` call may spend, however many folders it covers. */
async function repoMapToolBudget(args) {
  const code = await loadBrainCodeConfig();
  const requested =
    typeof args?.token_budget === 'number'
      ? args.token_budget
      : typeof args?.tokenBudget === 'number'
        ? args.tokenBudget
        : undefined;

  return requested ?? Math.min(code.repoMapTokenBudget, REPO_MAP_TOOL_DEFAULT_TOKEN_BUDGET);
}

async function repoMapOfFolders(args) {
  const map = await repoMapInFolders({
    focus: args?.focus != null ? String(args.focus).trim() || undefined : undefined,
    tokenBudget: clampRepoMapTokenBudget(await repoMapToolBudget(args)),
  });
  const cold = map.mainCold === 'warming'
    ? 'The main folder\'s index is cold; indexing just started in the background. Use `grep` there for now and retry later.'
    : map.mainCold ? 'The main folder has no code index. Use `grep` there.' : '';
  const text = map.empty
    ? map.focus ? `${map.text}\n\n(no symbols matched focus — try grep or a broader term)` : 'No indexed symbols yet.'
    : map.text;
  return withNote(text, [cold, map.note].filter(Boolean).join(' '));
}

/**
 * Find a symbol definition by name (SQLite index; LSP when cold).
 * @param {Record<string, unknown>} args
 */
export async function toolFindSymbol(args) {
  const disabled = await ensureCodeEnabled();
  if (disabled) return disabled;

  const query = String(args?.query ?? args?.symbol ?? '').trim();
  if (!query) return 'Error: query is required.';

  const limit = typeof args?.limit === 'number' ? args.limit : 10;
  const { matches, indexCold, lspError, error, note = '' } = hasSeveralFolders()
    ? await findSymbolInFolders(query, limit)
    : await findSymbol(query, limit);
  if (error) return `Error: ${error}`;
  if (!matches.length) {
    if (note) return `No symbols matched "${query}" in the folders that are indexed. ${note}`;
    if (indexCold && lspError) {
      return `Code index is cold and LSP is unavailable (${lspError}). Run repo_map to build the index, or use grep.`;
    }
    if (indexCold) {
      return 'Code index is cold. Run repo_map first, then retry, or use grep.';
    }
    // Deliberately does not suggest a file path: find_symbol matches symbol
    // names, so a path query returns every symbol whose text mentions it.
    return `No symbols matched "${query}". Try the exact name, or repo_map with focus:"<file or feature>" to see what a file defines, or grep for a raw string.`;
  }

  const lines = matches.map((m) => {
    const name = shortSymbolId(m.id);
    const sig = String(m.signature ?? '').trim();
    const body = sig && sig !== name ? sig : `${m.kind} ${m.name}`;
    return `${m.file}:${m.line_start} ${body}`;
  });
  return withNote([`${matches.length} match(es) for "${query}":`, ...lines].join('\n'), note);
}

/**
 * List incoming call edges (exact graph, not string search).
 * @param {Record<string, unknown>} args
 */
export async function toolWhoCalls(args) {
  const disabled = await ensureCodeEnabled();
  if (disabled) return disabled;

  const symbol = String(args?.symbol ?? '').trim();
  if (!symbol) return 'Error: symbol is required (id or name).';

  if (hasSeveralFolders()) {
    const { results, error, note } = await whoCallsInFolders(symbol);
    if (!results.length) return withNote(error ?? notFound(symbol), note);
    // The same name in two folders is two symbols: each keeps its own callers.
    let left = WHO_CALLS_MAX;
    const parts = results.map(({ symbol: row, callers }) => {
      const part = callersText(row, callers, Math.max(left, 1), results.length > 1);
      left -= callers.length;
      return part;
    });
    return withNote(parts.join('\n\n'), note);
  }

  const { symbol: row, callers, error } = await whoCalls(symbol);
  if (!row) return error ?? notFound(symbol);
  return callersText(row, callers);
}

const notFound = (symbol) =>
  `Not found: "${symbol}". Pass a bare symbol name, a qualified name from find_symbol, or a file path.`;

/** One symbol's callers, the first `max` of them in full. */
function callersText(row, callers, max = WHO_CALLS_MAX, located = false) {
  if (!callers.length) {
    return `No indexed callers of ${shortSymbolId(row.id)} (${row.file}:${row.line_start}). Use grep if the index is stale.`;
  }

  // Group by file: on a high-fan-in symbol — the case who_calls exists for —
  // repeating the path on every row is most of the result.
  const byFile = new Map();
  for (const c of callers.slice(0, max)) {
    const list = byFile.get(c.file) ?? [];
    list.push(c);
    byFile.set(c.file, list);
  }

  const at = located ? ` (${row.file}:${row.line_start})` : '';
  const lines = [`${callers.length} caller(s) of ${shortSymbolId(row.id)}${at}:`];
  for (const [file, list] of byFile) {
    lines.push(file);
    for (const c of list) {
      lines.push(`  ${c.line} ${shortSymbolId(c.symbolId)}`);
    }
  }
  if (callers.length > max) {
    lines.push(
      `… ${callers.length - max} more not listed — grep the name to enumerate the rest.`,
    );
  }
  return lines.join('\n');
}

/**
 * Read the current source span for a symbol (fresh from disk).
 * @param {Record<string, unknown>} args
 */
export async function toolReadSymbol(args) {
  const disabled = await ensureCodeEnabled();
  if (disabled) return disabled;

  const symbol = String(args?.symbol ?? '').trim();
  if (!symbol) return 'Error: symbol is required (id or name).';

  const { symbol: row, text, error, folder, others = [], note = '' } = hasSeveralFolders()
    ? await readSymbolInFolders(symbol)
    : await readSymbol(symbol);
  if (!row) return withNote(error ?? notFound(symbol), note);

  const header = `${row.file}:${row.line_start}-${row.line_end}  ${row.signature}`;

  // The wiki-anchor bridge used to be its own tool. Nothing anchors symbols in
  // most workspaces, so as a tool it was a schema every agent paid for and a
  // "no pages anchor this" answer every time. Here it costs nothing when the
  // wiki is silent and arrives unasked when it is not.
  let anchors = '';
  try {
    // An added folder's anchors are in its own index.
    const { pages } = folder && !folder.isMain
      ? await runWithToolContext(() => explainSymbol(row.id), { workspaceRoot: folder.path, workspaceFolders: [] })
      : await explainSymbol(row.id);
    // Only memories the agent may read: this workspace's and the user's.
    const projects = pages?.length ? await resolveFolderProjects() : [];
    const visible = (pages ?? []).filter((p) => {
      const scope = memoryScopeOfPath(p.path);
      return scope && (scope.scope === 'user' || projects.some((project) => project.key === scope.projectKey));
    });
    if (visible.length) {
      const titles = visible
        .slice(0, 3)
        .map((p) => `${p.title} (id: ${p.pageId})${p.status === 'stale' ? ' (stale)' : ''}`);
      anchors = `\nExplained in memory: ${titles.join(', ')} — memory_read for the design intent.`;
    }
  } catch {
    // An anchor lookup must never fail a source read.
  }

  // `@folder/name` reads the other one; the name alone always means this one.
  const elsewhere = others.map(({ folder: at, symbol: other }) =>
    `\nAlso defined at ${other.file}:${other.line_start}${at.isMain ? '' : ` (${folderLabel(at)}/${shortSymbolId(other.id)})`}`).join('');
  return withNote(`${header}${anchors}${elsewhere}\n\n${text}`, note);
}
