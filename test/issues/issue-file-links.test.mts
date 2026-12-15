/**
 * Relative links in issue text name files in the issue's workspace.
 *
 * The link allowlist (http, https, mailto and the attachment route) left
 * `[foo](src/foo.ts)` as literal text. Such links now render as a file link
 * with no href at all — only Minnow's click handler can open it, in Code — and
 * anything a browser or path library could reinterpret stays text.
 */

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { Window } from 'happy-dom';
import * as inline from '../../src/issues/markdown-inline.ts';

const REFUSED = [
  '../secrets.ts',
  'src/../../x.ts',
  'src/./x.ts',
  '/etc/passwd.txt',
  'C:/Users/x.ts',
  'c:x.ts',
  '\\\\host\\share\\x.ts',
  'src\\x.ts',
  'src/%2e%2e/x.ts',
  'src%2fx.ts',
  'javascript:alert(1)',
  'file:///etc/passwd.txt',
  '//evil.example/x.ts',
  'src//x.ts',
  'src/x.ts?raw=1',
  'here',
  '.env',
  'src/x.ts#L0',
  'src/x.ts#L5-L2',
  'src/x.ts#a#b',
  `${'a/'.repeat(300)}x.ts`,
];

const window = new Window();
after(() => window.happyDOM.close());

function parse(html: string): HTMLElement {
  const host = window.document.createElement('p');
  host.innerHTML = html;
  return host as unknown as HTMLElement;
}

test('a relative file link renders without an href, round-trips, and anything else stays text', () => {
  for (const [markdown, href, title] of [
    ['[foo](src/foo.ts)', 'src/foo.ts', 'Open src/foo.ts in Code'],
    ['[docs](./docs/x.md#L3)', './docs/x.md#L3', 'Open docs/x.md in Code'],
    ['[ci](.github/workflows/ci.yml#L4-L9)', '.github/workflows/ci.yml#L4-L9', 'Open .github/workflows/ci.yml in Code'],
    ['[setup](docs/setup.md#getting-started)', 'docs/setup.md#getting-started', 'Open docs/setup.md in Code'],
  ] as const) {
    const html = inline.inlineToHtml(markdown);
    const link = parse(html).querySelector('a');
    assert.ok(link, `${markdown} should render a link: ${html}`);
    assert.equal(link.getAttribute('href'), null, html);
    assert.equal(link.getAttribute('data-file-href'), href);
    assert.equal(link.getAttribute('title'), title);
    assert.equal(link.className, 'mn-file-link');
    assert.equal(inline.htmlToInline(parse(html)), markdown, 'round-trips byte for byte');
  }

  for (const href of REFUSED) {
    const markdown = `[x](${href})`;
    const html = inline.inlineToHtml(markdown);
    assert.ok(!html.includes('<a'), `${href} must stay text: ${html}`);
    assert.equal(inline.htmlToInline(parse(html)), markdown);
  }
});

test('issueFileLinkTarget reads the path and an optional line range or heading', () => {
  const target = (inline as Record<string, unknown>).issueFileLinkTarget as
    | ((href: string) => unknown)
    | undefined;
  assert.equal(typeof target, 'function');
  assert.deepEqual(target!('./src/foo.ts'), { path: 'src/foo.ts' });
  assert.deepEqual(target!('src/foo.ts#L7'), { path: 'src/foo.ts', lineRange: { startLine: 7, endLine: 7 } });
  assert.deepEqual(target!('src/foo.ts#L7-12'), { path: 'src/foo.ts', lineRange: { startLine: 7, endLine: 12 } });
  assert.deepEqual(target!('README.md#install'), { path: 'README.md', headingId: 'install' });
  for (const href of REFUSED) assert.equal(target!(href), null, href);
});

test('an attachment link says it downloads', () => {
  const html = inline.inlineToHtml('[log](/api/issues/attachments?key=MIN-1%2Flog.txt)');
  const link = parse(html).querySelector('a');
  assert.equal(link?.getAttribute('title'), 'Download log.txt');
  assert.equal(link?.getAttribute('href'), '/api/issues/attachments?key=MIN-1%2Flog.txt');
});
