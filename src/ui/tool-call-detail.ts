/**
 * The opened half of a tool call. Every tool gets a view made for reading: a
 * command shows its terminal, a search its matches, a page its text. Nothing
 * here shows raw JSON, and nothing scrolls inside the chat.
 */
import { highlightCodeElement } from '../markdown/highlighter';
import { expandGitmojiShortcodes } from '../lib/gitmoji-shortcodes.mjs';
import { describeWorkspacePath } from '../state/workspace-folders';
import type { CodeChangeDiffLine, CodeChangeStats } from '../types';
import { createIcon, type IconName } from './icon';
import { copyTextToClipboard } from './terminal-copy-shortcut';
import { showToast } from './toast';
import { buildToolArgFields } from './tool-call-presentation';
import { parsePatchLines, type PatchLine, type ToolView } from './tool-call-view';

/** Opens a file from inside a view; `line` is 1-based. */
export type OpenToolFile = (from: HTMLElement, path: string, line?: number, menu?: MouseEvent) => void;

const CODE_LINES = 14;
const OUTPUT_LINES = 12;
const DIFF_ROWS = 24;
const LIST_ROWS = 24;
const MATCH_ROWS = 14;
const DATA_ROWS = 10;
/** Past this a transcript row stops being a reasonable place to read from. */
const MAX_LINES = 2000;
/** Unchanged lines kept around each edit. */
const DIFF_CONTEXT = 2;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className: string,
  content?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  if (content != null) node.textContent = content;
  return node;
}

function count(n: number, noun: string): string {
  return `${n.toLocaleString()} ${noun}${n === 1 ? '' : noun.endsWith('ch') ? 'es' : 's'}`;
}

/** "Show 24 more lines", in place. */
function moreButton(label: string, onToggle: (open: boolean) => void): HTMLButtonElement {
  const button = el('button', 'tool-view-more', label);
  button.type = 'button';
  button.setAttribute('aria-expanded', 'false');
  button.addEventListener('click', () => {
    const open = button.getAttribute('aria-expanded') !== 'true';
    button.setAttribute('aria-expanded', String(open));
    button.textContent = open ? 'Show less' : label;
    onToggle(open);
  });
  return button;
}

/** Hide rows past `limit` behind one button. */
function clipRows(
  rows: HTMLElement[],
  limit: number,
  noun: string,
  counts: (row: HTMLElement) => boolean = () => true,
): HTMLButtonElement | null {
  // A button that reveals one or two rows costs as much space as the rows.
  if (rows.length <= limit + 2) return null;
  const rest = rows.slice(limit);
  const set = (open: boolean): void => rest.forEach((row) => { row.hidden = !open; });
  set(false);
  return moreButton(`Show ${count(rest.filter(counts).length, `more ${noun}`)}`, set);
}

// ── Code and output ─────────────────────────────────────────────────────────

/** File extensions the shared highlighter knows by another name. */
const LANGUAGE: Record<string, string> = {
  mts: 'typescript', cts: 'typescript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  py: 'python', rb: 'ruby', rs: 'rust', kt: 'kotlin', sh: 'bash', zsh: 'bash', yml: 'yaml',
  html: 'xml', svg: 'xml', vue: 'xml', toml: 'ini', h: 'c', hpp: 'cpp', ps1: 'powershell',
};
const PLAIN = new Set(['txt', 'log', 'csv', 'tsv', 'lock', 'pdf', 'docx', 'xlsx']);

function languageFor(path: string | undefined): string {
  const ext = /\.([a-z0-9]+)$/i.exec(path ?? '')?.[1]?.toLowerCase();
  return !ext || PLAIN.has(ext) ? 'plaintext' : LANGUAGE[ext] ?? ext;
}

/** Highlight only once the reader opens the call. Colour never changes its height. */
function highlightWhenOpen(code: HTMLElement): void {
  const details = code.closest<HTMLDetailsElement>('details.tool-call-details');
  if (!details || details.open) {
    void highlightCodeElement(code);
    return;
  }
  details.addEventListener('toggle', () => { if (code.isConnected) void highlightCodeElement(code); }, { once: true });
}

