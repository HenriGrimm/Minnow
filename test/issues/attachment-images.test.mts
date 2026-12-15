/**
 * Issue attachment images load through the authenticated fetch and show from a
 * blob: URL, so no <img> in Issues carries the session token.
 */
import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { Window } from 'happy-dom';

const win = new Window({ url: 'http://localhost/' });
(win as unknown as { __MINNOW_SESSION_TOKEN__: string }).__MINNOW_SESSION_TOKEN__ = 'secret-token';
Object.assign(globalThis, {
  window: win,
  document: win.document,
  HTMLElement: win.HTMLElement,
  Element: win.Element,
  Node: win.Node,
  MutationObserver: win.MutationObserver,
});

const nativeFetch = globalThis.fetch;
const nativeCreateObjectURL = URL.createObjectURL;
const requests: string[] = [];
let failNext = false;
let blobs = 0;
globalThis.fetch = (async (input: RequestInfo | URL) => {
  requests.push(String(input));
  if (failNext) {
    failNext = false;
    return new Response('gone', { status: 404 });
  }
  return new Response('png-bytes', { status: 200 });
}) as typeof fetch;
URL.createObjectURL = () => `blob:http://localhost/${++blobs}`;
after(() => {
  globalThis.fetch = nativeFetch;
  URL.createObjectURL = nativeCreateObjectURL;
  win.close();
});

const images = await import('../../src/issues/attachment-images.ts');
const { inlineToHtml } = await import('../../src/issues/markdown-inline.ts');
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));

beforeEach(() => {
  requests.length = 0;
  images.resetAttachmentImagesForTests();
});

test('an attachment image loads by header and shows from a blob URL', async () => {
  const root = document.createElement('div');
  root.innerHTML = inlineToHtml('![shot](/api/issues/attachments?key=MIN-1%2Fshot.png&token=stale)');
  images.hydrateAttachmentImages(root);
  await settle();
  assert.deepEqual(requests, ['/api/issues/attachments?key=MIN-1%2Fshot.png']);
  const img = root.querySelector('img')!;
  assert.match(img.getAttribute('src') ?? '', /^blob:/);
  assert.ok(!root.innerHTML.includes('token'), root.innerHTML);
});

test('a path that leaves the attachment route is never fetched', async () => {
  const root = document.createElement('div');
  const img = document.createElement('img');
  img.setAttribute(images.ATTACHMENT_SRC_ATTR, '/api/issues/attachments/../../api/config');
  root.appendChild(img);
  images.hydrateAttachmentImages(root);
  await settle();
  assert.deepEqual(requests, []);
  assert.equal(img.getAttribute('src'), null);
});

test('a watched root loads images added later, once per image', async () => {
  const root = document.createElement('div');
  document.body.appendChild(root);
  images.watchAttachmentImages(root);
  images.watchAttachmentImages(root);
  root.innerHTML = `<p>${inlineToHtml('![a](/api/issues/attachments?key=MIN-2%2Fa.png)')}</p>`;
  await settle();
  assert.deepEqual(requests, ['/api/issues/attachments?key=MIN-2%2Fa.png']);
  assert.match(root.querySelector('img')?.getAttribute('src') ?? '', /^blob:/);
  root.remove();
});

test('a failed load is marked and tried again next time', async () => {
  failNext = true;
  const first = document.createElement('img');
  first.setAttribute(images.ATTACHMENT_SRC_ATTR, '/api/issues/attachments?key=MIN-3%2Fb.png');
  images.hydrateAttachmentImage(first);
  await settle();
  assert.ok(first.classList.contains('is-unavailable'));
  assert.equal(first.getAttribute('src'), null);
  const second = document.createElement('img');
  second.setAttribute(images.ATTACHMENT_SRC_ATTR, '/api/issues/attachments?key=MIN-3%2Fb.png');
  images.hydrateAttachmentImage(second);
  await settle();
  assert.equal(requests.length, 2);
  assert.match(second.getAttribute('src') ?? '', /^blob:/);
});
