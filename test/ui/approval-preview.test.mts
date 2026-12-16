import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { Window } from 'happy-dom';
import { approvalChoiceForKey, approvalPreview, PREVIEW_LINES } from '../../src/ui/approval-preview.ts';

let win: Window;
beforeEach(() => { win = new Window(); Object.assign(globalThis, { window: win, document: win.document }); });
afterEach(async () => { await win.happyDOM.close(); });

const rows = (el: HTMLElement | null) => [...(el?.querySelectorAll('.approval-preview__line') ?? [])].map((row) => row.textContent);

test('a new file shows its path, line count and first 20 lines', () => {
  const content = Array.from({ length: 25 }, (_, i) => `line ${i + 1}`).join('\n');
  const preview = approvalPreview('save_file', { path: 'src/app.ts', content });
  assert.equal(preview?.querySelector('figcaption')?.textContent, 'Writes src/app.ts · 25 lines');
  const shown = rows(preview);
  assert.equal(shown.length, PREVIEW_LINES + 1);
  assert.equal(shown[0], '+ line 1');
  assert.equal(shown.at(-1), '… 5 more lines');
});

test('a replacement shows the removed and added lines', () => {
  const preview = approvalPreview('replace_text_in_file', { path: 'a.ts', search: 'const a = 1;\nconst b = 2;', replace: 'const a = 3;' });
  assert.equal(preview?.querySelector('figcaption')?.textContent, 'Changes a.ts');
  assert.deepEqual(rows(preview), ['- const a = 1;', '- const b = 2;', '+ const a = 3;']);
  assert.ok(preview?.querySelector('.approval-preview__line--del'));
  assert.ok(preview?.querySelector('.approval-preview__line--add'));
});

test('a patch keeps its own +/- lines; a command says where it runs', () => {
  const patch = approvalPreview('apply_patch', { patch: '--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new\n' });
  assert.deepEqual(rows(patch), ['  --- a/x', '  +++ b/x', '  @@ -1 +1 @@', '- old', '+ new']);
  const command = approvalPreview('execute_command', { command: 'npm test' }, '/repo');
  assert.equal(command?.querySelector('figcaption')?.textContent, 'Runs in /repo');
  assert.deepEqual(rows(command), ['  npm test']);
  assert.equal(approvalPreview('execute_command', { command: 'ls', cwd: 'packages/api' }, '/repo')?.querySelector('figcaption')?.textContent, 'Runs in packages/api');
  assert.equal(approvalPreview('read_file', { path: 'a.ts' }), null);
});

test('1, 2 and 3 answer the card, but not while typing or with modifiers', () => {
  const button = document.createElement('button');
  const input = document.createElement('input');
  const key = (k: string, target: HTMLElement, mods: Partial<KeyboardEvent> = {}) =>
    approvalChoiceForKey({ key: k, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, target, ...mods } as KeyboardEvent);
  assert.equal(key('1', button as unknown as HTMLElement), 1);
  assert.equal(key('3', button as unknown as HTMLElement), 3);
  assert.equal(key('2', input as unknown as HTMLElement), null);
  assert.equal(key('1', button as unknown as HTMLElement, { ctrlKey: true }), null);
  assert.equal(key('4', button as unknown as HTMLElement), null);
});
