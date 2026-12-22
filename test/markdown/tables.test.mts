import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import { Window } from 'happy-dom';

const win = new Window();
const originalDocument = Object.getOwnPropertyDescriptor(globalThis, 'document');
let tables: typeof import('../../src/markdown/tables.ts');

before(async () => {
  Object.defineProperty(globalThis, 'document', { value: win.document, configurable: true, writable: true });
  tables = await import('../../src/markdown/tables.ts');
});
after(() => {
  if (originalDocument) Object.defineProperty(globalThis, 'document', originalDocument);
  else delete (globalThis as Record<string, unknown>).document;
  win.close();
});

function table(): HTMLTableElement {
  const root = document.createElement('div');
  root.innerHTML = '<table><thead><tr><th>Name</th><th align="right">Count</th></tr></thead>'
    + '<tbody><tr><td>a|b, "c"</td><td align="right">2</td></tr></tbody></table>';
  return root.querySelector('table')!;
}

test('wraps each table in a scroller with one copy control', () => {
  const root = table().parentElement!;
  tables.wrapMarkdownTables(root);
  assert.ok(root.querySelector('.md-table > .md-table__scroll > table'));
  assert.equal(root.querySelectorAll('.md-table__copy[aria-haspopup="menu"]').length, 1);
});

test('copies as Markdown with alignment and as CSV with quoting', () => {
  assert.equal(tables.tableToMarkdown(table()), '| Name | Count |\n| --- | ---: |\n| a\\|b, "c" | 2 |');
  assert.equal(tables.tableToCsv(table()), 'Name,Count\n"a|b, ""c""",2');
});
