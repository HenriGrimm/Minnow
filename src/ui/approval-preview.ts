/**
 * What an approval would change, shown on the card before the user decides:
 * the first lines a file write adds, the lines a replacement removes and
 * adds, the patch itself, or where a command runs.
 */

import '../styles/approval-preview.css';

export const PREVIEW_LINES = 20;

type Args = Record<string, unknown>;

const text = (value: unknown): string => (typeof value === 'string' ? value : '');

function lines(value: string): string[] {
  const rows = value.replace(/\r\n/g, '\n').split('\n');
  if (rows.length > 1 && rows.at(-1) === '') rows.pop();
  return rows;
}

function row(kind: 'add' | 'del' | 'ctx' | 'more', value: string): HTMLElement {
  const el = document.createElement('span');
  el.className = `approval-preview__line approval-preview__line--${kind}`;
  el.textContent = kind === 'add' ? `+ ${value}` : kind === 'del' ? `- ${value}` : kind === 'ctx' ? `  ${value}` : value;
  return el;
}

/** Up to `limit` rows, then "… N more lines". */
function capped(kind: 'add' | 'del' | 'ctx', values: string[], limit = PREVIEW_LINES): HTMLElement[] {
  const out = values.slice(0, limit).map((value) => row(kind, value));
  if (values.length > limit) out.push(row('more', `… ${values.length - limit} more ${values.length - limit === 1 ? 'line' : 'lines'}`));
  return out;
}

function frame(caption: string, body: HTMLElement[]): HTMLElement {
  const root = document.createElement('figure');
  root.className = 'approval-preview';
  const label = document.createElement('figcaption');
  label.className = 'approval-preview__caption';
  label.textContent = caption;
  const pre = document.createElement('pre');
  pre.className = 'approval-preview__body';
  pre.append(...body);
  root.append(label, pre);
  return root;
}

/** A patch's own +/- lines, coloured, without the hunk machinery. */
function patchRows(patch: string): HTMLElement[] {
  const rows = lines(patch);
  const out = rows.slice(0, PREVIEW_LINES * 2).map((value) => {
    if (value.startsWith('+') && !value.startsWith('+++')) return row('add', value.slice(1));
    if (value.startsWith('-') && !value.startsWith('---')) return row('del', value.slice(1));
    return row('ctx', value);
  });
  if (rows.length > PREVIEW_LINES * 2) out.push(row('more', `… ${rows.length - PREVIEW_LINES * 2} more lines`));
  return out;
}

/**
 * The preview for a tool call awaiting approval, or null when the card's own
 * detail already says everything (reads, searches, web, MCP calls).
 */
export function approvalPreview(toolName: string, args: Args | undefined, workspaceRoot?: string): HTMLElement | null {
  const a = args ?? {};
  const path = text(a.path);
  switch (toolName) {
    case 'save_file': {
      const content = lines(text(a.content));
      return frame(`Writes ${path || 'a file'} · ${content.length} ${content.length === 1 ? 'line' : 'lines'}`, capped('add', content));
    }
    case 'append_file':
      return frame(`Adds to the end of ${path || 'a file'}`, capped('add', lines(text(a.content))));
    case 'insert_at_line': {
      const at = Number(a.line ?? a.line_number);
      return frame(`Inserts into ${path || 'a file'}${Number.isFinite(at) && at > 0 ? ` at line ${at}` : ''}`, capped('add', lines(text(a.content))));
    }
    case 'replace_text_in_file': {
      const removed = lines(text(a.search));
      const added = lines(text(a.replace));
      return frame(`Changes ${path || 'a file'}`, [...capped('del', removed, PREVIEW_LINES / 2), ...capped('add', added, PREVIEW_LINES / 2)]);
    }
    case 'apply_patch': {
      const patch = text(a.patch) || text(a.input) || text(a.diff);
      return patch ? frame('Applies this patch', patchRows(patch)) : null;
    }
    case 'execute_command':
    case 'start_background_command': {
      const cwd = text(a.cwd) || workspaceRoot || '';
      if (!cwd) return null;
      return frame(`Runs in ${cwd}`, [row('ctx', text(a.command) || '(no command)')]);
    }
    default:
      return null;
  }
}

/**
 * 1, 2 and 3 answer the focused approval card: allow once, allow for this
 * chat (when offered) and deny. Typing in a field is left alone.
 */
export function approvalChoiceForKey(event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey' | 'target'>): 1 | 2 | 3 | null {
  if (event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return null;
  const target = event.target as HTMLElement | null;
  if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)) return null;
  return event.key === '1' ? 1 : event.key === '2' ? 2 : event.key === '3' ? 3 : null;
}
