/**
 * Phase 5 — incremental streaming markdown must match one-shot final DOM,
 * and must preserve earlier block node identity across ticks.
 */

import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import { Window } from 'happy-dom';
import { ASSISTANT_RENDER_DEBOUNCE_MS } from '../../src/constants.ts';

type DomGlobals = typeof globalThis & {
  document: Document;
  window: Window;
  HTMLElement: typeof HTMLElement;
  DocumentFragment: typeof DocumentFragment;
  Element: typeof Element;
};

let win: Window;

function installWindow(): void {
  win = new Window({ url: 'http://localhost:9473/' });
  const g = globalThis as DomGlobals;
  g.document = win.document;
  g.window = win as unknown as Window & typeof globalThis.window;
  g.HTMLElement = win.HTMLElement as unknown as typeof HTMLElement;
  g.DocumentFragment = win.DocumentFragment as unknown as typeof DocumentFragment;
  g.Element = win.Element as unknown as typeof Element;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Canonical fixture covering lists, tables, fences, setext, inline HTML. */
function buildFixture(partial: 'full' | 'unterminated-fence' | 'growing'): string {
  const head = [
    'Intro paragraph with **bold**, `code`, and `src/main.ts:12`.',
    'Related [conversation](#/app/code/chat?chatId=stream-chat).',
    '',
    'Setext heading',
    '==============',
    '',
    '- nested',
    '  - list',
    '  - items',
    '',
    '| a | b |',
    '| --- | --- |',
    '| 1 | 2 |',
    '',
    '```ts',
    'const x = 1;',
  ].join('\n');

  if (partial === 'unterminated-fence') {
    return head;
  }
  if (partial === 'growing') {
    return `${head}\nconst y = 2;`;
  }
  return [
    head,
    '```',
    '',
    '```python',
    'print("hi")',
    '```',
    '',
    '<div class="note">inline html</div>',
    '',
    'Trailing prose.',
  ].join('\n');
}

describe('incremental assistant markdown render', () => {
  afterEach(async () => {
    try {
      const { cancelAssistantBubbleRenderDebounce } = await import('../../src/markdown/renderer.ts');
      cancelAssistantBubbleRenderDebounce();
    } catch {
      /* Renderer may not be loaded yet if a test failed before import. */
    }
    win?.close();
  });

  it('copies only complete plain code across streaming and final renders', async () => {
    installWindow();
    const { setAssistantBubbleContent } = await import('../../src/markdown/renderer.ts');
    const bubble = document.createElement('div');
    bubble.className = 'msg-bubble';
    const writes: string[] = [];
    Object.defineProperty(window.navigator, 'clipboard', {
      value: { writeText: async (text: string) => { writes.push(text); } },
    });
    const command = '  echo "<&>" ' + 'x'.repeat(500) + '  ';
    const first = 'Example:\n\n~~~powershell\n' + command;
    const full = first + '\n~~~\n\n~~~\n  alpha\n\tbeta\n\n~~~\n\n`inline`';
    for (const [markdown, streaming] of [[first, true], [full, true], [full, false]] as const) {
      setAssistantBubbleContent(bubble, markdown, { streaming });
      const buttons = bubble.querySelectorAll<HTMLButtonElement>('pre button');
      assert.equal(buttons.length, markdown === first ? 1 : 2);
      for (const button of buttons) {
        button.click();
        await sleep(0);
        assert.equal(button.textContent, 'Copied');
      }
    }
    assert.deepEqual(writes, [command, command, '  alpha\n\tbeta\n', command, '  alpha\n\tbeta\n']);
  });

  it('reports clipboard rejection without claiming success', async () => {
    installWindow();
    const { setAssistantBubbleContent } = await import('../../src/markdown/renderer.ts');
    const bubble = document.createElement('div');
    bubble.className = 'msg-bubble';
    Object.defineProperty(window.navigator, 'clipboard', {
      value: { writeText: async () => { throw new Error('Denied'); } },
    });
    setAssistantBubbleContent(bubble, 'Example:\n\n~~~\nhello\n~~~');
    const button = bubble.querySelector('button')!;
    assert.ok(button, bubble.innerHTML);
    button.click();
    await sleep(0);
    assert.equal(button.textContent, 'Copy failed');
    assert.equal(button.querySelector('[aria-live]')?.getAttribute('aria-live'), 'polite');
  });

  it('normalizes local file links in both render paths without changing web links', async () => {
    installWindow();
    const { setAssistantBubbleContent } = await import('../../src/markdown/renderer.ts');
    for (const streaming of [true, false]) {
      const bubble = document.createElement('div');
      setAssistantBubbleContent(bubble,
        '[Change](C:/project/src/main.ts:10-12) [Setup](README.md:5) [Docs](https://example.com/docs)',
        { streaming });
      assert.deepEqual([...bubble.querySelectorAll('a')].map(a => a.getAttribute('href')),
        ['/C:/project/src/main.ts#L10-L12', 'README.md#L5', 'https://example.com/docs']);
    }
  });

  it('chunked streaming matches one-shot final DOM', async () => {
    installWindow();
    // DOMPurify binds to window at module load — import renderer after happy-dom is installed.
    const {
      scheduleAssistantBubbleRender,
      setAssistantBubbleContent,
    } = await import('../../src/markdown/renderer.ts');

    const full = buildFixture('full');
    const bubble = win.document.createElement('div');
    const cursor = win.document.createElement('span');
    cursor.className = 'stream-cursor';
    win.document.body.appendChild(bubble);

    // Grow by chunks (not every char) so the suite stays fast while still exercising dirty suffix.
    const step = 7;
    for (let i = step; i < full.length; i += step) {
      scheduleAssistantBubbleRender(bubble, full.slice(0, i), cursor);
      await sleep(ASSISTANT_RENDER_DEBOUNCE_MS + 8);
    }
    scheduleAssistantBubbleRender(bubble, full, cursor);
    await sleep(ASSISTANT_RENDER_DEBOUNCE_MS + 8);
    // Allow async highlightCodeElement settles.
    await sleep(30);

    const expected = win.document.createElement('div');
    setAssistantBubbleContent(expected, full, { streaming: false });
    await sleep(30);

    cursor.remove();
    // Full-document DOMPurify often unwraps the first `<p>`; per-token wrapped sanitize keeps it.
    // Assert semantic equivalence (text + key structures), not byte-identical HTML.
    assert.equal(bubble.textContent?.replace(/\s+/g, ' ').trim(), expected.textContent?.replace(/\s+/g, ' ').trim());
    assert.equal(bubble.querySelectorAll('h1').length, expected.querySelectorAll('h1').length);
    assert.equal(bubble.querySelector('h1')?.id, 'setext-heading');
    assert.equal(expected.querySelector('h1')?.id, 'setext-heading');
    assert.equal(bubble.querySelectorAll('ul').length, expected.querySelectorAll('ul').length);
    assert.equal(bubble.querySelectorAll('table').length, expected.querySelectorAll('table').length);
    assert.equal(bubble.querySelectorAll('pre').length, expected.querySelectorAll('pre').length);
    assert.equal(bubble.querySelectorAll('pre code').length, expected.querySelectorAll('pre code').length);
    assert.ok(bubble.querySelector('.note'), 'inline HTML block preserved');
  });

  it('preserves earlier block node identity across streaming ticks', async () => {
    installWindow();
    const {
      getAssistantBubbleRenderStateForTests,
      setAssistantBubbleContent,
    } = await import('../../src/markdown/renderer.ts');

    const bubble = win.document.createElement('div');
    const cursor = win.document.createElement('span');
    win.document.body.appendChild(bubble);

    const early = buildFixture('unterminated-fence');
    setAssistantBubbleContent(bubble, early, { streaming: true, streamCursor: cursor });
    const before = getAssistantBubbleRenderStateForTests(bubble);
    assert.ok(before.firstNode, 'expected at least one committed node');
    const preserved = before.firstNode!;

    const later = buildFixture('growing');
    setAssistantBubbleContent(bubble, later, { streaming: true, streamCursor: cursor });
    const after = getAssistantBubbleRenderStateForTests(bubble);
    assert.equal(
      after.firstNode,
      preserved,
      'prefix node identity must survive dirty suffix rebuild',
    );

    const closed = buildFixture('full');
    setAssistantBubbleContent(bubble, closed, { streaming: true, streamCursor: cursor });
    const finalState = getAssistantBubbleRenderStateForTests(bubble);
    assert.equal(finalState.firstNode, preserved);
  });

  it('decorates only new blocks and rolls back heading counts when the suffix changes', async () => {
    installWindow();
    const { setAssistantBubbleContent } = await import('../../src/markdown/renderer.ts');
    const bubble = win.document.createElement('div');
    const prefix = '# Repeat\n\n[stable](https://example.com)\n\n';
    setAssistantBubbleContent(bubble, prefix + '# Repeat', { streaming: true });
    const stableHeading = bubble.querySelector('h1')!;
    const stableLink = bubble.querySelector('a')!;
    let prefixWrites = 0;
    const observer = new win.MutationObserver((records) => { prefixWrites += records.length; });
    observer.observe(stableHeading, { attributes: true });
    observer.observe(stableLink, { attributes: true });
    for (const suffix of ['# Other', '# Repeat', '# Repeat\n\n# Repeat']) {
      setAssistantBubbleContent(bubble, prefix + suffix, { streaming: true });
    }
    await sleep(0);
    observer.disconnect();
    assert.equal(prefixWrites, 0, 'streaming must not rewrite unchanged heading/link attributes');
    assert.equal(bubble.querySelector('h1'), stableHeading);
    assert.deepEqual([...bubble.querySelectorAll('h1')].map((h) => h.id), ['repeat', 'repeat-1', 'repeat-2']);
    assert.equal(stableLink.target, '_blank');
    assert.equal(stableLink.rel, 'noopener noreferrer');
  });

  it('handles late-arriving setext heading without throwing', async () => {
    installWindow();
    const { setAssistantBubbleContent } = await import('../../src/markdown/renderer.ts');
    const bubble = win.document.createElement('div');
    const cursor = win.document.createElement('span');
    setAssistantBubbleContent(bubble, 'Title\n', { streaming: true, streamCursor: cursor });
    setAssistantBubbleContent(bubble, 'Title\n====\n\nbody', {
      streaming: true,
      streamCursor: cursor,
    });
    assert.ok(bubble.querySelector('h1') || bubble.textContent?.includes('Title'));
  });

  it('authenticates screenshot images during streaming, final flush and history restore without changing source', async () => {
    installWindow();
    const { setAssistantBubbleContent, renderMarkdownSourceBlocks } = await import('../../src/markdown/renderer.ts');
    globalThis.window.__MINNOW_SESSION_TOKEN__ = 'test-display-token';
    const message = { content: '![Updated Diff card](/api/browser/screenshot/mwgyxdv12649c89b)' };
    const saved = JSON.stringify(message);
    const bubble = win.document.createElement('div');
    const check = () => {
      const image = bubble.querySelector('img')!;
      const url = new URL(image.getAttribute('src')!, win.location.href);
      assert.equal(url.pathname, '/api/browser/screenshot/mwgyxdv12649c89b');
      assert.equal(url.searchParams.get('token'), globalThis.window.__MINNOW_SESSION_TOKEN__);
      assert.equal(url.searchParams.getAll('token').length, 1);
      assert.equal(image.getAttribute('referrerpolicy'), 'no-referrer');
      assert.equal(JSON.stringify(message), saved);
    };
    setAssistantBubbleContent(bubble, message.content, { streaming: true });
    check();
    const stableImage = bubble.querySelector('img');
    setAssistantBubbleContent(bubble, message.content + '\n\nMore prose', { streaming: true });
    check();
    assert.equal(bubble.querySelector('img'), stableImage);
    setAssistantBubbleContent(bubble, message.content);
    check();
    // Restoring after a new boot must use the current credential, not the previous render's.
    globalThis.window.__MINNOW_SESSION_TOKEN__ = 'test-next-boot-token';
    setAssistantBubbleContent(bubble, JSON.parse(saved).content);
    check();
    const blocks = renderMarkdownSourceBlocks(bubble, message.content);
    check();
    assert.equal(message.content.slice(blocks[0]!.start, blocks[0]!.end), message.content);
  });

  it('authenticates only exact same-origin screenshot routes in both render paths', async () => {
    installWindow();
    const { setAssistantBubbleContent } = await import('../../src/markdown/renderer.ts');
    globalThis.window.__MINNOW_SESSION_TOKEN__ = 'test-private-token';
    const trusted = [
      '/api/browser/screenshot/shot-1.png?token=stale&workspace=wrong',
      'http://localhost:9473/api/browser/screenshot/shot_2',
      '//localhost:9473/api/browser/screenshot/shot3',
    ];
    const untrusted = [
      'https://external.example/api/browser/screenshot/shot',
      '//external.example/api/browser/screenshot/shot',
      'http://localhost:9474/api/browser/screenshot/shot',
      'http://localhost:9473.external.example/api/browser/screenshot/shot',
      'http://user:pass@localhost:9473/api/browser/screenshot/shot',
      '/api/browser/screenshot/shot/extra',
      '/api/browser/screenshot/',
      '/api/browser/screenshot/%2e%2e/secrets',
      '/api/other/shot',
      'images/local.png',
      'data:image/png;base64,iVBORw0KGgo=',
    ];
    const raw = [...trusted, ...untrusted].map((url) => `![image](${url})`).join('\n\n');
    for (const streaming of [true, false]) {
      const bubble = win.document.createElement('div');
      setAssistantBubbleContent(bubble, raw, { streaming });
      const images = [...bubble.querySelectorAll('img')];
      assert.equal(images.length, trusted.length + untrusted.length);
      for (const image of images.slice(0, trusted.length)) {
        const url = new URL(image.getAttribute('src')!, win.location.href);
        assert.equal(url.searchParams.get('token'), 'test-private-token');
        assert.equal(url.searchParams.has('workspace'), false);
        assert.equal(url.origin, win.location.origin);
      }
      assert.deepEqual(images.slice(trusted.length).map((img) => img.getAttribute('src')), untrusted);
    }
    assert.ok(!raw.includes('test-private-token'));
  });

  it('leaves screenshot loading credential-free on cookie-authenticated devices', async () => {
    installWindow();
    const { setAssistantBubbleContent } = await import('../../src/markdown/renderer.ts');
    delete globalThis.window.__MINNOW_SESSION_TOKEN__;
    const bubble = win.document.createElement('div');
    for (const streaming of [true, false]) {
      setAssistantBubbleContent(bubble, '![shot](/api/browser/screenshot/shot?token=old)', { streaming });
      assert.equal(bubble.querySelector('img')?.getAttribute('src'), '/api/browser/screenshot/shot');
    }
  });

  it('paints during continuous fast chunks (throttle, not trailing debounce)', async () => {
    installWindow();
    const {
      getAssistantBubbleRenderStateForTests,
      scheduleAssistantBubbleRender,
    } = await import('../../src/markdown/renderer.ts');

    const bubble = win.document.createElement('div');
    const cursor = win.document.createElement('span');
    win.document.body.appendChild(bubble);

    const full = 'Hello world, this is streaming markdown text that grows over time.';
    let midStreamNonEmpty = false;
    let paintCount = 0;
    let prevTextLen = 0;

    for (let t = 0; t < 300; t += 10) {
      const progress = Math.min(1, (t + 10) / 300);
      const partial = full.slice(0, Math.ceil(full.length * progress));
      scheduleAssistantBubbleRender(bubble, partial, cursor);

      const len = bubble.textContent?.replace(/\s/g, '').length ?? 0;
      if (len > 0 && t < 290) {
        midStreamNonEmpty = true;
      }
      if (len > prevTextLen) {
        paintCount += 1;
        prevTextLen = len;
      }
      await sleep(10);
    }

    const state = getAssistantBubbleRenderStateForTests(bubble);
    assert.ok(midStreamNonEmpty, 'expected non-empty bubble before stream end');
    assert.ok(paintCount >= 2, 'expected multiple paints during fast stream');
    assert.ok(state.lastRenderedAt > 0, 'expected scheduler to record at least one paint');
  });

  it('incremental paint keeps a single streaming caret', async () => {
    installWindow();
    const { setAssistantBubbleContent } = await import('../../src/markdown/renderer.ts');
    const bubble = win.document.createElement('div');
    win.document.body.appendChild(bubble);

    const cursor = win.document.createElement('div');
    cursor.className = 'cursor cursor--prose';
    const stray = win.document.createElement('div');
    stray.className = 'cursor cursor--prose';
    bubble.appendChild(stray);
    bubble.appendChild(cursor);

    setAssistantBubbleContent(bubble, 'Hello **there**.', {
      streaming: true,
      streamCursor: cursor,
    });

    assert.equal(bubble.querySelectorAll('.cursor--prose').length, 1);
    assert.equal(bubble.querySelector('.cursor--prose'), cursor);
  });

  it('ends the streaming caret on the last line of text instead of a line of its own', async () => {
    installWindow();
    const { setAssistantBubbleContent } = await import('../../src/markdown/renderer.ts');
    for (const [markdown, host] of [['One.\n\nTwo', 'P'], ['- a\n- b', 'LI'], ['1. a\n   - nested', 'LI'], ['## Heading', 'H2'],
      ['> quoted', 'P'], ['```js\nconst x = 1;\n```', 'bubble'], ['| a |\n| - |\n| 1 |', 'bubble']]) {
      const bubble = win.document.createElement('div');
      const cursor = win.document.createElement('span');
      cursor.className = 'cursor cursor--prose';
      setAssistantBubbleContent(bubble, markdown, { streaming: true, streamCursor: cursor });
      assert.equal(cursor.parentElement === bubble ? 'bubble' : cursor.parentElement?.tagName, host, markdown);
      assert.equal(bubble.querySelectorAll('.cursor--prose').length, 1);
    }
  });

  it('finishStreamingBubbleRender strips the caret and a cancelled flush cannot restore it', async () => {
    installWindow();
    const {
      cancelAssistantBubbleRenderDebounce,
      finishStreamingBubbleRender,
      scheduleAssistantBubbleRender,
      setAssistantBubbleContent,
    } = await import('../../src/markdown/renderer.ts');

    const bubble = win.document.createElement('div');
    win.document.body.appendChild(bubble);
    const cursor = win.document.createElement('div');
    cursor.className = 'cursor cursor--prose';

    setAssistantBubbleContent(bubble, 'Hello', { streaming: true, streamCursor: cursor });
    scheduleAssistantBubbleRender(bubble, 'Hello world', cursor);
    cancelAssistantBubbleRenderDebounce(bubble);
    finishStreamingBubbleRender(bubble, cursor);
    setAssistantBubbleContent(bubble, 'Hello world', { streaming: false });

    await sleep(ASSISTANT_RENDER_DEBOUNCE_MS + 20);

    assert.equal(bubble.querySelectorAll('.cursor--prose').length, 0);
    assert.ok(bubble.textContent?.includes('Hello world'));
  });
});
