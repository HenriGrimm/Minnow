/**
 * Links and chips in issue text open in-app, never as a navigation.
 *
 * Comment bodies had no click handling at all: a middle, Ctrl or Shift click
 * on an attachment link handed its token-free URL to the system browser (a
 * 401), a plain click navigated the app away, and `#KEY-1` / `@file` chips did
 * nothing. In the description editor, web links could not be opened at all.
 */

import '../tools/install-dom-before-imports.mts';
import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { setMarkdownWorkspaceOpenerForTests } from '../../src/markdown/links.ts';
import { setIssuesStateForTests } from '../../src/state/issues-store.ts';
import { resetWorkspaceStateForTests, setWorkspaceFromServer } from '../../src/state/workspace.ts';
import { renderIssueComments } from '../../src/ui/issues-comments-section.ts';
import { createIssueEditor } from '../../src/ui/issue-editor.ts';
import { resetToastsForTests } from '../../src/ui/toast.ts';
import type { IssueCard } from '../../src/types.ts';

// The seam only exists once the router does; the old code must still load.
const router = await import('../../src/ui/issue-link-router.ts').catch(() => null);

const ATTACHMENT = '/api/issues/attachments?key=MIN-1%2Flog.txt';
const BODY = [
  `Log: [log.txt](${ATTACHMENT})`,
  'Code: [foo](src/foo.ts#L3-L5)',
  'Site: [example](https://example.com/a)',
  'Chips: #MIN-2 and @src/bar.ts:7',
].join('\n\n');

const originalFetch = globalThis.fetch;
const originalCreateObjectURL = URL.createObjectURL;
const originalRevokeObjectURL = URL.revokeObjectURL;
const originalOpen = window.open;

let fetched: string[];
let filesOpened: Array<{ path: string; lineRange?: unknown }>;
let issuesOpened: string[];
let urlsOpened: string[];
let windowOpens: number;

function issue(workspacePath = '/w', description = ''): IssueCard {
  return {
    id: 'MIN-1', title: 'T', description, type: 'task', status: 'todo', priority: 'none', labels: [],
    workspacePath, createdAt: 1, updatedAt: 1,
    comments: [{ id: 'c1', body: BODY, authorKind: 'agent', createdAt: 1 }],
  } as IssueCard;
}

function renderComments(card = issue()): HTMLElement {
  setIssuesStateForTests({ version: 2, nextId: 3, workspaces: {}, issues: [card] });
  const host = document.createElement('div');
  document.body.appendChild(host);
  renderIssueComments(host, card, () => {});
  return host;
}

function fire(target: Element, type: 'click' | 'auxclick', init: MouseEventInit = {}): MouseEvent {
  const event = new window.MouseEvent(type, { bubbles: true, cancelable: true, button: 0, ...init }) as unknown as MouseEvent;
  target.dispatchEvent(event);
  return event;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

beforeEach(() => {
  fetched = [];
  filesOpened = [];
  issuesOpened = [];
  urlsOpened = [];
  windowOpens = 0;
  resetToastsForTests();
  setWorkspaceFromServer({ path: '/w', label: 'w', isDefault: false });
  setMarkdownWorkspaceOpenerForTests((path, _heading, lineRange) => { filesOpened.push({ path, lineRange }); });
  router?.setIssueLinkOpenersForTests({
    issue: (id) => { issuesOpened.push(id); },
    url: (href) => { urlsOpened.push(href); },
  });
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    fetched.push(String(input));
    return new Response('log body', { status: 200 });
  }) as typeof fetch;
  URL.createObjectURL = () => 'blob:http://localhost/1';
  URL.revokeObjectURL = () => {};
  window.open = (() => { windowOpens += 1; return null; }) as typeof window.open;
  // The download helper clicks a temporary blob link; keep happy-dom from following it.
  document.addEventListener('click', preventBlobNavigation);
});

function preventBlobNavigation(event: Event): void {
  const anchor = event.target as Element | null;
  if (anchor?.getAttribute?.('href')?.startsWith('blob:')) event.preventDefault();
}

