/**
 * Per-tool row presentation: action word, target, outcome measurement, structured bodies.
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

const {
  buildToolRow,
  buildToolArgFields,
  buildFriendlyToolBody,
  describeToolFailure,
  extractProcessStdout,
  getToolAction,
  getToolIcon,
} = await import('../../src/ui/tool-call-presentation.ts');

describe('buildToolRow', () => {
  test('apply_patch shows a file path and edit icon instead of raw patch syntax', () => {
    const patch = '*** Begin Patch\r\n*** Add File: test/sim/save.test.ts\r\n+const saved = true;\r\n*** End Patch';
    const row = buildToolRow('apply_patch', { patch }, 'done', 'Applied patch:\nAdd: test/sim/save.test.ts');
    assert.equal(getToolIcon('apply_patch'), 'edit');
    assert.deepEqual(row, {
      action: 'Patch', target: 'test/sim/save.test.ts', targetKind: 'path',
      outcome: 'applied', outcomeTone: 'neutral',
    });
    assert.deepEqual(buildToolArgFields('apply_patch', { patch }), [
      { label: 'patch', value: patch, block: true },
    ]);
  });

  test('apply_patch summarizes multiple files and shows rename destinations', () => {
    const rename = '*** Begin Patch\n*** Update File: src/old.ts\n*** Move to: lib/new.ts\n@@\n-old\n+new\n*** End Patch';
    assert.equal(buildToolRow('apply_patch', { patch: rename }, 'running').target, 'lib/new.ts');
    const multi = '*** Begin Patch\n*** Delete File: old.ts\n*** Add File: new.ts\n+new\n*** End Patch';
    const row = buildToolRow('apply_patch', { patch: multi }, 'running');
    assert.equal(row.target, '2 files');
    assert.equal(row.targetKind, 'text');
  });

  test('invalid apply_patch input stays out of the summary and remains inspectable', () => {
    const patch = '*** Begin Patch\n*** Update File: a.ts\nno hunk';
    const row = buildToolRow('apply_patch', { patch }, 'failed', 'Error: Update requires at least one @@ hunk');
    assert.equal(row.target, undefined);
    assert.equal(row.outcome, 'failed');
    assert.equal(buildToolArgFields('apply_patch', { patch })[0].value, patch);
  });

  test('list_directory shows the path while running, no outcome yet', () => {
    const row = buildToolRow('list_directory', { path: 'documentation/plans' }, 'running');
    assert.equal(row.action, 'List');
    assert.equal(row.target, 'documentation/plans');
    assert.equal(row.targetKind, 'path');
    assert.equal(row.outcome, undefined);
  });

  test('list_directory counts entries with correct plurals', () => {
    const row = buildToolRow(
      'list_directory',
      { path: 'docs' },
      'done',
      '[dir] plans\n[file] a.md\n[file] b.md',
    );
    assert.equal(row.outcome, '1 folder · 2 files');
  });

  test('empty directory reads as empty, not "0 files"', () => {
    const row = buildToolRow('list_directory', { path: '.' }, 'done', '(empty directory)');
    assert.equal(row.target, 'workspace root');
    assert.equal(row.outcome, 'empty');
  });

  test('read_file measures lines', () => {
    const row = buildToolRow('read_file', { path: 'a/b/c.ts' }, 'done', 'one\ntwo\nthree\n');
    assert.equal(row.action, 'Read');
    assert.equal(row.target, 'a/b/c.ts');
    assert.equal(row.outcome, '3 lines');
  });

  test('read_file_range folds the line range into the target', () => {
    const row = buildToolRow(
      'read_file_range',
      { path: 'src/app.ts', start_line: 10, end_line: 20 },
      'running',
    );
    assert.equal(row.target, 'src/app.ts:10-20');
  });

  test('execute_command reports the exit code', () => {
    const row = buildToolRow(
      'execute_command',
      { command: 'npm test' },
      'done',
      'npm test (exit 0)\n\nstdout:\nok',
    );
    assert.equal(row.action, 'Run');
    assert.equal(row.target, 'npm test');
    assert.equal(row.targetKind, 'code');
    assert.equal(row.outcome, 'exit 0');
  });

  test('git_log counts commits from the stdout wrapper', () => {
    const result =
      'git log --oneline -n 5 (exit 0)\n\nstdout:\nc00ee39 docs: wave checklist\na1b2c3d fix: thing';
    assert.equal(buildToolRow('git_log', { count: 5 }, 'done', result).outcome, '2 commits');
  });

  test('git_status summarizes the working tree', () => {
    const result = '## main\n M src/a.ts\n?? src/b.ts';
    assert.equal(
      buildToolRow('git_status', {}, 'done', result).outcome,
      '1 modified · 1 untracked',
    );
  });

  test('git_status on a clean tree says clean', () => {
    assert.equal(buildToolRow('git_status', {}, 'done', '## main').outcome, 'clean');
  });

  test('grep counts matches and files', () => {
    const result = 'src/a.ts:12:const x = 1\nsrc/a.ts:40:const y = 2\nsrc/b.ts:3:const z = 3';
    const row = buildToolRow('grep', { pattern: 'const' }, 'done', result);
    assert.equal(row.target, 'const');
    assert.equal(row.outcome, '3 matches · 2 files');
  });

  test('grep with no hits says so instead of showing the sentence', () => {
    const row = buildToolRow('grep', { pattern: 'zzz' }, 'done', 'No matches for "zzz" under src');
    assert.equal(row.outcome, 'no matches');
  });

  test('find_files counts paths', () => {
    const row = buildToolRow('find_files', { pattern: '**/*.ts' }, 'done', 'a.ts\nb.ts');
    assert.equal(row.outcome, '2 files');
  });

  test('ask_question shows the prompt, never raw JSON', () => {
    const args = {
      questions: [{ id: 'q', prompt: 'Ask a few clarifying questions?', options: [] }],
    };
    const row = buildToolRow('ask_question', args, 'running');
    assert.equal(row.action, 'Ask');
    assert.equal(row.target, 'Ask a few clarifying questions?');
    assert.ok(!row.target.includes('{'));
  });

  test('failure carries a plain-language outcome in danger tone', () => {
    const row = buildToolRow(
      'read_file',
      { path: 'test/missing.md' },
      'failed',
      "Error: ENOENT: no such file or directory, stat 'C:\\p\\test\\missing.md'",
    );
    assert.equal(row.outcome, 'not found');
    assert.equal(row.outcomeTone, 'danger');
  });

  test('run_impeccable detect findings are a count, not a failure outcome', () => {
    const result =
      'Error: impeccable detect exited 2\n3 anti-patterns found.\nline 6: [design-system-color] text color';
    const row = buildToolRow(
      'run_impeccable',
      { command: 'detect', target: 'tool-test/impeccable-probe' },
      'done',
      result,
    );
    assert.equal(row.action, 'Design pass');
    assert.equal(row.target, 'tool-test/impeccable-probe');
    assert.equal(row.outcome, '3 anti-patterns');
    assert.equal(row.outcomeTone, 'neutral');
  });

  test('unknown tool falls back to spaced snake_case with no invented outcome', () => {
    const row = buildToolRow('my_custom_tool', {}, 'done', '{"ok":true,"data":[1,2,3]}');
    assert.equal(row.action, 'my custom tool');
    assert.equal(row.outcome, undefined);
  });
});

