/**
 * Go to file (Mod+P): workspace files in the command palette's Files tab.
 * Fuzzy match on the name first, then the path; recent files first; a
 * trailing `:line` or `:line:column` opens the file at that line.
 */
import type { Command } from './command-registry';
import type { DynamicPaletteSource } from './command-palette';

export interface QuickOpenQuery {
  text: string;
  line?: number;
  column?: number;
}

/** `src/app.ts:42:7` → text, line 42, column 7. A bare `:42` targets the open file. */
export function parseQuickOpenQuery(raw: string): QuickOpenQuery {
  const match = /^(.*?)(?::(\d+))(?::(\d+))?\s*$/.exec(raw.trim());
  if (!match) return { text: raw.trim() };
  const line = Number(match[2]);
  const column = match[3] ? Number(match[3]) : undefined;
  return { text: match[1].trim(), line: line > 0 ? line : undefined, column };
}

function subsequenceGaps(text: string, needle: string): number {
  let cursor = 0;
  let gaps = 0;
  for (const char of needle) {
    const found = text.indexOf(char, cursor);
    if (found < 0) return -1;
    gaps += found - cursor;
    cursor = found + 1;
  }
  return gaps;
}

/** Lower is better; Infinity means no match. Each word must match the name or the path. */
export function scoreFilePath(path: string, query: string): number {
  const lower = path.toLowerCase().replace(/\\/g, '/');
  const slash = lower.lastIndexOf('/');
  const name = lower.slice(slash + 1);
  let total = 0;
  for (const word of query.toLowerCase().replace(/\\/g, '/').split(/\s+/).filter(Boolean)) {
    let best = Number.POSITIVE_INFINITY;
    if (!word.includes('/')) {
      const at = name.indexOf(word);
      if (at === 0) best = word.length === name.length ? 0 : 1;
      else if (at > 0) best = 10 + at;
      else {
        const gaps = subsequenceGaps(name, word);
        if (gaps >= 0) best = 100 + gaps;
      }
    }
    if (best > 100) {
      const at = lower.indexOf(word);
      if (at >= 0) best = Math.min(best, 300 + at);
      else {
        const gaps = subsequenceGaps(lower, word);
        if (gaps >= 0) best = Math.min(best, 600 + gaps);
      }
    }
    if (!Number.isFinite(best)) return best;
    total += best;
  }
  return total;
}

/** Best matches first; a recent file wins a tie-sized margin, then shorter paths. */
export function rankFilePaths(paths: readonly string[], query: string, recent: readonly string[] = [], limit = 50): string[] {
  const text = query.trim();
  const recentRank = new Map(recent.map((path, index) => [path, index]));
  if (!text) {
    const known = new Set(paths);
    const fromRecent = recent.filter((path) => known.size === 0 || known.has(path));
    const rest = fromRecent.length ? [] : [...paths].sort((a, b) => a.split('/').length - b.split('/').length || a.localeCompare(b));
    return [...fromRecent, ...rest].slice(0, limit);
  }
  const scored: Array<{ path: string; score: number }> = [];
  for (const path of paths) {
    let score = scoreFilePath(path, text);
    if (!Number.isFinite(score)) continue;
    const rank = recentRank.get(path);
    if (rank !== undefined) score -= Math.max(1, 8 - rank);
    scored.push({ path, score });
  }
  scored.sort((a, b) => a.score - b.score || a.path.length - b.path.length || a.path.localeCompare(b.path));
  return scored.slice(0, limit).map((entry) => entry.path);
}

function splitPath(path: string): { name: string; folder: string } {
  const slash = path.lastIndexOf('/');
  return slash < 0 ? { name: path, folder: '' } : { name: path.slice(slash + 1), folder: path.slice(0, slash) };
}

export interface QuickOpenDeps {
  loadIndex: (signal: AbortSignal) => Promise<string[] | { error: string }>;
  recent: () => string[];
  activePath: () => string | null;
  open: (path: string, line?: number) => void | Promise<void>;
  /** Changes when the workspace changes, so the index reloads. */
  indexKey: () => string;
}

/** The palette source; the index loads on first open and refreshes when the palette reopens. */
export function createQuickOpenSource(deps: QuickOpenDeps): DynamicPaletteSource {
  let paths: string[] = [];
  let loadedKey: string | null = null;
  let loading: AbortController | null = null;
  let error: string | null = null;

  const toCommand = (path: string, line: number | undefined, recent: boolean): Command => {
    const { name, folder } = splitPath(path);
    return {
      id: `file:${path}`,
      file: { path, root: loadedKey ?? deps.indexKey() },
      title: line ? `${name}:${line}` : name,
      detail: folder || undefined,
      group: recent ? 'Recently opened' : 'Files',
      category: 'Files',
      run: () => deps.open(path, line),
    };
  };

  return {
    category: 'Files',
    placeholder: 'Go to file. Type > for commands, :line to jump',
    prepare(refresh) {
      const key = deps.indexKey();
      if (loading && loadedKey === key) return;
      loading?.abort();
      const controller = new AbortController();
      loading = controller;
      if (loadedKey !== key) paths = [];
      loadedKey = key;
      error = null;
      void deps.loadIndex(controller.signal).then((result) => {
        if (loading !== controller) return;
        loading = null;
        if (Array.isArray(result)) paths = result;
        else error = result.error;
        refresh();
      }, () => {
        if (loading === controller) loading = null;
      });
    },
    pending() {
      if (error) return error;
      return loading && !paths.length ? 'Loading files…' : null;
    },
    results(query) {
      const parsed = parseQuickOpenQuery(query);
      if (!parsed.text && parsed.line) {
        const active = deps.activePath();
        return active ? [{ ...toCommand(active, parsed.line, false), group: 'Open file' }] : [];
      }
      const recent = deps.recent();
      const recentSet = new Set(recent);
      return rankFilePaths(paths, parsed.text, recent)
        .map((path) => toCommand(path, parsed.line, !parsed.text && recentSet.has(path)));
    },
  };
}
