/**
 * Tool result bubbles show GitHub-style +/− badges.
 */

import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import { Window } from 'happy-dom';

const { renderToolCall, renderToolResult } = await import('../../src/ui/tool-messages.ts');

function setupDom() {
  const window = new Window();
  globalThis.window = window;
  globalThis.document = window.document;
  globalThis.HTMLElement = window.HTMLElement;
  globalThis.Node = window.Node;
  document.body.innerHTML = '<main id="chatArea"></main>';
  return window;
}

describe('renderToolResult codeChange badge', () => {
  /** @type {import('happy-dom').Window | undefined} */
  let window;

  afterEach(() => {
    window?.close();
    window = undefined;
  });

  test('shows + and − on success', () => {
    window = setupDom();
    const wrap = renderToolCall('save_file', { path: 'a.ts' });
    renderToolResult(wrap, 'Saved a.ts', undefined, undefined, {
      additions: 12,
      deletions: 3,
      path: 'a.ts',
    });
    const badge = wrap.querySelector('.tool-call-code-change');
    assert.ok(badge);
    assert.equal(badge.querySelector('.tool-call-code-change__add')?.textContent, '+12');
    assert.equal(badge.querySelector('.tool-call-code-change__del')?.textContent, '−3');
  });

  test('hides badge on error result', () => {
    window = setupDom();
    const wrap = renderToolCall('save_file', { path: 'a.ts' });
    renderToolResult(wrap, 'Error: denied', undefined, undefined, {
      additions: 5,
      deletions: 0,
    });
    assert.equal(wrap.querySelector('.tool-call-code-change'), null);
  });

  test('failed file mutation exposes malformed input alongside the output', () => {
    window = setupDom();
    const rawInput = '{"path":"a.ts","content":"unterminated';
    const wrap = renderToolCall('save_file', rawInput);
    renderToolResult(wrap, 'Error: Tool arguments were not valid JSON.', undefined, rawInput, undefined, { showFailure: true });

    assert.match(wrap.querySelector('.tool-call-error')?.textContent ?? '', /not valid JSON/);
    assert.equal(wrap.querySelector('.tool-code code')?.textContent, rawInput);
  });

  test('unwraps malformed input from persisted tool calls', () => {
    window = setupDom();
    const rawInput = '{"path":"a.ts","content":"unterminated';
    const wrap = renderToolCall('save_file', { _raw: rawInput });
    renderToolResult(
      wrap,
      'Error: Tool arguments were not valid JSON.',
      undefined,
      { _raw: rawInput },
      undefined,
      { showFailure: true },
    );

    assert.equal(wrap.querySelector('.tool-code code')?.textContent, rawInput);
  });

  test('hides badge when stats are zero', () => {
    window = setupDom();
    const wrap = renderToolCall('move_file', {});
    renderToolResult(wrap, 'Moved', undefined, undefined, {
      additions: 0,
      deletions: 0,
    });
    assert.equal(wrap.querySelector('.tool-call-code-change'), null);
  });

  test('renders unified diff panel when diffLines present', () => {
    window = setupDom();
    const wrap = renderToolCall('save_file', { path: 'a.ts' });
    renderToolResult(wrap, 'Saved', undefined, undefined, {
      additions: 1,
      deletions: 1,
      path: 'a.ts',
      diffLines: [
        { type: 'unchanged', text: 'keep' },
        { type: 'remove', text: 'old' },
        { type: 'add', text: 'new' },
      ],
    });
    const panel = wrap.querySelector('.tool-diff');
    assert.ok(panel);
    assert.equal(panel.querySelector('.tool-diff__row--context .tool-diff__text')?.textContent, 'keep');
    assert.equal(panel.querySelector('.tool-diff__row--remove .tool-diff__number')?.textContent, '2');
    assert.equal(panel.querySelector('.tool-diff__row--add .tool-diff__text')?.textContent, 'new');
    // "Saved" only repeats the row, so the edit stands alone.
    assert.doesNotMatch(wrap.querySelector('.tool-call-body')?.textContent ?? '', /Saved/);
  });

  test('badge replaces the text outcome rather than sitting beside it', () => {
    window = setupDom();
    const wrap = renderToolCall('save_file', { path: 'a.ts' });
    renderToolResult(wrap, 'Saved a.ts', undefined, undefined, {
      additions: 4,
      deletions: 0,
      path: 'a.ts',
    });
    const outcome = wrap.querySelector('.tool-call-outcome');
    assert.ok(outcome.querySelector('.tool-call-code-change'));
    assert.equal(outcome.textContent, '+4');
  });
});