describe('getToolIcon / getToolAction', () => {
  test('file tools no longer share one folder glyph', () => {
    assert.equal(getToolIcon('list_directory'), 'folder');
    assert.equal(getToolIcon('read_file'), 'fileText');
    assert.equal(getToolIcon('save_file'), 'save');
    assert.equal(getToolIcon('delete_path'), 'trash');
  });

  test('unknown tools fall back to a category glyph', () => {
    assert.equal(getToolIcon('totally_unknown'), 'tools');
  });

  test('actions are verb-first where there is a target', () => {
    assert.equal(getToolAction('execute_command'), 'Run');
    assert.equal(getToolAction('git_commit'), 'Commit');
    assert.equal(getToolAction('replace_text_in_file'), 'Edit');
  });
});

describe('step labels never show raw ids', () => {
  const UUID = '3f2a9b1c-7d4e-4f6a-9b2c-1e5d8a7f6c3b';
  const TAB = '9c1e4b2a-1111-4222-8333-944455556666';

  test('no catalog tool turns an id or surface argument into its label', async () => {
    const { BUILT_IN_TOOLS } = await import('../../server/tools/builtin-catalog.js');
    const leaks = [];
    for (const tool of BUILT_IN_TOOLS) {
      const props = tool.definition?.function?.parameters?.properties ?? {};
      const args = {};
      for (const [key, schema] of Object.entries(props)) {
        if (schema?.type !== 'string') continue;
        if (key === 'surface') args[key] = 'agent';
        else if (/(^|_)id$|Id$|^uid$/.test(key)) args[key] = UUID;
      }
      if (!Object.keys(args).length) continue;
      for (const phase of ['running', 'done']) {
        const row = buildToolRow(tool.id, args, phase, phase === 'done' ? 'ok' : undefined);
        if (row.target && (row.target.includes('3f2a') || row.target === 'agent')) leaks.push(`${tool.id}: ${row.action} ${row.target}`);
      }
    }
    assert.deepEqual(leaks, []);
  });

  test('a stop names the command it stopped, or says "Stop command"', () => {
    const unknown = buildToolRow('stop_background_command', { run_id: UUID }, 'done', 'Stopped');
    assert.equal(unknown.action, 'Stop command');
    assert.equal(unknown.target, undefined);
    const resolve = (kind, id) => (kind === 'run' && id === UUID ? 'npm run dev' : undefined);
    const known = buildToolRow('stop_command', { run_id: UUID }, 'done', 'Stopped', resolve);
    assert.equal(known.action, 'Stop');
    assert.equal(known.target, 'npm run dev');
    assert.equal(known.targetKind, 'code');
    assert.equal(buildToolRow('read_command_log', { run_id: UUID }, 'done', 'log', resolve).target, 'npm run dev');
  });

  test('execute_command with stop says Stop, not Run', () => {
    const resolve = (kind) => (kind === 'run' ? 'npm run dev' : undefined);
    const row = buildToolRow('execute_command', { stop: true, run_id: UUID }, 'done', 'Stopped', resolve);
    assert.equal(row.action, 'Stop');
    assert.equal(row.target, 'npm run dev');
    assert.equal(buildToolRow('execute_command', { stop: true, run_id: UUID }, 'running').action, 'Stop command');
  });

  test('browser steps name the page or selector, never the tab id or surface', () => {
    const resolve = (kind, id) => (kind === 'tab' && id === TAB ? 'localhost:5173/settings' : undefined);
    assert.equal(buildToolRow('browser_screenshot', { surface: 'agent', tab_id: TAB }, 'done', 'ok', resolve).target, 'localhost:5173/settings');
    assert.equal(buildToolRow('browser_screenshot', { surface: 'agent', tab_id: TAB }, 'done', 'ok').target, undefined);
    assert.equal(buildToolRow('browser_click', { surface: 'agent', tab_id: TAB, selector: '#submit' }, 'done', 'ok', resolve).target, '#submit');
    assert.equal(buildToolRow('browser_navigate', { surface: 'agent', tab_id: TAB, url: 'http://localhost:5173/' }, 'running').target, 'http://localhost:5173/');
  });

  test('sub-agent and chat handles resolve to their titles', () => {
    const resolve = (kind) => (kind === 'agent' ? 'Fix login tests' : kind === 'chat' ? 'Review auth' : undefined);
    assert.equal(buildToolRow('cancel_sub_agent', { run_id: UUID }, 'done', 'ok', resolve).target, 'Fix login tests');
    assert.equal(buildToolRow('chat_wait', { chat_id: UUID }, 'done', 'ok', resolve).target, 'Review auth');
  });

  test('id-shaped values are dropped, readable ids are kept', () => {
    assert.equal(buildToolRow('memory_read', { id: UUID }, 'done', 'ok').target, undefined);
    assert.equal(buildToolRow('memory_read', { id: 'run_01hx7k2m9q4f8z3c' }, 'done', 'ok').target, undefined);
    assert.equal(buildToolRow('load_skill', { id: 'git-commit' }, 'done', 'ok').target, 'git-commit');
    assert.equal(buildToolRow('issue_update', { issue_id: 'ISS-12', status: 'done' }, 'done', 'ok').target, 'ISS-12');
  });

  test('tools without a hand-written verb still read as verbs', () => {
    assert.equal(getToolAction('browser_reserve_tab'), 'Reserve tab');
    assert.equal(getToolAction('browser_release_tab'), 'Release tab');
    assert.equal(getToolAction('issue_search'), 'Search issues');
    assert.equal(getToolAction('issue_comment'), 'Comment on issue');
    assert.equal(getToolAction('chat_create'), 'New chat');
  });
});

