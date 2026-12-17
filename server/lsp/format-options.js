/**
 * Indentation for Format document: what the project says (.editorconfig),
 * else what the file already uses, else the editor's setting. A formatter
 * must never re-indent a 2-space file to 4 spaces just because the editor
 * default is 4.
 */

import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * The indentation a file already uses: tabs when most indented lines start
 * with a tab, else the most common step between successive indent widths.
 * @param {string} text
 * @returns {{ insertSpaces: boolean, tabSize: number } | null}
 */
export function detectIndentation(text) {
  const rows = String(text ?? '').split(/\r?\n/);
  let tabs = 0;
  let spaces = 0;
  const steps = new Map();
  let previous = 0;
  for (const row of rows) {
    if (!row.trim()) continue;
    const lead = /^[ \t]*/.exec(row)[0];
    if (lead.startsWith('\t')) { tabs++; previous = 0; continue; }
    // Block-comment continuation lines (" * text") are not indentation.
    if (/^ +\*/.test(row) && !/^ +\*\*/.test(row)) continue;
    const width = lead.length;
    if (width > 0) spaces++;
    const step = Math.abs(width - previous);
    if (step >= 2 && step <= 8) steps.set(step, (steps.get(step) ?? 0) + 1);
    previous = width;
  }
  if (tabs > spaces && tabs > 0) return { insertSpaces: false, tabSize: 4 };
  if (!spaces || !steps.size) return null;
  // Prefer the smallest common step when steps of its multiples also occur (2 over 4).
  const ranked = [...steps.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0]);
  const [best] = ranked[0];
  const two = steps.get(2) ?? 0;
  const size = best % 2 === 0 && two * 2 >= (steps.get(best) ?? 0) && two > 0 ? 2 : best;
  return { insertSpaces: true, tabSize: size };
}

/** Translate an EditorConfig section glob to a RegExp over a path relative to the config's folder. */
export function editorConfigGlob(glob) {
  let pattern = glob.trim();
  // A glob without a slash matches the file name in any folder.
  const anchored = pattern.includes('/');
  if (pattern.startsWith('/')) pattern = pattern.slice(1);
  let out = '';
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') { out += '.*'; i++; } else out += '[^/]*';
    } else if (ch === '?') out += '[^/]';
    else if (ch === '{') {
      const end = pattern.indexOf('}', i);
      if (end < 0) { out += '\\{'; continue; }
      const options = pattern.slice(i + 1, end).split(',').map((part) => part.replace(/[.+^$()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*'));
      out += `(?:${options.join('|')})`;
      i = end;
    } else if (ch === '[') {
      const end = pattern.indexOf(']', i);
      if (end < 0) { out += '\\['; continue; }
      out += `[${pattern.slice(i + 1, end).replace(/^!/, '^').replace(/\\/g, '\\\\')}]`;
      i = end;
    } else out += ch.replace(/[.+^$()|\\]/g, '\\$&');
  }
  return new RegExp(anchored ? `^${out}$` : `(?:^|/)${out}$`);
}

/** Sections of one .editorconfig file, in order, and whether it is the root. */
export function parseEditorConfig(text) {
  const sections = [];
  let root = false;
  let current = null;
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    const header = /^\[(.+)\]$/.exec(line);
    if (header) { current = { glob: header[1], props: {} }; sections.push(current); continue; }
    const pair = /^([^=:]+)[=:](.*)$/.exec(line);
    if (!pair) continue;
    const key = pair[1].trim().toLowerCase();
    const value = pair[2].trim().toLowerCase();
    if (!current) { if (key === 'root') root = value === 'true'; continue; }
    current.props[key] = value;
  }
  return { root, sections };
}

/**
 * The indent EditorConfig gives `absolutePath`, reading .editorconfig files
 * from its folder up to `stopAt` (or a `root = true` file).
 * @returns {Promise<{ insertSpaces?: boolean, tabSize?: number } | null>}
 */
export async function editorConfigIndent(absolutePath, stopAt) {
  const configs = [];
  let dir = path.dirname(absolutePath);
  const limit = stopAt ? path.resolve(stopAt) : path.parse(dir).root;
  for (let guard = 0; guard < 64; guard++) {
    const text = await fs.readFile(path.join(dir, '.editorconfig'), 'utf8').catch(() => null);
    if (text !== null) {
      const parsed = parseEditorConfig(text);
      configs.unshift({ dir, sections: parsed.sections });
      if (parsed.root) break;
    }
    if (path.resolve(dir) === limit) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const props = {};
  // Nearer files and later sections win.
  for (const { dir: base, sections } of configs) {
    const rel = path.relative(base, absolutePath).split(path.sep).join('/');
    for (const section of sections) {
      if (editorConfigGlob(section.glob).test(rel)) Object.assign(props, section.props);
    }
  }
  const style = props.indent_style;
  const size = props.indent_size === 'tab' ? Number(props.tab_width) : Number(props.indent_size ?? props.tab_width);
  const out = {};
  if (style === 'tab') out.insertSpaces = false;
  else if (style === 'space') out.insertSpaces = true;
  if (Number.isInteger(size) && size > 0 && size <= 16) out.tabSize = size;
  return Object.keys(out).length ? out : null;
}

/**
 * Formatting options for one request: EditorConfig first, then the file's own
 * indentation, then what the editor sent.
 * @param {{ absolutePath?: string, workspaceRoot?: string, text?: string, tabSize?: number, insertSpaces?: boolean }} input
 */
export async function resolveFormattingOptions({ absolutePath, workspaceRoot, text, tabSize, insertSpaces }) {
  const fallback = { tabSize: Number.isFinite(tabSize) ? tabSize : 2, insertSpaces: insertSpaces !== false };
  const configured = absolutePath ? await editorConfigIndent(absolutePath, workspaceRoot).catch(() => null) : null;
  const detected = text ? detectIndentation(text) : null;
  return {
    insertSpaces: configured?.insertSpaces ?? detected?.insertSpaces ?? fallback.insertSpaces,
    tabSize: configured?.tabSize ?? detected?.tabSize ?? fallback.tabSize,
  };
}
