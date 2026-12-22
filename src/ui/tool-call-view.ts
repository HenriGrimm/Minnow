/** What an opened tool call shows: each result parsed into the shape a person would read it in. */
import { parseGitLogOneline } from '../chat/issues/git-helpers';
import { parseListDirectoryResult } from '../lib/list-directory-parse';
import { unwrapUntrusted } from '../lib/untrusted.mjs';
import { formatAskQuestionResultAsListItems } from './format-ask-question-result';
import {
  commitsFromGitLogResult,
  exitCodeFromResult,
  extractProcessStdout,
  parseAskQuestionAnswers,
  parseAskQuestionItems,
  parseGitStatusEntries,
  parseGrepMatches,
  pathListFromResult,
  SHELL_TOOLS,
  type AskQuestionItemView,
  type GitStatusEntry,
  type GrepMatchGroup,
} from './tool-call-presentation';

export type PatchLine = { type: 'add' | 'remove' | 'context' | 'file' | 'gap'; text: string };
export type TodoView = { text: string; status: 'completed' | 'in_progress' | 'pending' };
export type WebResultView = { title: string; url: string; snippet: string };

export type ToolView =
  | { kind: 'listing'; dirs: string[]; files: string[] }
  | { kind: 'paths'; paths: string[] }
  | { kind: 'matches'; groups: GrepMatchGroup[]; terms: string[] }
  | { kind: 'commits'; commits: ReturnType<typeof parseGitLogOneline> }
  | { kind: 'git-status'; branch?: string; entries: GitStatusEntry[] }
  | { kind: 'questions'; items: AskQuestionItemView[]; cancelled: boolean }
  | { kind: 'shell'; command: string; output: string; errors: string; exitCode?: number }
  | { kind: 'code'; text: string; start: number; note?: string }
  | { kind: 'patch'; lines: PatchLine[] }
  | { kind: 'todos'; items: TodoView[] }
  | { kind: 'web-results'; items: WebResultView[] }
  | { kind: 'sum'; expression: string; answer: string }
  | { kind: 'data'; value: unknown }
  | { kind: 'prose'; text: string }
  | { kind: 'output'; text: string };

const READ_TOOLS = new Set(['read_file', 'read_file_range', 'read_document', 'read_symbol']);
const CODE_TOOLS = new Set(['run_javascript', 'run_python']);
const LOG_TOOLS = new Set(['read_command_log', 'repo_map', 'browser_snapshot', 'git_branch', 'git_checkout']);

const ANSI = /\u001b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007]*(?:\u0007|\u001b\\))/g;
/** Lines Minnow adds for the model: the sandbox state (a badge on the row) and the shell it used. */
const TRAILERS = /(?:\n+(?:\[(?:NOT )?sandboxed:[^\]]*\]|One-shot interpreter: [^\n]*))+\s*$/i;

/** Terminal text without colour codes or Minnow's own trailers. */
export function cleanOutput(text: string): string {
  return text.replace(ANSI, '').replace(/\r\n?/g, '\n').replace(TRAILERS, '').replace(/^\n+|\s+$/g, '');
}

