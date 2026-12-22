/** Chat tables: full-width rows in their own scroller, with a copy menu below. */

import '../styles/chat-table.css';
import { openContextMenu } from '../ui/context-menu';
import { createIcon } from '../ui/icon';
import { showToast } from '../ui/toast';

function tableRows(table: HTMLTableElement): string[][] {
  return Array.from(table.querySelectorAll('tr'), (row) =>
    Array.from(row.querySelectorAll('th, td'), (cell) => (cell.textContent ?? '').replace(/\s+/g, ' ').trim()));
}

const DELIMITER: Record<string, string> = { left: ':---', center: ':---:', right: '---:' };

export function tableToMarkdown(table: HTMLTableElement): string {
  const [head = [], ...body] = tableRows(table);
  const line = (cells: string[]) => `| ${cells.map((cell) => cell.replace(/\\/g, '\\\\').replace(/\|/g, '\\|')).join(' | ')} |`;
  const delimiters = Array.from(table.querySelector('tr')?.children ?? [], (cell) => DELIMITER[cell.getAttribute('align') ?? ''] ?? '---');
  return [line(head), `| ${delimiters.join(' | ')} |`, ...body.map(line)].join('\n');
}

export function tableToCsv(table: HTMLTableElement): string {
  return tableRows(table)
    .map((row) => row.map((cell) => (/[",]/.test(cell) ? `"${cell.replace(/"/g, '""')}"` : cell)).join(','))
    .join('\n');
}

function copyTable(text: string): void {
  void navigator.clipboard.writeText(text).then(
    () => showToast('Table copied'),
    () => showToast('Could not copy the table'),
  );
}

function openCopyMenu(button: HTMLButtonElement, table: HTMLTableElement): void {
  openContextMenu({
    anchor: button,
    restoreFocus: button,
    label: 'Copy table',
    items: [
      { id: 'markdown', label: 'Copy as Markdown', onSelect: () => copyTable(tableToMarkdown(table)) },
      { id: 'csv', label: 'Copy as CSV', onSelect: () => copyTable(tableToCsv(table)) },
    ],
  });
}

/** Wrap every table under a detached render root; call before its nodes are mounted. */
export function wrapMarkdownTables(root: ParentNode): void {
  root.querySelectorAll('table').forEach((table) => {
    const wrap = document.createElement('div');
    wrap.className = 'md-table';
    const scroll = document.createElement('div');
    scroll.className = 'md-table__scroll';
    const copy = document.createElement('button');
    copy.type = 'button';
    copy.className = 'md-table__copy';
    copy.setAttribute('aria-label', 'Copy table');
    copy.setAttribute('aria-haspopup', 'menu');
    copy.title = 'Copy table';
    copy.append(createIcon('copy', { size: 13 }));
    copy.addEventListener('click', () => openCopyMenu(copy, table));
    table.replaceWith(wrap);
    scroll.append(table);
    wrap.append(scroll, copy);
  });
}