export function codeBlock(source: string, options: { path?: string; start?: number; numbers?: boolean } = {}): HTMLElement {
  const root = el('div', 'tool-code');
  const lines = source.split('\n').slice(0, MAX_LINES);
  const start = options.start ?? 1;
  const long = lines.length > CODE_LINES + 2;
  const scroll = el('div', 'tool-code__scroll');
  root.append(scroll);
  const paint = (all: boolean): void => {
    const shown = all ? lines : lines.slice(0, CODE_LINES);
    const pre = el('pre', 'tool-code__text');
    const code = el('code', `language-${languageFor(options.path)}`, shown.join('\n'));
    pre.append(code);
    if (options.numbers === false) {
      scroll.replaceChildren(pre);
    } else {
      const gutter = el('div', 'tool-code__gutter', shown.map((_, i) => String(start + i)).join('\n'));
      gutter.setAttribute('aria-hidden', 'true');
      scroll.replaceChildren(gutter, pre);
    }
    // The row is still being assembled on the first paint.
    queueMicrotask(() => highlightWhenOpen(code));
  };
  paint(!long);
  if (long) root.append(moreButton(`Show ${count(lines.length - CODE_LINES, 'more line')}`, paint));
  return root;
}

/** A command, then the end of what it printed: the result is on the last lines. */
export function terminalBlock(view: { command?: string; output?: string; errors?: string; running?: boolean }): HTMLElement {
  const root = el('div', 'tool-code tool-term');
  if (view.command) {
    const command = el('div', 'tool-term__command');
    const prompt = el('span', 'tool-term__prompt', '$');
    prompt.setAttribute('aria-hidden', 'true');
    command.append(prompt, el('code', 'tool-term__input', view.command));
    root.append(command);
  }
  const sections: [string, string][] = [];
  if (view.output) sections.push(['tool-term__output', view.output]);
  if (view.errors) sections.push(['tool-term__output tool-term__output--error', view.errors]);
  for (const [className, source] of sections) {
    const lines = source.split('\n').slice(-MAX_LINES);
    const output = el('pre', className);
    const long = lines.length > OUTPUT_LINES + 2;
    const paint = (all: boolean): void => { output.textContent = (all ? lines : lines.slice(-OUTPUT_LINES)).join('\n'); };
    paint(!long);
    if (long) root.append(moreButton(`Show ${count(lines.length - OUTPUT_LINES, 'earlier line')}`, paint));
    root.append(output);
  }
  if (!sections.length && !view.running) root.append(el('p', 'tool-term__quiet', 'Finished without printing anything.'));
  return root;
}

// ── Edits ───────────────────────────────────────────────────────────────────

type DiffRow = PatchLine & { number?: number };

function diffRowsFromChange(lines: CodeChangeDiffLine[]): DiffRow[] {
  const near = new Uint8Array(lines.length);
  lines.forEach((line, i) => {
    if (line.type === 'unchanged') return;
    near.fill(1, Math.max(0, i - DIFF_CONTEXT), i + DIFF_CONTEXT + 1);
  });
  const rows: DiffRow[] = [];
  let oldLine = 1;
  let newLine = 1;
  let skipped = false;
  lines.forEach((line, i) => {
    const number = line.type === 'remove' ? oldLine : newLine;
    if (line.type !== 'add') oldLine += 1;
    if (line.type !== 'remove') newLine += 1;
    if (!near[i]) {
      skipped = true;
      return;
    }
    if (skipped && rows.length) rows.push({ type: 'gap', text: '' });
    skipped = false;
    rows.push({ type: line.type === 'unchanged' ? 'context' : line.type, text: line.text, number });
  });
  return rows;
}

function diffBlock(source: DiffRow[], openFile?: OpenToolFile): HTMLElement {
  const root = el('div', 'tool-code tool-diff');
  const body = el('div', 'tool-diff__rows');
  const numbered = source.some((row) => row.number != null);
  const rows = source.slice(0, MAX_LINES).map((row) => {
    if (row.type === 'file') {
      const file = fileButton(row.text, openFile);
      file.classList.add('tool-diff__file');
      return file;
    }
    const line = el('div', `tool-diff__row tool-diff__row--${row.type}`);
    if (row.type === 'gap') return line;
    if (numbered) line.append(el('span', 'tool-diff__number', row.number == null ? '' : String(row.number)));
    const sign = row.type === 'add' ? '+' : row.type === 'remove' ? '−' : '';
    line.append(el('span', 'tool-diff__sign', sign), el('span', 'tool-diff__text', row.text || ' '));
    return line;
  });
  body.append(...rows);
  root.append(body);
  const more = clipRows(rows, DIFF_ROWS, 'line');
  if (more) root.append(more);
  return root;
}