describe('describeToolFailure', () => {
  test('translates ENOENT into words a user can act on', () => {
    const { short, sentence } = describeToolFailure(
      "Error: ENOENT: no such file or directory, stat 'C:\\p\\test\\sample.md'",
    );
    assert.equal(short, 'not found');
    assert.match(sentence, /^File or folder not found: /);
    assert.ok(!sentence.includes('ENOENT'));
  });

  test('translates permission errors', () => {
    assert.equal(describeToolFailure('Error: EACCES: permission denied').short, 'denied');
  });

  test('falls back to the first line rather than a stack', () => {
    const { short, sentence } = describeToolFailure('Error: something odd happened\n  at foo()');
    assert.equal(short, 'failed');
    assert.equal(sentence, 'something odd happened');
  });
});

describe('buildToolArgFields', () => {
  test('drops arguments the row already showed', () => {
    assert.deepEqual(buildToolArgFields('read_file', { path: 'a.ts' }), []);
    assert.deepEqual(buildToolArgFields('execute_command', { command: 'ls' }), []);
  });

  test('keeps the remainder as readable pairs', () => {
    const fields = buildToolArgFields('read_file', { path: 'a.ts', max_bytes: 2048 });
    assert.deepEqual(fields, [{ label: 'max bytes', value: '2048', block: false }]);
  });

  test('structured values become blocks, not inline JSON', () => {
    const [field] = buildToolArgFields('some_tool', { config: { a: 1 } });
    assert.equal(field.label, 'config');
    assert.equal(field.block, true);
    assert.match(field.value, /"a": 1/);
  });

  test('the argument the generic resolver used as the target is not repeated', () => {
    const args = { action: 'restart', id: 'primary' };
    assert.equal(buildToolRow('manage_dev_servers', args, 'running').target, 'restart');
    assert.deepEqual(
      buildToolArgFields('manage_dev_servers', args).map((f) => f.label),
      ['id'],
    );
  });
});