function parseJson(text: string): unknown {
  const trimmed = text.trim();
  if (!/^[[{]/.test(trimmed)) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return undefined;
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function text(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function parseShell(command: string, result: string): ToolView {
  const background = record(parseJson(result));
  if (typeof background.runId === 'string') {
    return { kind: 'shell', command, output: cleanOutput(text(background.output)), errors: '' };
  }
  const clean = cleanOutput(result);
  const exitCode = exitCodeFromResult(clean.split('\n', 1)[0] ?? '');
  const stderrAt = clean.indexOf('\n\nstderr:\n');
  const errors = stderrAt < 0 ? '' : clean.slice(stderrAt + '\n\nstderr:\n'.length);
  const stdout = extractProcessStdout(clean);
  const wrapped = stdout != null || stderrAt >= 0 || /\n\n\(no output\)$/.test(clean);
  return {
    kind: 'shell',
    command,
    output: wrapped ? (stdout ?? '').trimEnd() : clean,
    errors: errors.trimEnd(),
    ...(exitCode != null ? { exitCode } : {}),
  };
}

/** Reads arrive as `12: text` rows with bracketed notes around them. */
function parseRead(result: string): ToolView | null {
  const body = extractProcessStdout(result) ?? result;
  if (body.startsWith('[Unchanged: ')) return { kind: 'prose', text: body.replace(/^\[|\]$/g, '') };
  const lines = body.replace(/\r\n?/g, '\n').trimEnd().split('\n');
  if (lines.length === 1 && !lines[0]) return null;
  const rows: { number: number; text: string }[] = [];
  for (const line of lines) {
    const row = /^(\d+): ?(.*)$/.exec(line);
    if (row && (!rows.length || Number(row[1]) === rows[rows.length - 1].number + 1)) {
      rows.push({ number: Number(row[1]), text: line.slice(line.indexOf(':') + 2) });
    }
  }
  if (rows.length < lines.length / 2) return { kind: 'code', text: lines.join('\n'), start: 1 };
  const window = /\blines (\d+)-(\d+) of (\d+)/.exec(lines[lines.length - 1]);
  return {
    kind: 'code',
    text: rows.map((row) => row.text).join('\n'),
    start: rows[0].number,
    ...(window ? { note: `Lines ${window[1]} to ${window[2]} of ${window[3]}` } : {}),
  };
}

/** Unified diffs and apply_patch envelopes, without their machine headers. */
export function parsePatchLines(source: string): PatchLine[] | null {
  if (!/^(?:diff --git |--- |@@ |\*\*\* (?:Begin Patch|Add File|Update File|Delete File))/m.test(source)) return null;
  const out: PatchLine[] = [];
  let inHunk = false;
  for (const line of source.replace(/\r\n?/g, '\n').trimEnd().split('\n')) {
    const file = /^diff --git a\/.+ b\/(.+)$/.exec(line) ?? /^\*\*\* (?:Add|Update|Delete) File: (.+)$/.exec(line);
    if (file) {
      out.push({ type: 'file', text: file[1] });
      inHunk = line.startsWith('***');
      continue;
    }
    if (/^\*\*\* /.test(line)) continue;
    if (line.startsWith('@@')) {
      inHunk = true;
      if (out.length && out[out.length - 1].type !== 'file') out.push({ type: 'gap', text: '' });
      continue;
    }
    if (!inHunk || line.startsWith('\\ No newline')) continue;
    if (line.startsWith('+')) out.push({ type: 'add', text: line.slice(1) });
    else if (line.startsWith('-')) out.push({ type: 'remove', text: line.slice(1) });
    else out.push({ type: 'context', text: line.replace(/^ /, '') });
  }
  return out.some((line) => line.type !== 'file') ? out : null;
}

function parseTodos(args: Record<string, unknown>, result: string): TodoView[] {
  const stored = record(parseJson(result)).todos;
  const source = Array.isArray(stored) && stored.length ? stored : args.todos;
  if (!Array.isArray(source)) return [];
  return source.flatMap((item) => {
    const row = record(item);
    const label = text(row.text) || text(row.content);
    if (!label) return [];
    const status = row.status === 'completed' || row.status === 'in_progress' ? row.status : 'pending';
    return [{ text: label, status }];
  });
}

/** Search providers all print `1. title`, then an indented address and snippet. */
function parseWebResults(result: string): WebResultView[] {
  const items: WebResultView[] = [];
  const pattern = /^\d+\. (.+)\n {3}(https?:\/\/\S+)(?:\n([\s\S]*?))?(?=\n\n\d+\. .+\n {3}https?:|$(?![\s\S]))/gm;
  for (const match of result.matchAll(pattern)) {
    items.push({ title: match[1].trim(), url: match[2], snippet: (match[3] ?? '').replace(/\s+/g, ' ').trim() });
  }
  return items;
}

/** The plain words inside a search pattern. Real expressions are left unmarked. */
function literalTerms(pattern: string): string[] {
  return pattern
    .split('|')
    .map((part) => part.replace(/\\b/g, '').replace(/\\([^a-zA-Z0-9])/g, '\u0000$1'))
    .filter((part) => part && !/(?<!\u0000)[\\^$*+?.()[\]{}]/.test(part))
    .map((part) => part.replace(/\u0000/g, ''));
}

/** Text whose spacing carries meaning reads as output, everything else as prose. */
function textView(source: string): ToolView | null {
  const clean = cleanOutput(source);
  if (!clean) return null;
  const patch = parsePatchLines(clean);
  if (patch) return { kind: 'patch', lines: patch };
  const lines = clean.split('\n');
  const aligned = lines.filter((line) => /^(?:\s{2,}|\t)\S|\S {3,}\S|[│├└─]/.test(line)).length;
  return aligned > lines.length / 4 ? { kind: 'output', text: clean } : { kind: 'prose', text: clean };
}

/** Tools often answer with the record they were given. Say each thing once. */
function withoutEchoes(value: unknown, args: Record<string, unknown>): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const fresh = Object.entries(value).filter(([key, item]) =>
    !(key in args) || JSON.stringify(item) !== JSON.stringify(args[key]));
  return Object.fromEntries(fresh);
}

/** The view for a finished, successful call. Null when the result says nothing. */
export function buildToolView(
  toolName: string,
  args: Record<string, unknown>,
  rawResult: string,
): ToolView | null {
  if (SHELL_TOOLS.has(toolName) || CODE_TOOLS.has(toolName)) {
    return parseShell(SHELL_TOOLS.has(toolName) ? text(args.command) : '', rawResult);
  }
  const result = unwrapUntrusted(rawResult);

  if (toolName === 'list_directory') {
    const parsed = parseListDirectoryResult(result);
    if (!('error' in parsed)) return { kind: 'listing', dirs: parsed.dirs, files: parsed.files };
  }
  if (toolName === 'find_files') {
    const paths = pathListFromResult(result);
    if (paths.length) return { kind: 'paths', paths };
  }
  if (toolName === 'grep' || toolName === 'search_in_file') {
    const groups = parseGrepMatches(result);
    if (groups) return { kind: 'matches', groups, terms: literalTerms(text(args.pattern)) };
  }
  if (toolName === 'git_log') {
    const commits = commitsFromGitLogResult(result);
    if (commits.length) return { kind: 'commits', commits };
  }
  if (toolName === 'git_status') return { kind: 'git-status', ...parseGitStatusEntries(result) };
  if (toolName === 'ask_question') {
    const items = parseAskQuestionItems(args, result);
    if (items.length) return { kind: 'questions', items, cancelled: parseAskQuestionAnswers(result).cancelled };
    const answers = formatAskQuestionResultAsListItems(result, args);
    if (answers.length) return { kind: 'prose', text: answers.join('\n') };
  }
  if (toolName === 'todo_write') {
    const items = parseTodos(args, result);
    if (items.length) return { kind: 'todos', items };
  }
  if (toolName === 'calculate' && result.trim() && !result.trim().includes('\n')) {
    return { kind: 'sum', expression: text(args.expression), answer: result.trim() };
  }
  if (toolName === 'web_search' || toolName === 'wikipedia_search') {
    const items = parseWebResults(result);
    if (items.length) return { kind: 'web-results', items };
  }
  if (READ_TOOLS.has(toolName)) return parseRead(result);

  const value = parseJson(result);
  if (value !== undefined) {
    const fresh = withoutEchoes(value, args);
    return Object.keys(fresh as object).length ? { kind: 'data', value: fresh } : null;
  }
  const body = extractProcessStdout(result) ?? result;
  if (LOG_TOOLS.has(toolName)) {
    const output = cleanOutput(body);
    return output ? { kind: 'output', text: output } : null;
  }
  return textView(body);
}

/** Plain text for the Copy button: what the view shows, without its decoration. */
export function toolViewText(view: ToolView | null, result: string): string {
  if (view?.kind === 'code' || view?.kind === 'prose' || view?.kind === 'output') return view.text;
  if (view?.kind === 'shell') return [view.output, view.errors].filter(Boolean).join('\n');
  return cleanOutput(unwrapUntrusted(result));
}