/** The recorded edit of a file tool, grouped by file when it touched several. */
export function codeChangeView(change: CodeChangeStats | undefined, openFile: OpenToolFile): HTMLElement | null {
  if (!change) return null;
  const files = (change.files ?? []).filter((file) => file.diffLines?.length);
  const rows: DiffRow[] = files.length > 1
    ? files.flatMap((file) => [{ type: 'file' as const, text: file.path }, ...diffRowsFromChange(file.diffLines!)])
    : diffRowsFromChange(change.diffLines ?? files[0]?.diffLines ?? []);
  if (!rows.length) return null;
  const root = diffBlock(rows, openFile);
  const notes: string[] = [];
  if (change.source === 'backfill') notes.push('Approximate, rebuilt from history.');
  if (change.source === 'command-heuristic') notes.push('Estimated from the command.');
  if (change.diffTruncated || files.some((file) => file.diffTruncated)) notes.push('Only part of this edit was kept.');
  if (notes.length) root.append(el('p', 'tool-code__note', notes.join(' ')));
  return root;
}

/** Every recorded edit of one file, in order. Null when no lines were kept. */
export function fileChangesView(chunks: readonly { lines: CodeChangeDiffLine[]; truncated: boolean }[]): HTMLElement | null {
  const rows: DiffRow[] = [];
  for (const chunk of chunks) {
    const next = diffRowsFromChange(chunk.lines);
    if (rows.length && next.length) rows.push({ type: 'gap', text: '' });
    rows.push(...next);
  }
  if (!rows.length) return null;
  const root = diffBlock(rows);
  if (chunks.some((chunk) => chunk.truncated)) root.append(el('p', 'tool-code__note', 'Only part of this edit was kept.'));
  return root;
}

// ── Lists ───────────────────────────────────────────────────────────────────

function pathLabel(path: string, into: HTMLElement): void {
  const label = describeWorkspacePath(path);
  const cut = label.lastIndexOf('/') + 1;
  if (cut) into.append(el('span', 'tool-path__dir', label.slice(0, cut)));
  into.append(el('span', 'tool-path__name', label.slice(cut)));
}

function fileButton(path: string, openFile: OpenToolFile | undefined, line?: number): HTMLElement {
  const node: HTMLElement = el(openFile ? 'button' : 'span', 'tool-path');
  pathLabel(path, node);
  if (openFile) {
    (node as HTMLButtonElement).type = 'button';
    node.setAttribute('aria-label', `Open ${describeWorkspacePath(path)}`);
    node.addEventListener('click', () => openFile(node, path, line));
    node.addEventListener('contextmenu', event => openFile(node, path, line, event));
  }
  return node;
}

function withIcon(icon: IconName, content: HTMLElement, className = 'tool-item'): HTMLLIElement {
  const row = el('li', className);
  row.append(createIcon(icon, { className: 'tool-item__icon', size: 14 }), content);
  return row;
}

function listOf(rows: HTMLElement[], className: string, limit: number, noun: string): HTMLElement {
  const root = el('div', 'tool-view__stack');
  const list = el('ul', className);
  list.append(...rows);
  root.append(list);
  const more = clipRows(rows, limit, noun);
  if (more) root.append(more);
  return root;
}

