/** Prompt files read from a CRLF checkout parse to the same LF text. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePromptMarkdown as parseServer } from '../../server/prompts/parse.js';
import { parsePromptMarkdown as parseRenderer } from '../../src/chat/prompts/parse-front-matter.ts';

const lf = '---\nid: default\nkind: base\nlabel: Default\nversion: 1\ndescription: |\n  Two\n  lines\n---\n\n# Role\n\nLine one.\nLine two.\n';
const crlf = lf.replace(/\n/g, '\r\n');
const file = 'base/default.full.md';

test('server parser drops carriage returns from a CRLF prompt', () => {
  const parsed = parseServer(crlf, file);
  assert.equal(parsed.body, '# Role\n\nLine one.\nLine two.');
  assert.deepEqual(parsed, parseServer(lf, file));
});

test('renderer parser drops carriage returns from a CRLF prompt', () => {
  const parsed = parseRenderer(crlf, file);
  assert.equal(parsed.markdownBody, '# Role\n\nLine one.\nLine two.');
  assert.deepEqual(parsed, parseRenderer(lf, file));
});
