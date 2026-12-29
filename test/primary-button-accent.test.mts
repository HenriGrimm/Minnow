import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const STYLES = fileURLToPath(new URL('../src/styles/', import.meta.url));

/**
 * Fills that turn a main button white (dark themes) or black (light themes):
 * a solid text color, or a mix that is mostly text color. A light tint of it
 * over the accent (hover) or over the page (the Stop state) is fine.
 */
const NEUTRAL_FILL = /background(?:-color)?:\s*(?:color-mix\([^,]+,\s*)?var\(--mn-(?:fg|graphite-text|graphite-button)\)(?:\s*;|\s*[5-9]\d%)/;
const PRIMARY = /(?:--primary|__primary|-primary-btn|\.is-primary|\.send-btn)(?![\w-])/;

test('main buttons are filled with the accent, not the text color', () => {
  const offenders: string[] = [];
  let checked = 0;
  for (const entry of readdirSync(STYLES, { recursive: true, encoding: 'utf8' })) {
    if (!entry.endsWith('.css')) continue;
    const css = readFileSync(join(STYLES, entry), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (!PRIMARY.test(selector)) continue;
      checked += 1;
      if (NEUTRAL_FILL.test(body)) offenders.push(`${entry}: ${selector.trim()}`);
    }
  }
  assert.ok(checked > 40, `expected to find the main button rules, found ${checked}`);
  assert.deepEqual(offenders, []);
});