function markTerms(target: HTMLElement, source: string, terms: string[]): void {
  if (!terms.length) {
    target.textContent = source;
    return;
  }
  const escaped = terms.map((term) => term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  let at = 0;
  for (const match of source.matchAll(new RegExp(escaped.join('|'), 'gi'))) {
    target.append(source.slice(at, match.index), el('mark', 'tool-match__mark', match[0]));
    at = match.index + match[0].length;
  }
  target.append(source.slice(at));
}

function matchesView(view: Extract<ToolView, { kind: 'matches' }>, openFile: OpenToolFile): HTMLElement {
  const root = el('div', 'tool-view__stack tool-matches');
  const rows: HTMLElement[] = [];
  for (const group of view.groups) {
    const file = fileButton(group.path, openFile, group.lines[0]?.number);
    file.classList.add('tool-matches__file');
    rows.push(file);
    for (const line of group.lines) {
      const row = el('button', 'tool-match');
      row.type = 'button';
      row.append(el('span', 'tool-match__number', String(line.number)));
      const label = el('span', 'tool-match__text');
      markTerms(label, line.text, view.terms);
      row.append(label);
      row.addEventListener('click', () => openFile(row, group.path, line.number));
      row.addEventListener('contextmenu', event => openFile(row, group.path, line.number, event));
      rows.push(row);
    }
  }
  root.append(...rows);
  // Never end on a file name with its matches hidden.
  const limit = rows[MATCH_ROWS - 1]?.classList.contains('tool-matches__file') ? MATCH_ROWS - 1 : MATCH_ROWS;
  const more = clipRows(rows, limit, 'match', (row) => row.classList.contains('tool-match'));
  if (more) root.append(more);
  return root;
}

const GIT_STATE: [RegExp, string, string][] = [
  [/\?/, 'New', 'add'],
  [/U|AA|DD/, 'Conflict', 'remove'],
  [/R/, 'Renamed', 'change'],
  [/A/, 'Added', 'add'],
  [/D/, 'Deleted', 'remove'],
  [/M|T/, 'Modified', 'change'],
];

function gitStatusView(view: Extract<ToolView, { kind: 'git-status' }>, openFile: OpenToolFile): HTMLElement {
  if (!view.entries.length) return el('p', 'tool-view__quiet', 'Nothing has changed since the last commit.');
  const rows = view.entries.map((entry) => {
    const [, word, tone] = GIT_STATE.find(([pattern]) => pattern.test(entry.code)) ?? [null, entry.code, 'change'];
    const row = el('li', 'tool-item');
    const path = entry.path.replace(/^.* -> /, '').replace(/^"|"$/g, '');
    row.append(
      el('span', `tool-git__state tool-git__state--${tone}`, word),
      fileButton(path, word === 'Deleted' || path.endsWith('/') ? undefined : openFile),
    );
    return row;
  });
  return listOf(rows, 'tool-list', LIST_ROWS, 'file');
}

function todosView(view: Extract<ToolView, { kind: 'todos' }>): HTMLElement {
  const words = { completed: 'Done', in_progress: 'In progress', pending: 'Not started' };
  const rows = view.items.map((item) => {
    const row = el('li', `tool-item tool-todo tool-todo--${item.status}`);
    const mark = el('span', 'tool-todo__mark');
    mark.setAttribute('role', 'img');
    mark.setAttribute('aria-label', words[item.status]);
    if (item.status === 'completed') mark.append(createIcon('check', { size: 11 }));
    row.append(mark, el('span', 'tool-todo__text', item.text));
    return row;
  });
  return listOf(rows, 'tool-list', LIST_ROWS, 'item');
}

function externalLink(url: string, label: string, className: string): HTMLElement {
  if (!/^https?:\/\//i.test(url)) return el('span', className, label);
  const link = el('a', className, label);
  link.href = url;
  link.target = '_blank';
  link.rel = 'noopener noreferrer';
  return link;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

function webResultsView(view: Extract<ToolView, { kind: 'web-results' }>): HTMLElement {
  const rows = view.items.map((item) => {
    const row = el('li', 'tool-web');
    const head = el('div', 'tool-web__head');
    head.append(externalLink(item.url, item.title, 'tool-web__title'), el('span', 'tool-web__host', hostOf(item.url)));
    row.append(head);
    if (item.snippet) row.append(el('p', 'tool-web__snippet', item.snippet));
    return row;
  });
  return listOf(rows, 'tool-list tool-list--web', 5, 'result');
}

function questionsView(view: Extract<ToolView, { kind: 'questions' }>): HTMLElement {
  const root = el('dl', 'tool-qa');
  for (const item of view.items) {
    const picked = item.options.filter((option) => option.selected).map((option) => option.label);
    if (item.other) picked.push(item.other);
    root.append(el('dt', 'tool-qa__question', item.prompt));
    if (picked.length && !view.cancelled) {
      root.append(el('dd', 'tool-qa__answer', picked.join(', ')));
    } else {
      const offered = item.options.map((option) => option.label).join(', ');
      root.append(el('dd', 'tool-qa__offered', view.cancelled ? 'Skipped' : offered || 'No answer'));
    }
  }
  return root;
}

// ── Structured values ───────────────────────────────────────────────────────

/** `lastSeenAt`, `last_seen_at` → "Last seen at". */
function wordsFor(key: string): string {
  const words = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').trim();
  const plain = /^[A-Z ]+$/.test(words) ? words : words.toLowerCase();
  return plain.charAt(0).toUpperCase() + plain.slice(1);
}

function isScalar(value: unknown): value is string | number | boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
}

function isBlank(value: unknown): boolean {
  return value == null || value === '' || (typeof value === 'object' && !Object.keys(value as object).length);
}

const TIME_KEY = /(?:at|time|date|timestamp|_ms)$/i;

/** A stored moment, in the reader's own time zone. */
function timeText(value: string | number, key: string): string | null {
  const isIso = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value);
  const isEpoch = typeof value === 'number' && value > 1e12 && value < 1e13 && TIME_KEY.test(key);
  if (!isIso && !isEpoch) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

function scalarNode(value: string | number | boolean, key = ''): HTMLElement {
  if (typeof value === 'boolean') return el('span', 'tool-data__value', value ? 'Yes' : 'No');
  const time = timeText(value, key);
  if (time) return el('span', 'tool-data__value', time);
  if (typeof value === 'number') return el('span', 'tool-data__value tool-data__value--number', value.toLocaleString(undefined, { useGrouping: Math.abs(value) >= 10_000, maximumFractionDigits: 6 }));
  if (/^https?:\/\/\S+$/i.test(value)) return externalLink(value, value, 'tool-data__value tool-data__link');
  if (value.length > 160 || value.includes('\n')) return proseBlock(value);
  return el('span', 'tool-data__value', value);
}

/** Rows that share a few plain columns read as a table. */
function tableNode(rows: Record<string, unknown>[]): HTMLTableElement | null {
  const keys = [...new Set(rows.flatMap((row) => Object.keys(row).filter((key) => !isBlank(row[key]))))];
  if (rows.length < 2 || !keys.length || keys.length > 4) return null;
  const fits = rows.every((row) => keys.every((key) => isBlank(row[key]) || (isScalar(row[key]) && String(row[key]).length <= 60)));
  if (!fits) return null;
  const table = el('table', 'tool-data__table');
  const head = table.createTHead().insertRow();
  for (const key of keys) {
    const cell = el('th', '', wordsFor(key));
    cell.scope = 'col';
    head.append(cell);
  }
  const body = table.createTBody();
  for (const row of rows) {
    const line = body.insertRow();
    for (const key of keys) {
      const cell = line.insertCell();
      if (isScalar(row[key])) cell.append(scalarNode(row[key], key));
    }
  }
  return table;
}

function dataNode(value: unknown, depth = 0): HTMLElement {
  if (isScalar(value)) return scalarNode(value);
  if (isBlank(value)) return el('span', 'tool-view__quiet', 'None');
  if (Array.isArray(value)) {
    if (value.every(isScalar) && value.join(', ').length <= 160) return el('span', 'tool-data__value', value.join(', '));
    const root = el('div', 'tool-view__stack');
    const objects = value.every((item: unknown) => item && typeof item === 'object' && !Array.isArray(item));
    const table = objects ? tableNode(value as Record<string, unknown>[]) : null;
    const rows: HTMLElement[] = [];
    if (table) {
      root.append(table);
      rows.push(...table.querySelectorAll<HTMLElement>('tbody tr'));
    } else {
      const list = el('ul', 'tool-data__list');
      for (const item of value) {
        const row = el('li', 'tool-data__item');
        row.append(dataNode(item, depth + 1));
        rows.push(row);
      }
      list.append(...rows);
      root.append(list);
    }
    const more = clipRows(rows, DATA_ROWS, 'item');
    if (more) root.append(more);
    return root;
  }
  const list = el('dl', depth ? 'tool-data tool-data--nested' : 'tool-data');
  const entries = Object.entries(value as Record<string, unknown>).filter(([, item]) => !isBlank(item));
  const rows = entries.map(([key, item]) => {
    const wide = !isScalar(item) ? !(Array.isArray(item) && item.every(isScalar)) : typeof item === 'string' && (item.length > 160 || item.includes('\n'));
    const row = el('div', wide ? 'tool-data__row tool-data__row--wide' : 'tool-data__row');
    const cell = el('dd', 'tool-data__cell');
    // Past three levels the shape matters less than the words in it.
    cell.append(depth >= 3 && !isScalar(item) ? el('span', 'tool-data__value', flatten(item)) : isScalar(item) ? scalarNode(item, key) : dataNode(item, depth + 1));
    row.append(el('dt', 'tool-data__key', wordsFor(key)), cell);
    return row;
  });
  list.append(...rows);
  const more = clipRows(rows, DATA_ROWS + 4, 'field');
  if (!more) return list;
  const root = el('div', 'tool-view__stack');
  root.append(list, more);
  return root;
}

function flatten(value: unknown): string {
  if (Array.isArray(value)) return value.map(flatten).filter(Boolean).join(', ');
  if (value && typeof value === 'object') {
    return Object.entries(value).filter(([, item]) => !isBlank(item)).map(([key, item]) => `${wordsFor(key)}: ${flatten(item)}`).join(', ');
  }
  return value == null ? '' : String(value);
}

/** Reading text. Heading and bullet marks become type; everything else is as written. */
export function proseBlock(source: string): HTMLElement {
  const root = el('div', 'tool-view__stack');
  const body = el('div', 'tool-prose');
  const lines = source.split('\n').slice(0, MAX_LINES);
  const rows: HTMLElement[] = [];
  for (const line of lines) {
    if (!line.trim()) continue;
    const heading = /^#{1,6}\s+(.+?)\s*#*$/.exec(line);
    const bullet = /^\s*[-*•]\s+(.+)$/.exec(line);
    const row = el('p', heading ? 'tool-prose__heading' : bullet ? 'tool-prose__bullet' : 'tool-prose__line',
      (heading?.[1] ?? bullet?.[1] ?? line).replace(/\*\*(.+?)\*\*/g, '$1'));
    rows.push(row);
  }
  body.append(...rows);
  root.append(body);
  const more = clipRows(rows, 8, 'line');
  if (more) root.append(more);
  return root;
}

// ── Assembly ────────────────────────────────────────────────────────────────

export function renderToolView(
  view: ToolView,
  options: { openFile: OpenToolFile; path?: string },
): HTMLElement {
  switch (view.kind) {
    case 'shell':
      return terminalBlock(view);
    case 'output':
      return terminalBlock({ output: view.text });
    case 'code': {
      const root = codeBlock(view.text, { path: options.path, start: view.start });
      if (view.note) root.append(el('p', 'tool-code__note', view.note));
      return root;
    }
    case 'patch':
      return diffBlock(view.lines, options.openFile);
    case 'listing': {
      if (!view.dirs.length && !view.files.length) return el('p', 'tool-view__quiet', 'This folder is empty.');
      const folder = !options.path || /^\.?\/?$/.test(options.path) ? '' : `${options.path.replace(/\/$/, '')}/`;
      const rows = [
        ...view.dirs.map((name) => withIcon('folder', el('span', 'tool-path tool-path--dir', name))),
        ...view.files.map((name) => {
          const file = fileButton(folder + name, options.openFile);
          file.replaceChildren(el('span', 'tool-path__name', name));
          return withIcon('fileText', file);
        }),
      ];
      return listOf(rows, 'tool-list tool-list--grid', LIST_ROWS, 'item');
    }
    case 'paths':
      return listOf(view.paths.map((path) => withIcon('fileText', fileButton(path, options.openFile))), 'tool-list', 10, 'file');
    case 'matches':
      return matchesView(view, options.openFile);
    case 'commits':
      return listOf(view.commits.map((commit) => {
        const row = el('li', 'tool-item');
        row.append(el('span', 'tool-commit__sha', commit.sha.slice(0, 7)), el('span', 'tool-commit__subject', expandGitmojiShortcodes(commit.subject)));
        return row;
      }), 'tool-list', 10, 'commit');
    case 'git-status':
      return gitStatusView(view, options.openFile);
    case 'todos':
      return todosView(view);
    case 'web-results':
      return webResultsView(view);
    case 'questions':
      return questionsView(view);
    case 'sum': {
      const root = el('p', 'tool-sum');
      if (view.expression) root.append(el('span', 'tool-sum__expression', `${view.expression} =`));
      root.append(el('strong', 'tool-sum__answer', view.answer));
      return root;
    }
    case 'data':
      return dataNode(view.value);
    case 'prose':
      return proseBlock(view.text);
  }
}

/** Defaults that say nothing to a reader. */
function isNoise(value: string): boolean {
  return value === '.' || value === './' || value === 'false';
}

/** What the call was given, beyond what its row already says. */
export function renderToolInput(toolName: string, args: Record<string, unknown>): HTMLElement | null {
  const { search, replace } = args;
  const swap = toolName === 'replace_text_in_file' && typeof search === 'string' && typeof replace === 'string';
  const fields = buildToolArgFields(toolName, args)
    .filter((field) => field.block || !isNoise(field.value))
    .filter((field) => !swap || (field.label !== 'search' && field.label !== 'replace'));
  if (!fields.length && !swap) return null;
  const root = el('div', 'tool-input');
  if (swap) {
    root.append(diffBlock([
      ...search.split('\n').map((text) => ({ type: 'remove' as const, text })),
      ...(replace ? replace.split('\n') : []).map((text) => ({ type: 'add' as const, text })),
    ]));
  }
  const short = fields.filter((field) => !field.block);
  if (short.length) {
    const line = el('dl', 'tool-input__line');
    for (const field of short) {
      const pair = el('div', 'tool-input__pair');
      pair.append(el('dt', 'tool-input__key', wordsFor(field.label)), el('dd', 'tool-input__value', field.value));
      line.append(pair);
    }
    root.append(line);
  }
  for (const field of fields) {
    if (!field.block) continue;
    const block = el('div', 'tool-input__block');
    const patch = field.data === undefined ? parsePatchLines(field.value) : null;
    const isCode = /^(?:code|script|content|text|expression|function|html|css)$/i.test(field.label);
    if (!patch && field.label !== 'code') block.append(el('div', 'tool-input__key', wordsFor(field.label)));
    block.append(
      patch ? diffBlock(patch)
        : field.data !== undefined ? dataNode(field.data)
          : isCode ? codeBlock(field.value, { path: typeof args.path === 'string' ? args.path : toolName === 'run_python' ? 'a.py' : 'a.js' })
            : proseBlock(field.value),
    );
    root.append(block);
  }
  return root;
}

/** What went wrong in words, then anything the tool said beyond that. */
export function renderToolFailure(sentence: string, result: string): HTMLElement {
  const root = el('div', 'tool-view__stack');
  const message = result.replace(/^\s*Error:\s*/i, '').trim();
  const isCoded = /\bE[A-Z]{3,}\b/.test(message);
  // A tool that explains itself in one line is clearer than our category for it.
  const headline = message && !isCoded && !message.includes('\n') ? message : sentence;
  const detail = message.replace(/^E[A-Z]{3,}:\s*(?:file not found\.?\s*)?/, '');
  const said = detail.charAt(0).toUpperCase() + detail.slice(1);
  const notice = el('p', 'tool-call-error');
  notice.append(createIcon('warning', { className: 'tool-call-error__icon', size: 14 }), el('span', '', headline));
  root.append(notice);
  if (said && said !== headline) root.append(said.includes('\n') ? terminalBlock({ output: said }) : el('p', 'tool-view__quiet', said));
  return root;
}

export function copyButton(getText: () => string): HTMLButtonElement {
  const button = el('button', 'tool-view-copy');
  button.type = 'button';
  button.title = 'Copy';
  button.setAttribute('aria-label', 'Copy this result');
  button.append(createIcon('copy', { size: 13 }));
  button.addEventListener('click', () => {
    void copyTextToClipboard(getText()).then(
      () => showToast('Copied'),
      () => showToast('Could not copy'),
    );
  });
  return button;
}
