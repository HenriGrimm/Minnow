/** What an opened tool call shows, parsed from real result formats. */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { formatGroupedGrepOutput } from '../../server/tools/grep.js';
import { renderReadFileWindow } from '../../server/tools/output-cap.js';
import { formatProcessOutput } from '../../server/process-runner.js';
import { formatSearchResults } from '../../server/tools/search-result.js';
import { wrapUntrusted } from '../../src/lib/untrusted.mjs';

const { buildToolView, cleanOutput, parsePatchLines, toolViewText } = await import('../../src/ui/tool-call-view.ts');

describe('files', () => {
  test('parses a directory listing', () => {
    assert.deepEqual(buildToolView('list_directory', { path: 'docs' }, '[dir] plans\n[file] readme.md'),
      { kind: 'listing', dirs: ['plans'], files: ['readme.md'] });
  });

  test('find_files returns a path list, not an empty directory listing', () => {
    assert.deepEqual(buildToolView('find_files', { pattern: '*.ts' }, 'src/a.ts\nsrc/b.ts'),
      { kind: 'paths', paths: ['src/a.ts', 'src/b.ts'] });
  });

  test('a windowed read keeps its real line numbers and says which part it is', () => {
    const file = Array.from({ length: 40 }, (_, i) => `  row ${i + 1}: x`).join('\n');
    const { text } = renderReadFileWindow(file, { relPath: 'a.ts', offset: 11, limit: 5 });
    const view = buildToolView('read_file', { path: 'a.ts' }, text);
    assert.equal(view.start, 11);
    assert.equal(view.text, '  row 11: x\n  row 12: x\n  row 13: x\n  row 14: x\n  row 15: x');
    assert.equal(view.note, 'Lines 11 to 15 of 40');
  });

  test('an unnumbered read from an older chat still shows as code', () => {
    assert.deepEqual(buildToolView('read_file', { path: 'a.ts' }, 'one\ntwo'), { kind: 'code', text: 'one\ntwo', start: 1 });
  });
});

describe('searches', () => {
  const flat = 'src/a.ts:12:const x = 1\nsrc/a.ts:40:const y = 2\nsrc/b.ts:3:const z = 3';

  test('groups matches by file, in both result formats', () => {
    for (const result of [flat, formatGroupedGrepOutput(flat)]) {
      const view = buildToolView('grep', { pattern: 'const' }, result);
      assert.equal(view.kind, 'matches');
      assert.deepEqual(view.groups[0], { path: 'src/a.ts', lines: [{ number: 12, text: 'const x = 1' }, { number: 40, text: 'const y = 2' }] });
      assert.equal(view.groups.length, 2);
    }
  });

  test('marks only the plain words of a pattern', () => {
    const terms = (pattern) => buildToolView('grep', { pattern }, flat).terms;
    assert.deepEqual(terms('flush|send'), ['flush', 'send']);
    assert.deepEqual(terms('\\bsave\\('), ['save(']);
    assert.deepEqual(terms('(a+)+$|const'), ['const']);
  });

  test('reads web results out of their guard', () => {
    const rows = [
      { title: 'First', url: 'https://a.example/x', snippet: 'About a' },
      { title: 'Second', url: 'https://b.example/', snippet: 'About b' },
    ];
    const result = wrapUntrusted(formatSearchResults('Brave', 'q', rows), { source: 'web' });
    assert.deepEqual(buildToolView('web_search', { query: 'q' }, result), { kind: 'web-results', items: rows });
  });
});

describe('commands', () => {
  test('separates output from errors', () => {
    const result = formatProcessOutput('tsc', { code: 2, stdout: 'checking', stderr: 'TS2322' });
    assert.deepEqual(buildToolView('execute_command', { command: 'tsc' }, result),
      { kind: 'shell', command: 'tsc', output: 'checking', errors: 'TS2322', exitCode: 2 });
  });

  test('a silent command has no output', () => {
    const view = buildToolView('execute_command', { command: 'true' }, formatProcessOutput('true', { code: 0, stdout: '', stderr: '' }));
    assert.equal(view.output, '');
    assert.equal(view.errors, '');
  });

  test('drops colour codes and the lines added for the model', () => {
    assert.equal(cleanOutput('\u001b[32mok\u001b[0m\nOne-shot interpreter: bash\n\n[sandboxed: bwrap]'), 'ok');
  });
});

describe('everything else', () => {
  test('a stored record does not repeat what the call already gave', () => {
    const view = buildToolView('issue_add', { title: 'Fix' }, '{"id":"HAR-1","title":"Fix"}');
    assert.deepEqual(view, { kind: 'data', value: { id: 'HAR-1' } });
  });

  test('to-dos come from the stored list, then from the call', () => {
    const todos = [{ text: 'One', status: 'completed' }];
    assert.deepEqual(buildToolView('todo_write', { todos }, '{"progress":"0/0","todos":[]}'), { kind: 'todos', items: todos });
  });

  test('a git diff reads as an edit without its machine headers', () => {
    const diff = 'diff --git a/x.ts b/x.ts\nindex 1..2 100644\n--- a/x.ts\n+++ b/x.ts\n@@ -1,2 +1,2 @@\n keep\n-old\n+new';
    assert.deepEqual(parsePatchLines(diff), [
      { type: 'file', text: 'x.ts' }, { type: 'context', text: 'keep' }, { type: 'remove', text: 'old' }, { type: 'add', text: 'new' },
    ]);
  });

  test('ask_question folds the chosen option into the prompt', () => {
    const args = { questions: [{ id: ' q ', prompt: 'Pick one', options: [{ id: ' a ', label: 'Yes' }, { id: 'b', label: 'No' }] }] };
    const view = buildToolView('ask_question', args, JSON.stringify({ status: 'answered', answers: [{ questionId: 'q', selectedIds: ['a'] }] }));
    assert.equal(view.kind, 'questions');
    assert.deepEqual(view.items[0].options, [{ label: 'Yes', selected: true }, { label: 'No', selected: false }]);
    assert.equal(view.cancelled, false);
    assert.equal(buildToolView('ask_question', args, '{"status":"cancelled"}').cancelled, true);
  });

  test('Copy gives the content without line numbers or wrappers', () => {
    const result = '1: one\n2: two';
    assert.equal(toolViewText(buildToolView('read_file', { path: 'a' }, result), result), 'one\ntwo');
  });
});