describe('renderToolCall row zones', () => {
  /** @type {import('happy-dom').Window | undefined} */
  let window;

  afterEach(() => {
    window?.close();
    window = undefined;
  });

  test('non-file tool leads with its action word', () => {
    window = setupDom();
    const wrap = renderToolCall('web_search', { query: 'oklch' });
    assert.equal(wrap.querySelector('.tool-call-action')?.textContent, 'Search web');
    assert.equal(wrap.querySelector('.tool-call-target')?.textContent, 'oklch');
  });

  test('unknown tool falls back to spaced snake_case', () => {
    window = setupDom();
    const wrap = renderToolCall('my_custom_tool', {});
    assert.equal(wrap.querySelector('.tool-call-action')?.textContent, 'my custom tool');
  });

  test('paths split so the file name survives truncation', () => {
    window = setupDom();
    const wrap = renderToolCall('read_file', { path: 'src/ui/tool-messages.ts' });
    const target = wrap.querySelector('.tool-call-target');
    assert.ok(target?.classList.contains('tool-call-target--path'));
    assert.equal(target.querySelector('.tool-call-target__dir')?.textContent, 'src/ui/');
    assert.equal(target.querySelector('.tool-call-target__base')?.textContent, 'tool-messages.ts');
  });

  test('running rows show a spinner and no outcome', () => {
    window = setupDom();
    const wrap = renderToolCall('read_file', { path: 'a.ts' });
    assert.ok(wrap.querySelector('.tool-call-status .tool-call-spinner'));
    assert.ok(wrap.querySelector('.tool-call-outcome')?.classList.contains('hidden'));
  });

  test('settled rows swap the spinner for the tool glyph and a measurement', () => {
    window = setupDom();
    const wrap = renderToolCall('read_file', { path: 'a.ts' });
    renderToolResult(wrap, 'one\ntwo\nthree');
    assert.equal(wrap.querySelector('.tool-call-spinner'), null);
    assert.ok(wrap.querySelector('.tool-call-status .tool-call-icon'));
    assert.equal(wrap.querySelector('.tool-call-outcome')?.textContent, '3 lines');
  });

  test('failures read as words, with no status pill or check glyph', () => {
    window = setupDom();
    const wrap = renderToolCall('read_file', { path: 'test/missing.md' });
    renderToolResult(wrap, "Error: ENOENT: no such file or directory, stat 'test/missing.md'",
      undefined, undefined, undefined, { showFailure: true });
    assert.equal(wrap.hidden, false);
    const outcome = wrap.querySelector('.tool-call-outcome');
    assert.equal(outcome?.textContent, 'not found');
    assert.ok(outcome?.classList.contains('tool-call-outcome--danger'));
    assert.ok(!wrap.querySelector('.tool-call-status-label'));
    assert.match(
      wrap.querySelector('.tool-call-error')?.textContent ?? '',
      /^File or folder not found/,
    );
  });

  test('an opened call never offers a raw view', () => {
    window = setupDom();
    const wrap = renderToolCall('list_directory', { path: 'docs' });
    renderToolResult(wrap, '[dir] plans\n[file] readme.md');
    const body = wrap.querySelector('.tool-call-body');
    assert.equal(body.querySelectorAll('details').length, 0);
    assert.doesNotMatch(body.textContent, /raw|\[dir\]/i);
    assert.deepEqual([...body.querySelectorAll('.tool-item')].map((row) => row.textContent), ['plans', 'readme.md']);
    assert.ok(body.querySelector('button[aria-label="Copy this result"]'));
  });

  test('plain text results show once, as text', () => {
    window = setupDom();
    const wrap = renderToolCall('web_search', { query: 'oklch' });
    renderToolResult(wrap, 'some results');
    assert.equal(wrap.querySelector('.tool-prose')?.textContent, 'some results');
  });

  test('a long command keeps its last lines in view and expands in place', () => {
    window = setupDom();
    const wrap = renderToolCall('execute_command', { command: 'npm test' });
    const lines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
    renderToolResult(wrap, `npm test (exit 1)\n\nstdout:\n${lines.join('\n')}\n\nstderr:\n1 test failed`);
    const output = wrap.querySelector('.tool-term__output');
    assert.equal(wrap.querySelector('.tool-term__input')?.textContent, 'npm test');
    assert.equal(output.textContent.split('\n').length, 12);
    assert.match(output.textContent, /line 40$/);
    assert.equal(wrap.querySelector('.tool-term__output--error')?.textContent, '1 test failed');
    const more = wrap.querySelector('.tool-view-more');
    assert.equal(more.textContent, 'Show 28 earlier lines');
    more.click();
    assert.equal(output.textContent.split('\n').length, 40);
    assert.equal(more.textContent, 'Show less');
    assert.equal(more.getAttribute('aria-expanded'), 'true');
    more.click();
    assert.equal(output.textContent.split('\n').length, 12);
  });

  test('JSON results read as labels and tables, never as JSON', () => {
    window = setupDom();
    const wrap = renderToolCall('mcp__linear__list_issues', { team: 'Harbor' });
    renderToolResult(wrap, JSON.stringify({
      team: 'Harbor',
      hasNextPage: false,
      issues: [{ id: 'HAR-1', title: 'Notes lost' }, { id: 'HAR-2', title: 'Retry sends' }],
    }));
    const body = wrap.querySelector('.tool-call-body');
    assert.doesNotMatch(body.textContent, /[{}"]/);
    assert.deepEqual([...body.querySelectorAll('.tool-data__key')].map((key) => key.textContent), ['Has next page', 'Issues']);
    assert.equal(body.querySelectorAll('.tool-data__table tbody tr').length, 2);
  });

  test('text from outside cannot become markup or a script link', () => {
    window = setupDom();
    const wrap = renderToolCall('web_search', { query: 'x' });
    renderToolResult(wrap, 'Tavily search results for "x":\n\n1. <img src=x onerror=alert(1)>\n   https://example.com/a\n   <b>hi</b>');
    const body = wrap.querySelector('.tool-call-body');
    assert.equal(body.querySelector('img, b'), null);
    const link = body.querySelector('.tool-web__title');
    assert.equal(link.getAttribute('href'), 'https://example.com/a');
    assert.equal(link.rel, 'noopener noreferrer');
  });

  test('file card links the path and opens by default', () => {
    window = setupDom();
    const wrap = renderToolCall('save_file', { path: 'src/wait-for-vite.mjs' });
    const target = wrap.querySelector('.tool-call-target--file-link');
    assert.equal(wrap.querySelector('.tool-call-action')?.textContent, 'Write');
    assert.equal(target?.textContent, 'wait-for-vite.mjs');
    assert.equal(target?.tagName, 'BUTTON');
    assert.equal(wrap.dataset.filePath, 'src/wait-for-vite.mjs');
  });

  test('file card is open by default with file-card classes', () => {
    window = setupDom();
    const wrap = renderToolCall('save_file', { path: 'src/wait-for-vite.mjs' });
    const details = wrap.querySelector('.tool-call-details');
    assert.ok(wrap.classList.contains('tool-call-msg--file'));
    assert.ok(details?.classList.contains('tool-call-details--file'));
    assert.equal(details?.open, true);
  });

  test('an edit across files heads each one with a link that opens it', () => {
    window = setupDom();
    const wrap = renderToolCall('save_file', { path: 'src/wait-for-vite.mjs' });
    renderToolResult(wrap, 'Saved', undefined, undefined, {
      additions: 1,
      deletions: 0,
      path: 'src/wait-for-vite.mjs',
      files: [
        { path: 'src/a.mjs', additions: 1, deletions: 0, diffLines: [{ type: 'add', text: 'one' }] },
        { path: 'src/b.mjs', additions: 1, deletions: 0, diffLines: [{ type: 'add', text: 'two' }] },
      ],
    });
    const heads = [...wrap.querySelectorAll('button.tool-diff__file')];
    assert.deepEqual(heads.map((head) => head.getAttribute('aria-label')), ['Open src/a.mjs', 'Open src/b.mjs']);
  });

  test('file card shows diff on result', () => {
    window = setupDom();
    const wrap = renderToolCall('save_file', { path: 'src/wait-for-vite.mjs' });
    renderToolResult(wrap, 'Saved', undefined, undefined, {
      additions: 2,
      deletions: 1,
      path: 'src/wait-for-vite.mjs',
      diffLines: [
        { type: 'remove', text: 'old line' },
        { type: 'add', text: 'new line' },
      ],
    });
    const panel = wrap.querySelector('.tool-diff');
    assert.ok(panel);
    assert.equal(wrap.querySelector('.tool-call-target')?.textContent, 'wait-for-vite.mjs');
    const badge = wrap.querySelector('.tool-call-code-change');
    assert.equal(badge?.querySelector('.tool-call-code-change__add')?.textContent, '+2');
    assert.equal(badge?.querySelector('.tool-call-code-change__del')?.textContent, '−1');
  });

  test('browser screenshot shows a tile outside the row disclosure, with the session token', () => {
    window = setupDom();
    window.__MINNOW_SESSION_TOKEN__ = 'test-session-token';
    const wrap = renderToolCall('browser_screenshot', {});
    renderToolResult(wrap, 'Screenshot saved: abc.png', [
      {
        type: 'image',
        url: '/api/browser/screenshot/abc',
        mime: 'image/png',
        alt: 'Browser screenshot',
      },
    ]);
    const grid = wrap.querySelector(':scope > .tool-call-shots');
    const tile = grid?.querySelector('.chat-shot');
    assert.ok(tile, 'tile is a direct child grid of the row, not inside the collapsed body');
    assert.equal(tile.dataset.shotUrl, '/api/browser/screenshot/abc');
    assert.match(tile.querySelector('img')?.getAttribute('src') ?? '', /token=test-session-token/);
    assert.equal(wrap.querySelector('.tool-call-body .chat-shot'), null);
    assert.equal(wrap.querySelector('a[target="_blank"]'), null);
  });

  test('a failed screenshot call shows no tile', () => {
    window = setupDom();
    const wrap = renderToolCall('browser_screenshot', {});
    renderToolResult(wrap, 'Error: screenshot not captured', [
      { type: 'image', url: '/api/browser/screenshot/abc', mime: 'image/png' },
    ], undefined, undefined, { showFailure: true });
    assert.equal(wrap.querySelector('.chat-shot'), null);
  });

  test('run_impeccable detect exit 2 paints as success, not failed', () => {
    window = setupDom();
    const wrap = renderToolCall('run_impeccable', {
      command: 'detect',
      target: 'tool-test/impeccable-probe',
    });
    const result =
      'Error: impeccable detect exited 2\n3 anti-patterns found.\nline 6: [design-system-color] red';
    renderToolResult(wrap, result, undefined, {
      command: 'detect',
      target: 'tool-test/impeccable-probe',
    });
    assert.ok(wrap.classList.contains('tool-call-msg--ok'));
    assert.ok(!wrap.classList.contains('tool-call-msg--fail'));
    assert.equal(wrap.querySelector('.tool-call-error'), null);
    assert.equal(wrap.querySelector('.tool-call-outcome')?.textContent, '3 anti-patterns');
    const raw = wrap.querySelector('.tool-call-body')?.textContent ?? '';
    assert.doesNotMatch(raw, /exited 2/);
    assert.match(raw, /3 anti-patterns found/);
  });
});
