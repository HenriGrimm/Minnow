import { createIcon, type IconName } from './icon';
import { getToolAction, getToolIcon } from './tool-call-presentation';
import { setActivityShimmerText } from './activity-shimmer';
import { syncBatchShots } from './chat-screenshots';
import { syncChatReadGroups } from './chat-read-groups';

export interface ToolCallBatchItem {
  name: string;
  wrap: HTMLElement;
}

/** Build one disclosure for the tool calls emitted by a single model round. */
export function createToolCallBatch(items: readonly ToolCallBatchItem[], summaryTitle = ''): HTMLDetailsElement {
  const batch = document.createElement('details');
  batch.className = 'tool-call-batch';
  if (summaryTitle) batch.dataset.reasoningSummaryTitle = summaryTitle;

  const summary = document.createElement('summary');
  summary.className = 'tool-call-batch__summary';

  const status = document.createElement('span');
  status.className = 'tool-call-batch__status';
  status.setAttribute('aria-hidden', 'true');

  const label = document.createElement('span');
  label.className = 'tool-call-batch__label';

  const counts = document.createElement('span');
  counts.className = 'tool-call-batch__counts';

  summary.append(
    status,
    label,
    counts,
    createIcon('chevronRight', { className: 'tool-call-batch__chevron', size: 14 }),
  );

  const body = document.createElement('div');
  body.className = 'tool-call-batch__body';
  batch.append(summary, body);
  batch.addEventListener('toggle', () => syncToolCallBatch(batch));

  for (const item of items) appendToolCallBatchItem(batch, item);
  syncToolCallBatch(batch);
  return batch;
}

/** Add a newly streamed call to an existing round disclosure. */
export function appendToolCallBatchItem(
  batch: HTMLDetailsElement,
  item: ToolCallBatchItem,
): void {
  item.wrap.dataset.toolName ||= item.name;
  batch.querySelector('.tool-call-batch__body')?.appendChild(item.wrap);
  syncToolCallBatch(batch);
}

/** Insert a batch where its first mounted row was, then move every row inside it. */
export function replaceToolCallRowsWithBatch(
  items: readonly ToolCallBatchItem[],
  summaryTitle = '',
): HTMLDetailsElement {
  const first = items[0]?.wrap;
  const parent = first?.parentNode;
  const next = first?.nextSibling ?? null;
  const batch = createToolCallBatch(items, summaryTitle);
  if (parent) parent.insertBefore(batch, next);
  return batch;
}

/** Refresh the disclosure when a call settles or is hidden. */
export function syncToolCallBatchForRow(row: HTMLElement): void {
  const batch = row.closest<HTMLDetailsElement>('.tool-call-batch');
  if (batch) syncToolCallBatch(batch);
}

export function syncToolCallBatch(batch: HTMLDetailsElement): void {
  const rows = Array.from(
    batch.querySelectorAll<HTMLElement>(':scope > .tool-call-batch__body > .tool-call-msg:not([hidden])'),
  );
  const running = rows.filter((row) => row.hasAttribute('aria-busy')).length;
  syncChatReadGroups(rows);
  const total = rows.length;
  batch.hidden = total === 0;

  const countsByName = new Map<string, number>();
  for (const row of rows) {
    const name = row.dataset.toolName?.trim() || 'tool';
    countsByName.set(name, (countsByName.get(name) ?? 0) + 1);
  }

  const countParts = Array.from(countsByName, ([name, count]) => {
    const item = document.createElement('span');
    item.className = 'tool-call-batch__count';
    item.dataset.toolName = name;
    item.title = name;
    item.textContent = `${getToolAction(name)} ×${count}`;
    return item;
  });

  const label = batch.querySelector<HTMLElement>('.tool-call-batch__label');
  const summaryTitle = batch.dataset.reasoningSummaryTitle;
  batch.classList.toggle('tool-call-batch--reasoning-summary', Boolean(summaryTitle));
  if (label) {
    const text = summaryTitle || (running
      ? exploredLabel(rows) ? 'Exploring' : `Running ${total} tools`
      : batchLabel(rows));
    if (running) setActivityShimmerText(label, text);
    else {
      label.classList.remove('activity-shimmer');
      label.textContent = text;
    }
  }
  batch.querySelector('.tool-call-batch__counts')?.replaceChildren(...countParts);
  syncBatchShots(batch, rows);

  const status = batch.querySelector<HTMLElement>('.tool-call-batch__status');
  if (status) {
    status.replaceChildren(running ? spinner() : createIcon(batchIcon(rows), {
      className: 'tool-call-batch__icon', size: 15,
    }));
  }

  batch.classList.toggle('tool-call-batch--running', running > 0);
  batch.setAttribute('aria-busy', String(running > 0));
  const accessibleCounts = Array.from(
    countsByName,
    ([name, count]) => `${getToolAction(name)} ${count}`,
  );
  batch.querySelector('summary')?.setAttribute(
    'aria-label',
    [label?.textContent, ...accessibleCounts, batch.open ? 'Hide tool calls' : 'Show tool calls']
      .filter(Boolean)
      .join('. '),
  );
}

