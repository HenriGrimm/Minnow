/**
 * One focus ring: every keyboard-focus outline uses the --mn-focus-ring tokens
 * (2px, the theme's accent), so focus looks the same in every app.
 */

import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const RING = 'var(--mn-focus-ring-width) solid var(--mn-focus-ring)';

function cssFiles(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (name === 'vendor' || name === 'node_modules') continue;
    if (statSync(path).isDirectory()) out.push(...cssFiles(path));
    else if (name.endsWith('.css') && name !== 'tokens.css') out.push(path);
  }
  return out;
}

test('focus outlines use the focus ring tokens', () => {
  const offenders = [];
  for (const file of [...cssFiles(join(ROOT, 'src/styles')), ...cssFiles(join(ROOT, 'src/ui'))]) {
    const css = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    for (const [, selector, body] of css.matchAll(/([^{}]*)\{([^{}]*)\}/g)) {
      if (!selector.includes(':focus')) continue;
      for (const [, value] of body.matchAll(/(?:^|[;\s])outline:\s*([^;]+)/g)) {
        const v = value.trim();
        if (v === 'none' || v === '0' || /dashed|dotted/.test(v) || v.startsWith(RING)) continue;
        offenders.push(`${file.slice(ROOT.length)}: ${selector.trim().split('\n').pop()} → ${v}`);
      }
    }
  }
  assert.deepEqual(offenders, []);
});

test('the focus ring is 2px and every theme sets its colour', () => {
  const tokens = readFileSync(join(ROOT, 'src/styles/tokens.css'), 'utf8');
  assert.match(tokens, /--mn-focus-ring-width:\s*2px;/);
  const themes = tokens.match(/--mn-accent:/g)?.length ?? 0;
  const rings = tokens.match(/--mn-focus-ring:/g)?.length ?? 0;
  assert.ok(themes > 0 && rings >= themes, `${rings} focus ring colours for ${themes} themes`);
});
