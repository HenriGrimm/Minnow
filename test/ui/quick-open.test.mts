/**
 * Go to file (Mod+P): ranking, :line parsing, and the palette's Files tab.
 */

import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import { Window } from 'happy-dom';

import {
  initCommandPalette,
  isCommandPaletteOpen,
  openCommandPalette,
  openQuickOpen,
  resetCommandPaletteForTests,
  setGlobalPaletteFiles,
} from '../../src/ui/command-palette';
import { registerCommandSource, resetCommandRegistryForTests } from '../../src/ui/command-registry';
import { createQuickOpenSource, parseQuickOpenQuery, rankFilePaths, scoreFilePath } from '../../src/ui/quick-open';

const FILES = ['server.js', 'src/app.ts', 'src/habits.test.js', 'src/lib/habits.js', 'README.md', 'test/server.test.js'];

describe('ranking', () => {
  test('a name match beats a path match, and a prefix beats a later hit', () => {
    assert.deepEqual(rankFilePaths(FILES, 'server'), ['server.js', 'test/server.test.js']);
    assert.equal(rankFilePaths(FILES, 'habits')[0], 'src/lib/habits.js');
    assert.ok(scoreFilePath('src/app.ts', 'app') < scoreFilePath('src/app.ts', 'srcap'));
  });

  test('words can match the folder and the name in any order', () => {
    assert.deepEqual(rankFilePaths(FILES, 'lib habits'), ['src/lib/habits.js']);
    assert.deepEqual(rankFilePaths(FILES, 'src/hab'), ['src/habits.test.js', 'src/lib/habits.js']);
    assert.equal(scoreFilePath('README.md', 'zzz'), Number.POSITIVE_INFINITY);
  });

  test('recent files come first with no query and win close matches', () => {
    assert.deepEqual(rankFilePaths(FILES, '', ['src/app.ts', 'README.md']), ['src/app.ts', 'README.md']);
    assert.equal(rankFilePaths(FILES, 'habits', ['src/habits.test.js'])[0], 'src/habits.test.js');
  });

  test(':line and :line:column are parsed off the end', () => {
    assert.deepEqual(parseQuickOpenQuery('src/app.ts:42'), { text: 'src/app.ts', line: 42, column: undefined });
    assert.deepEqual(parseQuickOpenQuery('app:3:9'), { text: 'app', line: 3, column: 9 });
    assert.deepEqual(parseQuickOpenQuery(':12'), { text: '', line: 12, column: undefined });
    assert.deepEqual(parseQuickOpenQuery('notes'), { text: 'notes' });
  });
});

describe('palette Files tab', () => {
  const windows: Window[] = [];
  afterEach(() => {
    resetCommandPaletteForTests();
    resetCommandRegistryForTests();
    for (const win of windows.splice(0)) win.close();
  });

  function setup(opened: Array<[string, number | undefined]>) {
    const win = new Window({ url: 'https://minnow.local/' });
    windows.push(win);
    (globalThis as { document?: Document }).document = win.document as unknown as Document;
    (globalThis as { window?: Window }).window = win as unknown as Window;
    const doc = win.document as unknown as Document;
    setGlobalPaletteFiles(createQuickOpenSource({
      indexKey: () => '/ws',
      loadIndex: async () => FILES,
      recent: () => ['README.md'],
      activePath: () => 'src/app.ts',
      open: (path, line) => { opened.push([path, line]); },
    }));
    const input = () => doc.querySelector<HTMLInputElement>('.mn-palette__input')!;
    const type = (value: string) => {
      input().value = value;
      input().dispatchEvent(new (win as unknown as typeof globalThis).Event('input', { bubbles: true }));
    };
    const key = (k: string, extra: KeyboardEventInit = {}) =>
      input().dispatchEvent(new (win as unknown as typeof globalThis).KeyboardEvent('keydown', { key: k, bubbles: true, ...extra }));
    const titles = () => [...doc.querySelectorAll('.mn-palette__row .mn-palette__title')].map((n) => n.textContent);
    const selected = () => doc.querySelector('[role="tab"][aria-selected="true"]')?.textContent;
    return { doc, win, input, type, key, titles, selected };
  }

  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

  test('Mod+P opens Files with recent files, Enter opens the top match at :line', async () => {
    const opened: Array<[string, number | undefined]> = [];
    const ui = setup(opened);
    initCommandPalette();
    // Mod is Cmd on macOS and Ctrl elsewhere, as in isQuickOpenChord.
    const apple = /Mac|iPhone|iPad/.test(globalThis.navigator?.platform ?? '');
    ui.doc.dispatchEvent(new (ui.win as unknown as typeof globalThis).KeyboardEvent('keydown', {
      key: 'p', bubbles: true, ...(apple ? { metaKey: true } : { ctrlKey: true }),
    }));
    assert.equal(isCommandPaletteOpen(), true);
    assert.equal(ui.selected(), 'Files');
    await settle();
    assert.deepEqual(ui.titles(), ['README.md']);
    ui.type('habits:12');
    assert.equal(ui.titles()[0], 'habits.js:12');
    assert.equal(ui.doc.querySelector('.mn-palette__detail')?.textContent, 'src/lib');
    ui.key('Enter');
    assert.deepEqual(opened, [['src/lib/habits.js', 12]]);
    assert.equal(isCommandPaletteOpen(), false);
  });

  test('a bare :line jumps in the open file', async () => {
    const opened: Array<[string, number | undefined]> = [];
    const ui = setup(opened);
    openQuickOpen();
    await settle();
    ui.type(':30');
    ui.key('Enter');
    assert.deepEqual(opened, [['src/app.ts', 30]]);
  });

  test('">" switches to commands, and All lists a few files under the commands', async () => {
    const ui = setup([]);
    registerCommandSource('s', () => [{ id: 'srv', title: 'Start server', group: 'Code', run: () => {} }]);
    openQuickOpen();
    await settle();
    ui.type('>serv');
    assert.equal(ui.selected(), 'All');
    assert.deepEqual(ui.titles(), ['Start server']);
    ui.type('serv');
    assert.deepEqual(ui.titles(), ['Start server', 'server.js', 'server.test.js']);
  });

  test('Escape closes the palette even when focus moved elsewhere', async () => {
    const ui = setup([]);
    openCommandPalette();
    const outside = ui.doc.createElement('input');
    ui.doc.body.append(outside);
    outside.focus();
    outside.dispatchEvent(new (ui.win as unknown as typeof globalThis).KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    assert.equal(isCommandPaletteOpen(), false);
  });
});