afterEach(() => {
  document.removeEventListener('click', preventBlobNavigation);
  document.body.replaceChildren();
  router?.setIssueLinkOpenersForTests(null);
  setMarkdownWorkspaceOpenerForTests(null);
  setIssuesStateForTests(null);
  resetWorkspaceStateForTests();
  resetToastsForTests();
  globalThis.fetch = originalFetch;
  URL.createObjectURL = originalCreateObjectURL;
  URL.revokeObjectURL = originalRevokeObjectURL;
  window.open = originalOpen;
});

test('middle, Ctrl and Shift clicks on a comment attachment link download it through fetch', async () => {
  const host = renderComments();
  const link = host.querySelector(`a[href="${ATTACHMENT}"]`)!;
  assert.equal(link.getAttribute('title'), 'Download log.txt');

  for (const [type, init] of [
    ['auxclick', { button: 1 }],
    ['click', { ctrlKey: true }],
    ['click', { shiftKey: true }],
    ['click', {}],
  ] as const) {
    const event = fire(link, type, init);
    assert.equal(event.defaultPrevented, true, `${type} ${JSON.stringify(init)} must not navigate`);
  }
  await settle();
  assert.deepEqual(fetched, [ATTACHMENT, ATTACHMENT, ATTACHMENT, ATTACHMENT]);
  assert.ok(fetched.every((url) => !url.includes('token')));
  assert.equal(windowOpens, 0);
});

test('a missing attachment says it is no longer attached', async () => {
  globalThis.fetch = (async () => new Response(JSON.stringify({ error: 'Attachment not found' }), { status: 404 })) as typeof fetch;
  const host = renderComments();
  fire(host.querySelector(`a[href="${ATTACHMENT}"]`)!, 'auxclick', { button: 1 });
  await settle();
  assert.match(document.body.textContent ?? '', /log\.txt is no longer attached to this issue\./);
});

test('file links and chips in a comment open the file or issue; web links open outside the app', () => {
  const host = renderComments();

  const file = host.querySelector('a[data-file-href]');
  assert.ok(file, 'the relative link renders as a file link');
  assert.equal(fire(file, 'click').defaultPrevented, true);
  assert.deepEqual(filesOpened, [{ path: 'src/foo.ts', lineRange: { startLine: 3, endLine: 5 } }]);

  fire(host.querySelector('.mn-mention--code')!, 'click');
  assert.deepEqual(filesOpened[1], { path: 'src/bar.ts', lineRange: { startLine: 7, endLine: 7 } });

  fire(host.querySelector('.mn-mention--issue')!, 'click');
  assert.deepEqual(issuesOpened, ['MIN-2']);

  const web = host.querySelector('a[href="https://example.com/a"]')!;
  assert.equal(fire(web, 'click').defaultPrevented, true, 'a plain click must not navigate the app away');
  assert.deepEqual(urlsOpened, ['https://example.com/a']);
});

test('a file link on an issue from another workspace explains instead of opening', async () => {
  const host = renderComments(issue('/elsewhere/other-project'));
  const file = host.querySelector('a[data-file-href]');
  assert.ok(file, 'the relative link renders as a file link');
  fire(file, 'click');
  await settle();
  assert.deepEqual(filesOpened, []);
  assert.match(
    document.body.textContent ?? '',
    /src\/foo\.ts is in other-project\. Open that workspace to view it\./,
  );
});

test('in the description editor a plain click edits a link and Ctrl/Cmd+click opens it', () => {
  setIssuesStateForTests({ version: 2, nextId: 3, workspaces: {}, issues: [issue()] });
  const host = document.createElement('div');
  document.body.appendChild(host);
  const editor = createIssueEditor(host, {
    value: 'See [example](https://example.com/a) and [log](/api/issues/attachments?key=MIN-1%2Flog.txt)',
    issueId: 'MIN-1',
    onChange: () => {},
  });
  const web = host.querySelector('a[href="https://example.com/a"]')!;
  assert.equal(fire(web, 'click').defaultPrevented, false, 'a plain click only places the caret');
  assert.deepEqual(urlsOpened, []);

  assert.equal(fire(web, 'click', { ctrlKey: true }).defaultPrevented, true);
  assert.equal(fire(web, 'click', { metaKey: true }).defaultPrevented, true);
  assert.deepEqual(urlsOpened, ['https://example.com/a', 'https://example.com/a']);

  fire(host.querySelector('a[href^="/api/issues/attachments"]')!, 'auxclick', { button: 1 });
  assert.deepEqual(fetched, [ATTACHMENT]);
  editor.destroy();
});
