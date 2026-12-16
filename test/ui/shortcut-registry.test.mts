/**
 * One shortcut registry: the `?` sheet and Settings read it, and the manual's
 * reference page must document exactly the chords it lists.
 */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { formatChord, SHORTCUTS, shortcutCatalog } from '../../src/ui/shortcut-catalog.ts';
import { GLOBAL_KEYBOARD_SHORTCUTS } from '../../src/ui/shell-keyboard-help.ts';

const ARROWS: Record<string, string> = { '↑': 'arrowup', '↓': 'arrowdown', '←': 'arrowleft', '→': 'arrowright' };

function norm(chord: string): string {
  let out = chord.replace(/\\\\/g, '\\');
  for (const [glyph, name] of Object.entries(ARROWS)) out = out.replaceAll(glyph, name);
  out = out.toLowerCase().replace(/\besc\b/, 'escape').replace(/\bspace\b/, ' ');
  return out === 'shift+?' ? '?' : out;
}

/** Chords in bold in the first column of the manual's tables. */
function documentedChords(): Set<string> {
  const page = readFileSync(new URL('../../documentation/manual/reference/keyboard-shortcuts.md', import.meta.url), 'utf8');
  const chords = new Set<string>();
  for (const line of page.split('\n')) {
    if (!line.startsWith('| **')) continue;
    const cell = line.split(' | ')[0];
    for (const [, bold] of cell.matchAll(/\*\*(.+?)\*\*/g)) {
      const parts = /^[A-Z](?: [A-Z])+$/.test(bold) ? bold.split(' ') : bold.split(' / ');
      for (const part of parts) chords.add(norm(part.trim()));
    }
  }
  return chords;
}

function registryChords(): Set<string> {
  const chords = new Set<string>();
  for (const def of SHORTCUTS) {
    for (const chord of [...def.keys, ...(def.mac ?? [])]) chords.add(norm(chord));
  }
  return chords;
}

test('every chord in the manual is in the registry', () => {
  const registry = registryChords();
  const missing = [...documentedChords()].filter((chord) => !registry.has(chord));
  assert.deepEqual(missing, []);
});

test('every modifier chord in the registry is documented in the manual', () => {
  const documented = documentedChords();
  const missing = [...registryChords()]
    .filter((chord) => /^(mod|ctrl|alt|shift)\+./.test(chord) || /^f\d+$/.test(chord))
    // Shift+C and c run the same action; the manual lists the letter.
    .filter((chord) => !documented.has(chord) && !documented.has(chord.replace(/^shift\+(?=[a-z]$)/, '')));
  assert.deepEqual(missing, []);
});

test('the ? sheet is generated from the registry', () => {
  assert.equal(GLOBAL_KEYBOARD_SHORTCUTS.length, SHORTCUTS.length);
  const palette = GLOBAL_KEYBOARD_SHORTCUTS.find((row) => row.label.startsWith('Go to file'));
  assert.equal(palette?.keys, formatChord('Mod+p'));
  assert.ok(!GLOBAL_KEYBOARD_SHORTCUTS.some((row) => /permission/i.test(row.label) && /Shift \+ Tab/.test(row.keys)));
});

test('chords format per platform', () => {
  assert.equal(formatChord('Mod+Shift+p', false), 'Ctrl + Shift + P');
  assert.equal(formatChord('Mod+Shift+p', true), 'Cmd + Shift + P');
  assert.equal(formatChord('Mod+Alt+f', true), 'Cmd + Option + F');
  assert.equal(formatChord('Ctrl+ArrowUp', false), 'Ctrl + ↑');
  assert.equal(formatChord('Shift+?', false), '?');
  assert.equal(formatChord('Ctrl+ ', false), 'Ctrl + Space');
});

test('fixed gestures are listed but never offered for rebinding', () => {
  assert.ok(!shortcutCatalog().some((row) => row.target.key === 'Wheel'));
  assert.ok(shortcutCatalog().some((row) => row.target.key === 'p' && row.target.ctrl && !row.target.shift));
});