/** Use the latest summary heading as the round title, without rendering Markdown in a control. */
export function toolCallSummaryTitle(segments: readonly string[], format?: 'summary'): string {
  if (format !== 'summary') return '';
  const lines = segments.join('\n\n').split('\n').map(line => line.trim()).filter(Boolean);
  const headings = lines.filter(line => /^(?:#{1,6}\s|\*\*.+\*\*$)/.test(line));
  const title = headings.at(-1) ?? lines[0] ?? '';
  return title.replace(/^#{1,6}\s+|\s+#+$/g, '').replace(/\*\*|__|`/g, '').replace(/\s+/g, ' ').trim();
}

const FILE_TOOLS = new Set([
  'read_file', 'read_file_range', 'read_document', 'get_file_metadata', 'list_directory', 'read_symbol',
]);
const SEARCH_TOOLS = new Set([
  'grep', 'find_files', 'search_in_file', 'find_symbol', 'who_calls', 'repo_map', 'web_search',
]);

const EDIT_TOOLS = new Set(['save_file', 'append_file', 'insert_at_line', 'replace_text_in_file', 'apply_patch']);
const COMMAND_TOOLS = new Set(['execute_command', 'start_background_command']);

function toolNames(rows: readonly HTMLElement[]): string[] {
  return rows.map((row) => row.dataset.toolName?.trim() ?? '');
}

/** "Explored 2 files, edited 1 file, ran 1 command"; a call it cannot sort makes it a plain count. */
export function batchLabel(rows: readonly HTMLElement[]): string {
  const names = toolNames(rows);
  const edits = rows.filter((_, i) => EDIT_TOOLS.has(names[i]!));
  const commands = names.filter((name) => COMMAND_TOOLS.has(name)).length;
  const looked = rows.filter((_, i) => !EDIT_TOOLS.has(names[i]!) && !COMMAND_TOOLS.has(names[i]!));
  const explored = exploredLabel(looked);
  if (looked.length && !explored) return `${rows.length} tool ${rows.length === 1 ? 'call' : 'calls'}`;
  // Several edits to one file are one edited file.
  const files = new Set(edits.map((row, i) => row.dataset.filePath || `#${i}`)).size;
  const text = [
    explored,
    files ? `edited ${files} file${files === 1 ? '' : 's'}` : '',
    commands ? `ran ${commands} command${commands === 1 ? '' : 's'}` : '',
  ].filter(Boolean).join(', ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** One call of a stretch of work, from its row or from saved history. */
export interface WorkCall { name: string; file?: string }

export type WorkCallKind = 'read' | 'find' | 'edit' | 'run';

/** What a call does to the reader's eye. Anything unknown counts as running something. */
export function workCallKind(name: string): WorkCallKind {
  if (EDIT_TOOLS.has(name)) return 'edit';
  if (SEARCH_TOOLS.has(name)) return 'find';
  if (FILE_TOOLS.has(name)) return 'read';
  return 'run';
}

/** "Explored 10 files, 1 search, edited 2 files, ran 3 commands, used 1 other tool" for a whole stretch of work. */
export function workCallsLabel(calls: readonly WorkCall[]): string {
  const count = (n: number, noun: string, plural = `${noun}s`) => (n ? `${n} ${n === 1 ? noun : plural}` : '');
  const of = (set: ReadonlySet<string>) => calls.filter((call) => set.has(call.name));
  const edits = of(EDIT_TOOLS);
  const explored = [count(of(FILE_TOOLS).length, 'file'), count(of(SEARCH_TOOLS).length, 'search', 'searches')].filter(Boolean).join(', ');
  const commands = of(COMMAND_TOOLS).length;
  const other = calls.length - edits.length - commands - of(FILE_TOOLS).length - of(SEARCH_TOOLS).length;
  // Several edits to one file are one edited file.
  const files = new Set(edits.map((call, i) => call.file || `#${i}`)).size;
  const text = [
    explored && `explored ${explored}`,
    files && `edited ${count(files, 'file')}`,
    commands && `ran ${count(commands, 'command')}`,
    other && (other === calls.length ? `used ${count(other, 'tool')}` : `used ${count(other, 'other tool')}`),
  ].filter(Boolean).join(', ');
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** The glyph of a stretch's most telling work, as {@link batchIcon} picks it for a round. */
export function workCallsIcon(calls: readonly WorkCall[]): IconName {
  const kinds = new Set(calls.map((call) => workCallKind(call.name)));
  if (kinds.has('edit')) return getToolIcon('replace_text_in_file');
  if (calls.some((call) => COMMAND_TOOLS.has(call.name))) return getToolIcon('execute_command');
  return kinds.has('run') ? 'tools' : 'eye';
}

/** The glyph of the round's most telling work: edits, then commands, then looking around. */
function batchIcon(rows: readonly HTMLElement[]): IconName {
  const names = toolNames(rows);
  const name = names.find((n) => EDIT_TOOLS.has(n)) ? 'replace_text_in_file' : names.find((n) => COMMAND_TOOLS.has(n));
  if (name) return getToolIcon(name);
  return exploredLabel(rows) ? 'eye' : 'tools';
}

/** "Explored 5 files, 1 search" when every call in the round only looked around; otherwise empty. */
export function exploredLabel(rows: readonly HTMLElement[]): string {
  let files = 0;
  let searches = 0;
  for (const row of rows) {
    const name = row.dataset.toolName?.trim() ?? '';
    if (FILE_TOOLS.has(name)) files++;
    else if (SEARCH_TOOLS.has(name)) searches++;
    else return '';
  }
  if (!files && !searches) return '';
  const parts = [
    files ? `${files} file${files === 1 ? '' : 's'}` : '',
    searches ? `${searches} search${searches === 1 ? '' : 'es'}` : '',
  ].filter(Boolean);
  return `Explored ${parts.join(', ')}`;
}

function spinner(): HTMLSpanElement {
  const el = document.createElement('span');
  el.className = 'tool-call-spinner';
  return el;
}
