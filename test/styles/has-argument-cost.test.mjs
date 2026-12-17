// A `:not()` or a bare `*` inside a `:has()` argument makes Chromium re-check `:has()` rules for
// every element inserted anywhere in the page, so a streaming chat restyled the shell per token
// (9 ms per inserted element on a 5k-element transcript). Ask with a positive class or an attribute
// that code sets instead; see src/ui/dom-write.ts `observeFlag`.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const stylesDir = fileURLToPath(new URL('../../src/styles/', import.meta.url));

function cssFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return cssFiles(full);
    return entry.name.endsWith('.css') ? [full] : [];
  });
}

/** Every `:has(…)` argument in `css`, comments blanked, with its line. */
function hasArguments(css) {
  const source = css.replace(/\/\*[\s\S]*?\*\//g, comment => comment.replace(/[^\n]/g, ' '));
  const found = [];
  for (let start = source.indexOf(':has('); start !== -1; start = source.indexOf(':has(', start + 5)) {
    let depth = 0;
    let end = start + 4;
    for (; end < source.length; end++) {
      if (source[end] === '(') depth++;
      else if (source[end] === ')' && --depth === 0) break;
    }
    found.push({ argument: source.slice(start + 5, end), line: source.slice(0, start).split('\n').length });
  }
  return found;
}

const costly = argument => /:not\(/.test(argument) || /(^|[\s>+~(,])\*/.test(argument);

test('the finder flags :not() and bare * and passes positive arguments', () => {
  const args = hasArguments('a:has(> b:not(.c)) {} /* :has(:not(x)) */ d:has(> *) {} e:has(.f[hidden]) {} g:has(.h *.i) {}')
    .map(({ argument }) => argument);
  assert.deepEqual(args, ['> b:not(.c)', '> *', '.f[hidden]', '.h *.i']);
  assert.deepEqual(args.map(costly), [true, true, false, true]);
});

test('no stylesheet puts :not() or a bare * inside :has()', () => {
  const offenders = cssFiles(stylesDir).flatMap(file => hasArguments(readFileSync(file, 'utf8'))
    .filter(({ argument }) => costly(argument))
    .map(({ argument, line }) => `${path.relative(stylesDir, file)}:${line} :has(${argument.replace(/\s+/g, ' ')})`));
  assert.deepEqual(offenders, []);
});