describe('buildFriendlyToolBody', () => {
  test('parses a directory listing', () => {
    const body = buildFriendlyToolBody('list_directory', { path: 'docs' }, '[dir] plans\n[file] readme.md', false);
    assert.equal(body?.kind, 'listing');
    assert.deepEqual(body.dirs, ['plans']);
    assert.deepEqual(body.files, ['readme.md']);
  });

  test('find_files returns a path list, not an empty directory listing', () => {
    const body = buildFriendlyToolBody('find_files', { pattern: '*.ts' }, 'src/a.ts\nsrc/b.ts', false);
    assert.equal(body?.kind, 'paths');
    assert.deepEqual(body.paths, ['src/a.ts', 'src/b.ts']);
  });

  test('grep groups matches by file', () => {
    const result = 'src/a.ts:12:const x = 1\nsrc/a.ts:40:const y = 2\nsrc/b.ts:3:const z = 3';
    const body = buildFriendlyToolBody('grep', { pattern: 'const' }, result, false);
    assert.equal(body?.kind, 'matches');
    assert.equal(body.groups.length, 2);
    assert.equal(body.groups[0].path, 'src/a.ts');
    assert.equal(body.groups[0].lines.length, 2);
  });

  test('ask_question folds the chosen option into the prompt card', () => {
    const args = {
      questions: [
        {
          id: ' q ',
          prompt: 'Pick one',
          options: [
            { id: ' a ', label: 'Yes' },
            { id: 'b', label: 'No' },
          ],
        },
      ],
    };
    const result = JSON.stringify({
      status: 'answered',
      answers: [{ questionId: 'q', selectedIds: ['a'] }],
    });
    const body = buildFriendlyToolBody('ask_question', args, result, false);
    assert.equal(body?.kind, 'questions');
    assert.equal(body.items[0].prompt, 'Pick one');
    assert.deepEqual(body.items[0].options, [
      { label: 'Yes', selected: true },
      { label: 'No', selected: false },
    ]);
    assert.equal(body.cancelled, false);
  });

  test('ask_question marks a cancelled round', () => {
    const args = { questions: [{ id: 'q', prompt: 'Pick one', options: [] }] };
    const body = buildFriendlyToolBody('ask_question', args, '{"status":"cancelled"}', false);
    assert.equal(body.cancelled, true);
  });

  test('shell body keeps output and exit code', () => {
    const body = buildFriendlyToolBody(
      'execute_command',
      { command: 'npm test' },
      'npm test (exit 0)\n\nstdout:\nok\n',
      false,
    );
    assert.equal(body?.kind, 'shell');
    assert.equal(body.output.trim(), 'ok');
    assert.equal(body.exitCode, 0);
  });

  test('read_file preview reports how much was withheld', () => {
    const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n');
    const body = buildFriendlyToolBody('read_file', { path: 'a.ts' }, lines, false);
    assert.equal(body?.kind, 'text');
    assert.equal(body.lines.length, 14);
    assert.equal(body.truncated, 6);
  });

  test('failed runs get no structured body', () => {
    assert.equal(buildFriendlyToolBody('read_file', { path: 'a.ts' }, 'Error: ENOENT', true), null);
  });
});

describe('extractProcessStdout', () => {
  test('returns null when the marker is missing', () => {
    assert.equal(extractProcessStdout('plain text'), null);
  });
});
