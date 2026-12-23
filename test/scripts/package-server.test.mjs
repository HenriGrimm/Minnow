import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isPackagedFile } from '../../scripts/package-server.mjs';

test('the last matching pattern decides, as in electron-builder', { skip: !('matchesGlob' in (await import('node:path')).default) }, () => {
  const patterns = ['server/**', 'src/skills/**', '!src/skills/impeccable/reference/**', '!**/*.map', '!src/**/*.ts', 'src/styles/tokens.css'];
  assert.equal(isPackagedFile('server/a/b.js', patterns), true);
  assert.equal(isPackagedFile('server/a/b.js.map', patterns), false);
  assert.equal(isPackagedFile('src/skills/impeccable/reference/x.md', patterns), false);
  assert.equal(isPackagedFile('src/skills/x/run.ts', patterns), false);
  assert.equal(isPackagedFile('src/styles/tokens.css', patterns), true);
  assert.equal(isPackagedFile('src/main.ts', patterns), false);
});
