/**
 * Attachment links must not carry the session token: Electron hands a
 * new-window URL to the system browser, and an opened file could read it from
 * `location.search`. Thumbnails load through the authenticated fetch too.
 */

import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { Window } from 'happy-dom';

import type { IssueCard } from '../../src/types.ts';

const win = new Window({ url: 'http://localhost/' });
(win as unknown as { __MINNOW_SESSION_TOKEN__: string }).__MINNOW_SESSION_TOKEN__ = 'secret-token';
globalThis.window = win as unknown as Window & typeof globalThis.window;
globalThis.document = win.document as unknown as Document;
globalThis.HTMLElement = win.HTMLElement as unknown as typeof HTMLElement;
globalThis.Element = win.Element as unknown as typeof Element;
globalThis.SVGElement = win.SVGElement as unknown as typeof SVGElement;
globalThis.Node = win.Node as unknown as typeof Node;

const nativeFetch = globalThis.fetch;
const nativeCreateObjectURL = URL.createObjectURL;
after(() => {
  globalThis.fetch = nativeFetch;
  URL.createObjectURL = nativeCreateObjectURL;
  win.close();
});

const { renderIssueAttachments } = await import('../../src/ui/issues-attachments-section.ts');

const issue: IssueCard = {
  id: 'MIN-1', type: 'task', title: 'T', description: '', labels: [],
  status: 'todo', priority: 'none', createdAt: 1, updatedAt: 1,
  attachments: [
    { id: 'a1', name: 'evil.svg', path: '/home/issues/attachments/MIN-1/evil.svg', mime: 'image/svg+xml', bytes: 10, addedAt: 1 },
    { id: 'a2', name: 'log.txt', path: '/home/issues/attachments/MIN-1/log.txt', mime: 'text/plain', bytes: 10, addedAt: 1 },
  ],
} as IssueCard;

function render(): HTMLElement {
  const body = document.createElement('div');
  document.body.appendChild(body);
  renderIssueAttachments(body, issue, () => {});
  return body;
}

test('attachment links carry no token and open nothing in a new window', () => {
  const body = render();
  const links = [...body.querySelectorAll('a')];
  assert.equal(links.length, 3);
  for (const link of links) {
    const href = link.getAttribute('href') ?? '';
    assert.match(href, /^\/api\/issues\/attachments\?key=MIN-1%2F/);
    assert.ok(!href.includes('token'), href);
    assert.equal(link.getAttribute('target'), null);
  }
  const img = body.querySelector('img');
  assert.equal(img?.getAttribute('data-mn-attachment-src'), '/api/issues/attachments?key=MIN-1%2Fevil.svg');
  assert.ok(!(img?.getAttribute('src') ?? '').includes('token'));
  body.remove();
});

test('clicking an attachment downloads it through fetch, not a token URL', async () => {
  const requests: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    requests.push(String(input));
    return new Response('hello', { status: 200 });
  }) as typeof fetch;
  URL.createObjectURL = () => 'blob:http://localhost/1';

  const body = render();
  await new Promise((resolve) => setTimeout(resolve, 0));
  requests.length = 0; // the thumbnail's own load
  const saved = new Promise<{ href: string; download: string }>((resolve) => {
    document.addEventListener('click', (event) => {
      const anchor = event.target as HTMLAnchorElement;
      if (!anchor.getAttribute('href')?.startsWith('blob:')) return;
      event.preventDefault();
      resolve({ href: anchor.getAttribute('href')!, download: anchor.download });
    });
  });

  const name = body.querySelector<HTMLAnchorElement>('.issues-attachment__name')!;
  const click = new win.MouseEvent('click', { bubbles: true, cancelable: true });
  name.dispatchEvent(click as unknown as Event);
  assert.equal(click.defaultPrevented, true);

  const result = await saved;
  assert.deepEqual(requests, ['/api/issues/attachments?key=MIN-1%2Fevil.svg']);
  assert.equal(result.href, 'blob:http://localhost/1');
  assert.equal(result.download, 'evil.svg');
  body.remove();
});
