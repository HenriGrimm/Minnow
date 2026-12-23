import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { Window } from 'happy-dom';
import {
  applyMarkdownHeadingIds,
  classifyMarkdownHref,
  decorateRenderedMarkdown,
  githubHeadingSlug,
  handleMarkdownLinkClick,
  hardenMarkdownAnchors,
  inlineFileReferenceHref,
  parseMarkdownLineFragment,
  resetMarkdownLinkRoutingForTests,
  resolveMarkdownWorkspacePath,
  setMarkdownWorkspaceOpenerForTests,
} from '../../src/markdown/links.ts';
import { installHappyDomGlobals, teardownHappyDomAsync } from '../os/dom-helpers.mts';
import {
  initMinnowBrowserLinkRouting,
  resetMinnowBrowserLinkRoutingForTests,
} from '../../src/ui/minnow-browser-links.ts';

describe('markdown links', () => {
  /** @type {Window | undefined} */
  let win: Window | undefined;

  beforeEach(() => {
    win = new Window({ url: 'http://localhost:9473/#/app/code/chat' });
    installHappyDomGlobals(win);
    resetMarkdownLinkRoutingForTests();
  });

  afterEach(async () => {
    if (win) {
      await teardownHappyDomAsync(win);
      win = undefined;
    }
    resetMarkdownLinkRoutingForTests();
    resetMinnowBrowserLinkRoutingForTests();
  });

  test('githubHeadingSlug matches GitHub-style fragments', () => {
    assert.equal(githubHeadingSlug('What it is'), 'what-it-is');
    assert.equal(githubHeadingSlug('Overview'), 'overview');
    assert.equal(githubHeadingSlug('  '), 'section');
  });

  test('copied chat URLs route internally and decorate as compact references', () => {
    const url = 'http://localhost:9473/#/app/code/chat?chatId=chat-123';
    assert.deepEqual(classifyMarkdownHref(url, null), { type: 'chat', chatId: 'chat-123' });
    assert.deepEqual(classifyMarkdownHref(url.replace('9473', '9474'), null), { type: 'chat', chatId: 'chat-123' });
    for (const external of [url.replace('localhost', 'example.com'), url.replace('/#', '/other#')]) {
      assert.equal(classifyMarkdownHref(external, null).type, 'http');
    }
    assert.equal(classifyMarkdownHref(`${url}&chatId=other`, null).type, 'http');
    const root = document.createElement('div');
    root.innerHTML = `<a href="${url}">${url}</a><pre><code>${url}</code></pre>`;
    decorateRenderedMarkdown(root);
    decorateRenderedMarkdown(root);
    const chip = root.querySelector('a')!;
    assert.equal(chip.className, 'chat-reference-chip');
    assert.equal(chip.getAttribute('href'), '#/app/code/chat?chatId=chat-123');
    assert.equal(chip.hasAttribute('target'), false);
    assert.match(chip.textContent ?? '', /Chat · chat-123/);
    assert.equal(root.querySelectorAll('.chat-reference-chip__title').length, 1);
    assert.equal(root.querySelector('code')!.textContent, url);
  });

  test('recognizes inline filenames and line ranges without linking expressions or URLs', () => {
    for (const [text, href] of [
      ['PRODUCT.md:20', 'PRODUCT.md#L20'],
      ['documentation/plans/gitbox-local-git-remote.md:5', 'documentation/plans/gitbox-local-git-remote.md#L5'],
      ['src/main.ts:10-12', 'src/main.ts#L10-L12'],
      ['src/main.ts#L10-L12', 'src/main.ts#L10-L12'],
      ['src\\main.ts', 'src/main.ts'],
      ['release/Minnow Setup (x64).EXE', 'release/Minnow Setup (x64).EXE'],
      ['C:\\My Project\\releases\\Setup.exe', 'C:/My Project/releases/Setup.exe'],
      ['My Installer.msi', 'My Installer.msi'],
      ['archive.7z', 'archive.7z'],
    ]) assert.equal(inlineFileReferenceHref(text!), href);
    for (const text of ['const x = 1', 'https://example.com/a.ts', 'hi@example.com', 'npm run build', 'node script.js', 'cat src/a.ts', 'foo()', 'src/a.ts:0', 'src/a.ts:9-2']) {
      assert.equal(inlineFileReferenceHref(text), null, text);
    }
  });

  test('recognizes local issue URLs without treating unrelated web links as issues', () => {
    const hash = '#/app/issues/COL-136';
    for (const href of [hash, `/${hash}`, `http://localhost:9473/${hash}`, `//127.0.0.1:9474/${hash}`]) {
      assert.deepEqual(classifyMarkdownHref(href, null), { type: 'issue', issueId: 'COL-136' });
    }
    for (const href of [
      `https://example.com/${hash}`,
      `http://localhost:9473/other${hash}`,
      `http://localhost:9473/?other=1${hash}`,
      `http://localhost:9473/${hash}/other`,
      'https://github.com/acme/app/issues/136',
    ]) {
      assert.equal(classifyMarkdownHref(href, null).type, 'http', href);
    }
  });

  test('assistant issue link keeps its label and opens Issues with browser routing installed first', () => {
    initMinnowBrowserLinkRouting();
    const area = document.createElement('div');
    area.id = 'chatArea';
    const bubble = document.createElement('div');
    bubble.className = 'msg-bubble msg-bubble--md';
    area.append(bubble);
    document.body.append(area);
    const hash = '#/app/issues/COL-136';
    const copiedUrl = `http://localhost:9473/${hash}`;
    bubble.innerHTML = `<p>Created backlog issue <a href="${copiedUrl}" target="_blank" rel="noopener">COL-136</a>.</p>`;
    decorateRenderedMarkdown(bubble);
    const anchor = bubble.querySelector('a')!;
    assert.equal(anchor.textContent, 'COL-136');
    assert.equal(anchor.getAttribute('href'), hash);
    assert.equal(anchor.hasAttribute('target'), false);
    anchor.click();
    assert.equal(window.location.hash, hash);

    // A raw anchor still takes the in-app route even if it missed decoration.
    window.location.hash = '#/app/code/chat';
    anchor.setAttribute('href', copiedUrl);
    const event = new window.MouseEvent('auxclick', { button: 1, bubbles: true, cancelable: true });
    assert.equal(anchor.dispatchEvent(event), false);
    assert.equal(window.location.hash, hash);
  });

  test('inline references are accessible links, avoid fences and existing anchors, and route lines', () => {
    const root = document.createElement('div');
    root.className = 'msg-bubble msg-bubble--md';
    root.innerHTML = '<p><code>PRODUCT.md:20</code> <code>documentation/plans/build.md:5</code></p><pre><code>src/main.ts:10</code></pre><a href="other.md"><code>named.md</code></a>';
    document.body.appendChild(root);
    decorateRenderedMarkdown(root);
    decorateRenderedMarkdown(root);
    assert.equal(root.querySelectorAll('a').length, 3);
    assert.equal(root.querySelector('pre a'), null);
    assert.equal(root.querySelector('a a'), null);
    const opened: unknown[] = [];
    setMarkdownWorkspaceOpenerForTests((path, headingId, lineRange) => opened.push({ path, lineRange }));
    root.querySelector('code')!.dispatchEvent(new window.MouseEvent('click', { bubbles: true, cancelable: true }));
    assert.deepEqual(opened, [{ path: 'PRODUCT.md', lineRange: { startLine: 20, endLine: 20 } }]);
    assert.equal(window.location.hash, '#/app/code/chat');
    assert.deepEqual(classifyMarkdownHref('src/main.ts:10-12', null), {
      type: 'workspace', path: 'src/main.ts', lineRange: { startLine: 10, endLine: 12 },
    });
  });

  test('code blocks and tables remain keyboard reachable after markdown decoration', () => {
    const root = document.createElement('div');
    root.innerHTML = '<pre><code>long code</code></pre><table><tr><td>wide table</td></tr></table><p>Plain text</p>';
    decorateRenderedMarkdown(root);
    assert.equal(root.querySelector('code')?.tabIndex, 0);
    assert.equal(root.querySelector('table')?.tabIndex, 0);
    assert.equal(root.querySelector('p')?.hasAttribute('tabindex'), false);
  });

  test('applyMarkdownHeadingIds suffixes duplicates like GitHub slugger', () => {
    const root = document.createElement('div');
    root.innerHTML = '<h2>Overview</h2><h2>Overview</h2><h3>What it is</h3>';
    applyMarkdownHeadingIds(root);
    const ids = [...root.querySelectorAll('h2, h3')].map((el) => el.id);
    assert.deepEqual(ids, ['overview', 'overview-1', 'what-it-is']);
  });

  test('resolveMarkdownWorkspacePath is relative to the source file directory', () => {
    assert.equal(
      resolveMarkdownWorkspacePath('contributor/architecture.md', 'documentation/context.md'),
      'documentation/contributor/architecture.md',
    );
    assert.equal(resolveMarkdownWorkspacePath('../README.md', 'documentation/context.md'), 'README.md');
    assert.equal(resolveMarkdownWorkspacePath('/README.md', 'documentation/context.md'), 'README.md');
    assert.equal(resolveMarkdownWorkspacePath('src/main.ts', null), 'src/main.ts');
    assert.equal(resolveMarkdownWorkspacePath('../../etc/passwd', 'documentation/context.md'), null);
    assert.equal(resolveMarkdownWorkspacePath('../secret', null), null);
  });

  test('parseMarkdownLineFragment accepts GitHub L-ranges', () => {
    assert.deepEqual(parseMarkdownLineFragment('L12'), { startLine: 12, endLine: 12 });
    assert.deepEqual(parseMarkdownLineFragment('L10-L20'), { startLine: 10, endLine: 20 });
    assert.deepEqual(parseMarkdownLineFragment('L10-20'), { startLine: 10, endLine: 20 });
    assert.equal(parseMarkdownLineFragment('overview'), null);
  });

  test('classifyMarkdownHref keeps in-app hashes pass-through', () => {
    assert.equal(classifyMarkdownHref('#/app/code/chat', null).type, 'pass');
    assert.equal(classifyMarkdownHref('#/wiki/documentation%2Fmanual', null).type, 'pass');
    assert.equal(classifyMarkdownHref('#brain-wiki/entities/foo', null).type, 'pass');
    assert.equal(classifyMarkdownHref('mailto:hi@example.com', null).type, 'pass');
  });

  test('classifyMarkdownHref treats other hashes as in-document headings', () => {
    assert.deepEqual(classifyMarkdownHref('#overview', null), { type: 'heading', id: 'overview' });
    assert.deepEqual(classifyMarkdownHref('#what-it-is', 'documentation/context.md'), {
      type: 'heading',
      id: 'what-it-is',
    });
  });

  test('classifyMarkdownHref resolves workspace files and line fragments', () => {
    assert.deepEqual(classifyMarkdownHref('contributor/setup.md', 'documentation/context.md'), {
      type: 'workspace',
      path: 'documentation/contributor/setup.md',
    });
    assert.deepEqual(classifyMarkdownHref('src/main.ts#L10-L12', null), {
      type: 'workspace',
      path: 'src/main.ts',
      lineRange: { startLine: 10, endLine: 12 },
    });
    assert.deepEqual(classifyMarkdownHref('README.md#install', 'documentation/context.md'), {
      type: 'workspace',
      path: 'documentation/README.md',
      headingId: 'install',
    });
    assert.equal(classifyMarkdownHref('https://example.com/a', null).type, 'http');
    assert.equal(classifyMarkdownHref('javascript:alert(1)', null).type, 'ignore');
  });

  test('absolute paths in the bound checkout are relative to its root, not the Markdown source directory', () => {
    assert.equal(resolveMarkdownWorkspacePath('/checkout/docs/shot.png', 'notes/README.md', '/checkout'), 'docs/shot.png');
    assert.equal(resolveMarkdownWorkspacePath('/README.md', 'notes/index.md', '/checkout'), 'README.md');
    assert.equal(resolveMarkdownWorkspacePath('C:/unrelated/shot.png', null, 'C:/checkout'), null);
    assert.equal(resolveMarkdownWorkspacePath('C:/checkout/../other/shot.png', 'notes/README.md', 'C:/checkout'), null);
  });

  test('in-document hash click does not change the SPA location hash', () => {
    const preview = document.createElement('div');
    preview.className = 'file-viewer-markdown-preview msg-bubble msg-bubble--md';
    const heading = document.createElement('h2');
    heading.textContent = 'Overview';
    preview.appendChild(heading);
    applyMarkdownHeadingIds(preview);
    const anchor = document.createElement('a');
    anchor.setAttribute('href', '#overview');
    anchor.textContent = 'Overview';
    preview.appendChild(anchor);
    document.body.appendChild(preview);

    const hashBefore = window.location.hash;
    const event = new window.MouseEvent('click', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'target', { value: anchor, configurable: true });
    handleMarkdownLinkClick(event);

    assert.equal(event.defaultPrevented, true);
    assert.equal(window.location.hash, hashBefore);
    assert.equal(hashBefore.startsWith('#/app/code'), true);
  });

  test('relative markdown file click is intercepted and opened in the viewer', () => {
    const opened: Array<{ path: string; headingId?: string }> = [];
    setMarkdownWorkspaceOpenerForTests((path, headingId) => {
      opened.push({ path, headingId });
    });

    const preview = document.createElement('div');
    preview.className = 'file-viewer-markdown-preview msg-bubble msg-bubble--md';
    preview.dataset.mdSourcePath = 'documentation/context.md';
    const anchor = document.createElement('a');
    anchor.setAttribute('href', 'contributor/architecture.md');
    preview.appendChild(anchor);
    document.body.appendChild(preview);

    const event = new window.MouseEvent('click', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'target', { value: anchor, configurable: true });
    handleMarkdownLinkClick(event);

    assert.equal(event.defaultPrevented, true);
    assert.deepEqual(opened, [{ path: 'documentation/contributor/architecture.md', headingId: undefined }]);
    assert.equal(window.location.hash, '#/app/code/chat');
  });

  test('in-app hash links are not preventDefaulted', () => {
    const bubble = document.createElement('div');
    bubble.className = 'msg-bubble msg-bubble--md';
    const anchor = document.createElement('a');
    anchor.setAttribute('href', '#/app/issues');
    bubble.appendChild(anchor);
    document.body.appendChild(bubble);

    const event = new window.MouseEvent('click', { bubbles: true, cancelable: true });
    Object.defineProperty(event, 'target', { value: anchor, configurable: true });
    handleMarkdownLinkClick(event);

    assert.equal(event.defaultPrevented, false);
  });

  test('hardenMarkdownAnchors adds new-tab fallback except for in-app hashes', () => {
    const root = document.createElement('div');
    root.innerHTML =
      '<a href="foo.md">file</a><a href="#overview">head</a><a href="#/app/code">app</a>';
    hardenMarkdownAnchors(root);
    const [file, head, app] = [...root.querySelectorAll('a')];
    assert.equal(file.target, '_blank');
    assert.equal(head.target, '_blank');
    assert.equal(app.target, '');
  });
});
