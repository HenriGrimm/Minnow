import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { Window } from 'happy-dom';

const dom = new Window({ url: 'http://localhost/' });
for (const name of ['window', 'document', 'HTMLElement', 'HTMLLabelElement', 'HTMLButtonElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLTextAreaElement', 'HTMLFormElement', 'HTMLParagraphElement', 'Node', 'NodeFilter', 'Element', 'SVGElement', 'AbortController', 'AbortSignal'] as const) {
  (globalThis as Record<string, unknown>)[name] = name === 'window' ? dom : dom[name];
}
globalThis.localStorage = dom.localStorage;
globalThis.getComputedStyle = dom.getComputedStyle.bind(dom) as typeof getComputedStyle;
globalThis.matchMedia = dom.matchMedia.bind(dom) as typeof matchMedia;
const originalFetch = globalThis.fetch;
globalThis.fetch = (async (url, init) => {
  if (url === '/api/config/meta') return new Response('{}');
  return originalFetch(url, init);
}) as typeof fetch;
const { setStorageModeForTests } = await import('../../src/config/storage-mode.ts');
setStorageModeForTests('localStorage');
document.body.innerHTML = `<aside id="fileSidebar"><span id="fileSidebarTitle">Files</span><button id="btnFileSidebarCollapse"></button><button id="btnIssuesPanelToggle"></button><button id="btnFileTreeRefresh"></button><div id="fileSidebarFilesView"></div><div id="gitPanelRoot" hidden></div><div id="issuesSidebarRoot" hidden></div></aside><div id="sDot"></div><div id="sText"></div>`;
const store = await import('../../src/state/issues-store.ts');
const { setWorkspaceFromServer } = await import('../../src/state/workspace.ts');
const { setLocalServerAvailableForTests } = await import('../../src/tools/config.ts');
const { resetFilePanelStateForTests } = await import('../../src/state/file-panel.ts');
const { openIssuesSidebar, showWorkspaceIssues } = await import('../../src/ui/issues-sidebar.ts');
const { closeFileSidebar, closeMobileFileSidebar, toggleFileSidebarLayout } = await import('../../src/ui/file-layout.ts');
const { isIssuesSidebarActive } = await import('../../src/ui/file-sidebar-view.ts');
const { buildIssueRowMenuItems } = await import('../../src/ui/issues-page.ts');
setLocalServerAvailableForTests(false);
setWorkspaceFromServer({ path: 'C:/Projects/Minnow', label: 'Minnow', isDefault: false });
store.setIssuesStateForTests({ version: 2, schemaRevision: 3, nextId: 1, issues: [] });
const input = () => document.getElementById('issuesSidebarDraft') as HTMLTextAreaElement;
function type(text: string): void {
  input().value = text;
  input().dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event);
}
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(check(), 'UI operation completed');
}
after(async () => { store.setIssuesStateForTests(null); resetFilePanelStateForTests(); await dom.happyDOM.close(); globalThis.fetch = originalFetch; });

test('sidebar creates and expands in the background while capture stays ready', async () => {
  await openIssuesSidebar();
  assert.equal(isIssuesSidebarActive(), true);
  assert.equal(document.getElementById('fileSidebarFilesView')!.hasAttribute('hidden'), true);
  type('Preview loses focus\nReproduce by switching tabs.');
  const issuesButton = document.getElementById('btnIssuesPanelToggle')!;
  for (const mobile of [false, true]) {
    const originalMatchMedia = dom.matchMedia;
    dom.matchMedia = ((query: string) => ({ matches: mobile, media: query })) as typeof dom.matchMedia;
    try {
      await openIssuesSidebar();
      assert.equal(issuesButton.classList.contains('is-active'), true);
      assert.equal(issuesButton.getAttribute('aria-pressed'), 'true');
      if (mobile) closeMobileFileSidebar();
      else closeFileSidebar();
      assert.equal(issuesButton.classList.contains('is-active'), false);
      assert.equal(issuesButton.getAttribute('aria-pressed'), 'false');
      assert.equal(isIssuesSidebarActive(), true);
      await openIssuesSidebar();
      assert.equal(issuesButton.classList.contains('is-active'), true);
      assert.equal(issuesButton.getAttribute('aria-pressed'), 'true');
      assert.equal(input().value, 'Preview loses focus\nReproduce by switching tabs.');
    } finally {
      dom.matchMedia = originalMatchMedia;
    }
  }
  await toggleFileSidebarLayout();
  assert.equal(isIssuesSidebarActive(), false);
  await openIssuesSidebar();
  assert.equal(input().value, 'Preview loses focus\nReproduce by switching tabs.');
  const { setExpandIssueFetcherForTests } = await import('../../src/ui/issues-expand.ts');
  let finishExpansion!: () => void;
  setExpandIssueFetcherForTests(async () => {
    await new Promise<void>((resolve) => { finishExpansion = resolve; });
    return { draft: { title: 'Preview returns focus', description: '', type: 'bug' } };
  });
  document.querySelector<HTMLButtonElement>('[data-expand]')!.click();
  await until(() => input().value === '' && Boolean(finishExpansion));
  assert.equal(store.listIssues().length, 1);
  const issue = store.listIssues()[0];
  assert.equal(issue.title, 'Preview loses focus');
  assert.equal(issue.description, 'Reproduce by switching tabs.');
  assert.equal(issue.workspacePath, 'C:/Projects/Minnow');
  assert.equal(document.getElementById('issuesNewForm')?.classList.contains('is-open') ?? false, false);
  assert.equal(input().disabled, false);
  assert.equal(document.activeElement, input());
  type('Next issue');
  finishExpansion();
  await until(() => store.findIssueById(issue.id)?.title === 'Preview returns focus');
  setExpandIssueFetcherForTests(null);
  assert.equal(store.findIssueById(issue.id)?.type, 'bug');
  assert.equal(input().value, 'Next issue');
  assert.equal(document.activeElement, input());
  document.querySelector<HTMLFormElement>('.issues-sidebar__capture')!.dispatchEvent(new dom.Event('submit', { cancelable: true }) as unknown as Event);
  await until(() => input().value === '');
  assert.equal(store.listIssues().length, 2);
  store.deleteIssue(store.listIssues().find((entry) => entry.id !== issue.id)!.id);
  document.querySelector<HTMLButtonElement>('[data-issue-id]')!.click();
  assert.match(document.querySelector('.issues-sidebar__detail')!.textContent ?? '', /Reproduce by switching tabs/);
  assert.equal(window.location.hash, '');
  let viewed = false;
  let edited = false;
  const items = await buildIssueRowMenuItems(issue, [issue.id], { view: () => { viewed = true; }, edit: () => { edited = true; } });
  items.find((item) => item.id === 'open')!.onSelect!();
  items.find((item) => item.id === 'edit')!.onSelect!();
  assert.ok(viewed && edited);
  for (const id of ['send-to-chat', 'change-status', 'change-priority', 'change-type', 'change-labels', 'change-project', 'change-assignee', 'delete']) assert.ok(items.some((item) => item.id === id), id);
  assert.equal(items.some((item) => item.id === 'select'), false);
});

test('sidebar shares editable detail and chips while preserving the main app selection', async () => {
  const { openIssueDetail, closeIssueDetail, getSelectedIssueId, refreshIssueDetailIfOpen } = await import('../../src/ui/issues-detail.ts');
  const { getIssuesTaxonomySync } = await import('../../src/state/issues-taxonomy-store.ts');
  const { createIssueTypeChip, createIssueStatusChip, createIssuePriorityChip } = await import('../../src/issues/type-icons.ts');
  const { getIssueLabelSwatch } = store;
  const original = store.listIssues()[0];
  store.updateIssue(original.id, { labels: ['onboarding'], priority: 'high' });
  const parent = store.addIssue({ title: 'Parent issue', type: 'task', workspacePath: 'C:/Projects/Minnow' });
  store.updateIssue(original.id, { parentId: parent.id });
  document.body.insertAdjacentHTML('beforeend', '<main id="issuesView" class="issues-page"><div class="issues-shell"><div class="issues-body"></div></div></main>');
  openIssueDetail(parent.id);
  const appEditor = document.querySelector('#issuesDetailHost .mn-editor');
  const sidebar = document.getElementById('issuesSidebarRoot')!;
  sidebar.querySelector<HTMLButtonElement>('.issues-sidebar__detail-toolbar button')!.click();
  const search = sidebar.querySelector<HTMLInputElement>('input[type="search"]')!;
  search.value = original.id;
  search.dispatchEvent(new dom.Event('input', { bubbles: true }) as unknown as Event);
  const row = sidebar.querySelector('.issues-sidebar__row')!;
  const taxonomy = getIssuesTaxonomySync();
  const issue = store.findIssueById(original.id)!;
  for (const [selector, chip] of [
    ['.issues-type-chip', createIssueTypeChip(issue.type, taxonomy.types.find((entry) => entry.id === issue.type))],
    ['.issues-status-chip', createIssueStatusChip(issue.status, taxonomy.statuses.find((entry) => entry.id === issue.status))],
    ['.issues-priority-chip', createIssuePriorityChip(issue.priority, taxonomy.priorities.find((entry) => entry.id === issue.priority))],
  ] as const) assert.equal(row.querySelector(selector)?.outerHTML, chip.outerHTML);
  assert.equal(row.querySelector<HTMLElement>('.issues-label-chip')?.dataset.swatch, getIssueLabelSwatch('onboarding'));
  const list = sidebar.querySelector<HTMLElement>('.issues-sidebar__list')!;
  list.scrollTop = 120;
  row.querySelector<HTMLButtonElement>('[data-issue-id]')!.click();
  const title = sidebar.querySelector<HTMLTextAreaElement>('.issues-detail__title')!;
  assert.ok(title);
  assert.ok(sidebar.querySelector('.issues-comments__composer'));
  assert.equal(getSelectedIssueId(), parent.id);
  assert.equal(document.querySelector('#issuesDetailHost .mn-editor'), appEditor);
  title.focus();
  title.value = 'Updated in Code';
  store.updateIssue(parent.id, { title: 'Background update' });
  assert.equal(sidebar.querySelector('.issues-detail__title'), title, 'background updates retain the active editor');
  title.dispatchEvent(new dom.Event('change') as unknown as Event);
  assert.equal(store.findIssueById(original.id)?.title, 'Updated in Code');
  sidebar.querySelector('.mn-editor__para')!.textContent = 'Edited without leaving Code.';
  sidebar.querySelector<HTMLButtonElement>('.issues-sidebar__detail-toolbar button')!.click();
  assert.equal(store.findIssueById(original.id)?.description, 'Edited without leaving Code.');
  assert.equal(search.value, original.id);
  assert.equal(list.scrollTop, 120);
  assert.equal((document.activeElement as HTMLElement).dataset.issueId, original.id);
  sidebar.querySelector<HTMLButtonElement>('[data-issue-id]')!.click();
  sidebar.querySelector<HTMLButtonElement>('.issues-detail__parent-line-btn')!.click();
  assert.equal(sidebar.querySelector<HTMLElement>('.issues-detail')?.dataset.issueId, parent.id);
  assert.equal(window.location.hash, '');
  const cards = store.listIssues().map((card) => card.id === parent.id ? { ...card, title: 'Expanded from shared action' } : card);
  store.setIssuesStateForTests({ version: 2, schemaRevision: 3, nextId: 20, issues: cards });
  refreshIssueDetailIfOpen();
  assert.equal(sidebar.querySelector<HTMLTextAreaElement>('.issues-detail__title')?.value, 'Expanded from shared action');
  assert.equal(document.querySelector<HTMLTextAreaElement>('#issuesDetailHost .issues-detail__title')?.value, 'Expanded from shared action');
  sidebar.querySelector<HTMLButtonElement>('.issues-detail__close')!.click();
  assert.equal(sidebar.querySelector<HTMLElement>('.issues-sidebar__detail')!.hidden, true);
  assert.equal(getSelectedIssueId(), parent.id, 'closing Code detail does not close the main app detail');
  closeIssueDetail();
});

test('View all issues navigates from Code to the Issues app', async () => {
  const { getRouterStateForTests, resetOsRouterForTests } = await import('../../src/os/router.ts');
  window.location.hash = '#/app/code/chat';
  await openIssuesSidebar();
  document.querySelector<HTMLButtonElement>('.issues-sidebar__all')!.click();
  await until(() => window.location.hash === '#/app/issues');
  assert.equal(getRouterStateForTests().foregroundAppId, 'issues');
  assert.equal(document.querySelector('.issues-page--embedded'), null);
  resetOsRouterForTests();
});

test('sidebar filter menus combine properties, remove chips and retain workspace-local selections', async () => {
  await openIssuesSidebar();
  const sidebar = document.getElementById('issuesSidebarRoot')!;
  const search = sidebar.querySelector<HTMLInputElement>('input[type="search"]')!;
  search.value = '';
  search.dispatchEvent(new dom.Event('input') as unknown as Event);
  const target = store.listIssues().find((issue) => issue.type === 'bug')!;
  const rows = () => [...sidebar.querySelectorAll<HTMLElement>('[data-issue-id]')].map((row) => row.dataset.issueId);
  const choose = (property: string, value: string) => {
    sidebar.querySelector<HTMLButtonElement>('[data-add-filter]')!.click();
    document.querySelector<HTMLButtonElement>(`[role="menuitem"][data-id="${property}"]`)!.click();
    document.querySelector<HTMLButtonElement>(`[role="menuitem"][data-id="${value}"]`)!.click();
  };
  choose('type', 'bug');
  assert.deepEqual(rows(), [target.id]);
  assert.equal(sidebar.querySelector('[data-chip-id="type"]')?.textContent, 'Type: Bug ×');
  choose('priority', 'low');
  assert.deepEqual(rows(), []);
  assert.match(sidebar.querySelector('.issues-sidebar__empty')!.textContent!, /Remove a filter/);
  const priority = sidebar.querySelector<HTMLButtonElement>('[data-chip-id="priority"]')!;
  priority.focus();
  priority.click();
  assert.equal(document.activeElement, sidebar.querySelector('[data-add-filter]'));
  choose('priority', 'high');
  choose('status', target.status);
  choose('projectId', 'no-project');
  assert.deepEqual(rows(), [target.id]);
  assert.equal(sidebar.querySelector('[data-count]')?.textContent, '1 issue');
  sidebar.querySelector<HTMLButtonElement>('[data-issue-id]')!.click();
  sidebar.querySelector<HTMLButtonElement>('.issues-sidebar__detail-toolbar button')!.click();
  assert.equal(sidebar.querySelectorAll('[data-chip-id]').length, 4);
  setWorkspaceFromServer({ path: 'C:/Projects/Other', label: 'Other', isDefault: false });
  await openIssuesSidebar();
  assert.equal(sidebar.querySelectorAll('[data-chip-id]').length, 0);
  setWorkspaceFromServer({ path: 'C:/Projects/Minnow', label: 'Minnow', isDefault: false });
  await openIssuesSidebar();
  assert.equal(sidebar.querySelectorAll('[data-chip-id]').length, 4);
  assert.deepEqual(rows(), [target.id]);
  for (const chip of sidebar.querySelectorAll<HTMLButtonElement>('[data-chip-id]')) chip.click();
  assert.equal(sidebar.querySelectorAll('[data-chip-id]').length, 0);
  assert.ok(rows().length > 1);
});

function fileDrag(type: string, files: File[] = [], types = ['Files']): Event {
  const event = new dom.Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'dataTransfer', { value: { files, types, dropEffect: '', getData: () => '' } });
  return event as unknown as Event;
}

function pasteFiles(files: File[], itemsOnly = false): Event {
  const event = new dom.Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: {
    files: itemsOnly ? [] : files,
    items: files.map((file) => ({ kind: 'file', getAsFile: () => file })),
  } });
  return event as unknown as Event;
}

test('sidebar queues removable files, rejects folders and oversized files, and keeps files per workspace', async () => {
  await openIssuesSidebar();
  type('With attachments');
  const form = document.querySelector<HTMLFormElement>('.issues-sidebar__capture')!;
  const drag = fileDrag('dragover');
  input().dispatchEvent(drag);
  assert.equal(drag.defaultPrevented, true);
  assert.ok(form.classList.contains('is-drop-target'));
  const plain = fileDrag('dragover', [], ['text/plain']);
  input().dispatchEvent(plain);
  assert.equal(plain.defaultPrevented, false);
  const large = new dom.File(['x'], 'large.png', { type: 'image/png' });
  Object.defineProperty(large, 'size', { value: 13 * 1024 * 1024 });
  const dropped = fileDrag('drop', [
    new dom.File(['image'], 'screen.png', { type: 'image/png' }) as unknown as File,
    new dom.File(['log'], 'debug.txt', { type: 'text/plain' }) as unknown as File,
    new dom.File([], 'folder', { type: 'inode/directory' }) as unknown as File,
    large as unknown as File,
  ]);
  input().dispatchEvent(dropped);
  assert.equal(dropped.defaultPrevented, true);
  assert.equal(form.classList.contains('is-drop-target'), false);
  assert.equal(form.querySelectorAll('.issues-sidebar__file').length, 2);
  assert.match(document.getElementById('issuesSidebarFeedback')!.textContent!, /folders.*12 MB/);
  form.querySelector<HTMLButtonElement>('[aria-label="Remove debug.txt"]')!.click();
  assert.equal(form.querySelectorAll('.issues-sidebar__file').length, 1);
  setWorkspaceFromServer({ path: 'C:/Projects/Other', label: 'Other', isDefault: false });
  await openIssuesSidebar();
  assert.equal(form.querySelectorAll('.issues-sidebar__file').length, 0);
  setWorkspaceFromServer({ path: 'C:/Projects/Minnow', label: 'Minnow', isDefault: false });
  await openIssuesSidebar();
  assert.equal(input().value, 'With attachments');
  assert.match(form.querySelector('[data-draft-files]')!.textContent!, /screen.png/);
});

test('sidebar uploads images and files before clearing capture and retries without duplicates', async () => {
  const previousFetch = globalThis.fetch;
  const uploads: Array<{ issueId: string; name: string; mime: string; data: string }> = [];
  let fail = true;
  globalThis.fetch = (async (url, init) => {
    if (url !== '/api/issues/attachments') return previousFetch(url, init);
    const body = JSON.parse(String(init?.body));
    uploads.push(body);
    if (body.name === 'debug.txt' && fail) return new Response(JSON.stringify({ error: 'Upload interrupted' }), { status: 500 });
    return new Response(JSON.stringify({ attachment: {
      key: `${body.issueId}/${body.name}`, name: body.name, path: `/attachments/${body.issueId}/${body.name}`, mime: body.mime, bytes: 5,
    } }));
  }) as typeof fetch;
  setLocalServerAvailableForTests(true);
  try {
    input().dispatchEvent(pasteFiles([new dom.File(['log'], 'debug.txt', { type: 'text/plain' }) as unknown as File]));
    const before = store.listIssues().length;
    document.querySelector<HTMLButtonElement>('[data-create]')!.click();
    await until(() => document.querySelector('[data-create]')!.textContent === 'Retry save');
    assert.equal(store.listIssues().length, before + 1);
    const issue = store.listIssues().find((entry) => entry.title === 'With attachments')!;
    assert.deepEqual(issue.attachments?.map((entry) => entry.name), ['screen.png']);
    assert.equal(input().value, 'With attachments');
    assert.match(document.getElementById('issuesSidebarFeedback')!.textContent!, /Upload interrupted/);
    assert.equal(document.querySelectorAll('.issues-sidebar__file').length, 1);
    input().dispatchEvent(pasteFiles([new dom.File(['x'], 'ignored.txt') as unknown as File]));
    assert.equal(document.querySelectorAll('.issues-sidebar__file').length, 1);
    fail = false;
    document.querySelector<HTMLButtonElement>('[data-create]')!.click();
    await until(() => input().value === '');
    assert.equal(store.listIssues().length, before + 1);
    assert.deepEqual(store.findIssueById(issue.id)?.attachments?.map((entry) => entry.name), ['screen.png', 'debug.txt']);
    assert.deepEqual(uploads.map((entry) => entry.name), ['screen.png', 'debug.txt', 'debug.txt']);
    assert.ok(uploads.every((entry) => entry.issueId === issue.id));
    assert.equal(uploads[0].mime, 'image/png');
    assert.equal(atob(uploads[0].data), 'image');
    assert.equal(document.querySelectorAll('.issues-sidebar__file').length, 0);
  } finally {
    globalThis.fetch = previousFetch;
    setLocalServerAvailableForTests(false);
  }
});

test('Expand waits for attachments and upload completion preserves another workspace draft', async () => {
  await openIssuesSidebar();
  type('Expand attached issue');
  input().dispatchEvent(fileDrag('drop', [new dom.File(['image'], 'expand.png', { type: 'image/png' }) as unknown as File]));
  const previousFetch = globalThis.fetch;
  const { setExpandIssueFetcherForTests } = await import('../../src/ui/issues-expand.ts');
  let releaseUpload!: () => void;
  let expanded = false;
  globalThis.fetch = (async (url, init) => {
    if (url !== '/api/issues/attachments') return previousFetch(url, init);
    const body = JSON.parse(String(init?.body));
    await new Promise<void>((resolve) => { releaseUpload = resolve; });
    return new Response(JSON.stringify({ attachment: {
      key: `${body.issueId}/${body.name}`, name: body.name, path: `/attachments/${body.issueId}/${body.name}`, mime: body.mime, bytes: 5,
    } }));
  }) as typeof fetch;
  setExpandIssueFetcherForTests(async () => {
    const issue = store.listIssues().find((entry) => entry.title === 'Expand attached issue')!;
    assert.deepEqual(issue.attachments?.map((entry) => entry.name), ['expand.png']);
    expanded = true;
    return { draft: { title: 'Expanded with attachment', description: '', type: 'bug' } };
  });
  setLocalServerAvailableForTests(true);
  try {
    document.querySelector<HTMLButtonElement>('[data-expand]')!.click();
    await until(() => Boolean(releaseUpload));
    assert.equal(expanded, false);
    assert.equal(input().disabled, true);
    input().dispatchEvent(pasteFiles([new dom.File(['x'], 'ignored-paste.txt') as unknown as File]));
    input().dispatchEvent(fileDrag('drop', [new dom.File(['x'], 'ignored.txt') as unknown as File]));
    assert.equal(document.querySelectorAll('.issues-sidebar__file').length, 1);
    setWorkspaceFromServer({ path: 'C:/Projects/Other', label: 'Other', isDefault: false });
    await openIssuesSidebar();
    releaseUpload();
    await until(() => expanded && !input().disabled);
    type('Keep this other draft');
    await until(() => store.listIssues().some((entry) => entry.title === 'Expanded with attachment'));
    assert.equal(input().value, 'Keep this other draft');
    assert.equal(store.listIssues().find((entry) => entry.title === 'Expanded with attachment')?.workspacePath, 'C:/Projects/Minnow');
    setWorkspaceFromServer({ path: 'C:/Projects/Minnow', label: 'Minnow', isDefault: false });
    await openIssuesSidebar();
    assert.equal(input().value, '');
    assert.equal(document.querySelectorAll('.issues-sidebar__file').length, 0);
  } finally {
    globalThis.fetch = previousFetch;
    setLocalServerAvailableForTests(false);
    setExpandIssueFetcherForTests(null);
  }
});


test('sidebar pastes clipboard files and image items once, validates size and leaves text paste untouched', async () => {
  await openIssuesSidebar();
  type('Pasted attachments');
  const image = new dom.File(['image'], 'clipboard.png', { type: 'image/png' }) as unknown as File;
  const imagePaste = pasteFiles([image], true);
  input().dispatchEvent(imagePaste);
  assert.equal(imagePaste.defaultPrevented, true);
  const file = new dom.File(['log'], 'pasted.txt', { type: 'text/plain' }) as unknown as File;
  const filePaste = pasteFiles([file]);
  input().dispatchEvent(filePaste);
  assert.equal(filePaste.defaultPrevented, true);
  const rows = () => [...document.querySelectorAll('.issues-sidebar__file')];
  assert.equal(rows().length, 2, 'files present in both clipboard files and items are queued once');
  assert.match(rows()[0].textContent!, /clipboard.png/);
  assert.match(rows()[1].textContent!, /pasted.txt/);
  const oversized = new dom.File(['x'], 'large.png', { type: 'image/png' });
  Object.defineProperty(oversized, 'size', { value: 13 * 1024 * 1024 });
  input().dispatchEvent(pasteFiles([oversized as unknown as File]));
  assert.equal(rows().length, 2);
  assert.match(document.getElementById('issuesSidebarFeedback')!.textContent!, /12 MB/);
  const textPaste = new dom.Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(textPaste, 'clipboardData', { value: {
    files: [], items: [{ kind: 'string', getAsFile: () => null }], getData: () => 'Plain text',
  } });
  input().dispatchEvent(textPaste as unknown as Event);
  assert.equal(textPaste.defaultPrevented, false);
  assert.equal(input().value, 'Pasted attachments');
  assert.equal(rows().length, 2);
  for (const row of rows()) row.querySelector<HTMLButtonElement>('button')!.click();
  assert.equal(rows().length, 0);
});

test('workspace Issues surface opens the full workspace list and retains filters between tab switches', async () => {
  const workspacePath = 'C:/Projects/IssuesSurface';
  setWorkspaceFromServer({ path: workspacePath, label: 'Issues surface', isDefault: false });
  const openIssue = store.addIssue({ title: 'An open issue', workspacePath });
  const closedIssue = store.addIssue({ title: 'A completed issue', workspacePath });
  store.updateIssue(closedIssue.id, { status: 'done' });
  store.addIssue({ title: 'Another workspace', workspacePath: 'C:/Projects/Other' });
  const host = document.createElement('div');
  host.className = 'issues-sidebar graphite-issues-panel';
  document.body.append(host);

  await showWorkspaceIssues(host);
  const filter = host.querySelector('select')!;
  const rows = () => [...host.querySelectorAll<HTMLElement>('[data-issue-id]')].map(row => row.dataset.issueId);
  assert.equal(filter.value, 'all');
  assert.deepEqual(new Set(rows()), new Set([openIssue.id, closedIssue.id]));
  filter.value = 'open';
  filter.dispatchEvent(new dom.Event('change') as unknown as Event);
  host.hidden = true;
  host.hidden = false;
  await showWorkspaceIssues(host);
  assert.equal(filter.value, 'open');
  assert.deepEqual(rows(), [openIssue.id]);

  host.querySelector<HTMLButtonElement>('[data-issue-id]')!.click();
  assert.equal(host.querySelector<HTMLElement>('.issues-sidebar__detail')!.hidden, false);
  await showWorkspaceIssues(host, true);
  assert.equal(filter.value, 'all');
  assert.equal(host.querySelector<HTMLElement>('.issues-sidebar__detail')!.hidden, true);
  assert.deepEqual(new Set(rows()), new Set([openIssue.id, closedIssue.id]));
});

test('workspace Issues side panel shows child issues and filters and sorts by repo', async (t) => {
  const workspacePath = 'C:/Projects/Coltiva';
  const frontendPath = `${workspacePath}/coltiva-frontend`;
  const baselineFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    if (!String(url).startsWith('/api/workspace/repos')) return baselineFetch(url, init);
    const target = new URL(String(url), 'http://localhost').searchParams.get('checkout');
    const repo = (id: string, absPath: string) => ({ id, relPath: id, absPath, isRoot: id === '.', remote: null });
    return Response.json({ repos: target === frontendPath ? [repo('.', frontendPath)] : [
      repo('coltiva-backend', `${workspacePath}/coltiva-backend`),
      repo('coltiva-frontend', frontendPath),
    ] });
  });
  setWorkspaceFromServer({ path: workspacePath, label: 'Coltiva', isDefault: false });
  const frontend = store.addIssue({ title: 'Frontend card', workspacePath: frontendPath });
  const backend = store.addIssue({ title: 'Backend card', workspacePath, repos: ['coltiva-backend'] });
  const both = store.addIssue({ title: 'Both repos', workspacePath, repos: ['coltiva-backend', 'coltiva-frontend'] });
  const host = document.createElement('div');
  host.className = 'issues-sidebar graphite-issues-panel';
  document.body.append(host);
  await showWorkspaceIssues(host);
  const rows = () => [...host.querySelectorAll<HTMLElement>('[data-issue-id]')].map((row) => row.dataset.issueId);
  assert.deepEqual(new Set(rows()), new Set([frontend.id, backend.id, both.id]));
  const sort = host.querySelector<HTMLSelectElement>('[data-workspace-sort]')!;
  assert.equal(sort.hidden, false);
  sort.value = 'asc';
  sort.dispatchEvent(new dom.Event('change'));
  assert.deepEqual(rows(), [backend.id, both.id, frontend.id]);
  sort.value = 'desc';
  sort.dispatchEvent(new dom.Event('change'));
  assert.deepEqual(rows(), [frontend.id, both.id, backend.id]);
  const frontendLabel = host.querySelector<HTMLButtonElement>('[aria-label="Filter by coltiva-frontend"]')!;
  frontendLabel.click();
  assert.deepEqual(rows(), [frontend.id, both.id]);
  assert.equal(host.querySelector<HTMLElement>('.issues-sidebar__detail')!.hidden, true);
  host.querySelector<HTMLButtonElement>('[data-chip-id="workspace"]')!.click();
  host.querySelector<HTMLButtonElement>('[data-add-filter]')!.click();
  document.querySelector<HTMLButtonElement>('.mn-menu__item[data-id="workspace"]')!.click();
  document.querySelector<HTMLButtonElement>('.mn-menu__item[data-id="repo:coltiva-backend"]')!.click();
  assert.deepEqual(rows(), [both.id, backend.id]);

  setWorkspaceFromServer({ path: frontendPath, label: 'Coltiva frontend', isDefault: false });
  await showWorkspaceIssues(host);
  assert.deepEqual(rows(), [frontend.id]);
  assert.equal(sort.hidden, true);
  assert.equal(host.querySelector('.issues-sidebar__workspace'), null);
});

test('the side panel lists and filters the issues of every folder', async (t) => {
  const web = 'C:/Projects/shop-web';
  const api = 'D:/Projects/shop-api';
  const baselineFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
    if (!String(url).startsWith('/api/workspace/repos')) return baselineFetch(url, init);
    const repo = (id: string, absPath: string) => ({ id, relPath: id, absPath, isRoot: id === '.', remote: null, ...(id === '@api' ? { folderId: 'api', folderName: 'shop-api' } : {}) });
    return Response.json({ repos: [repo('.', web), repo('@api', api)] });
  });
  const folders = [{ id: '.', name: 'shop-web', path: web, isMain: true }, { id: 'api', name: 'shop-api', path: api, isMain: false }];
  setWorkspaceFromServer({ path: web, label: 'shop-web', isDefault: false, folders });
  const main = store.addIssue({ title: 'Web card', workspacePath: web });
  const added = store.addIssue({ title: 'Api card', workspacePath: api });
  const host = document.createElement('div');
  host.className = 'issues-sidebar graphite-issues-panel';
  document.body.append(host);
  await showWorkspaceIssues(host);
  const rows = () => [...host.querySelectorAll<HTMLElement>('[data-issue-id]')].map((row) => row.dataset.issueId).sort();
  assert.deepEqual(rows(), [main.id, added.id].sort());
  host.querySelector<HTMLButtonElement>('[data-add-filter]')!.click();
  document.querySelector<HTMLButtonElement>('.mn-menu__item[data-id="workspace"]')!.click();
  assert.ok([...document.querySelectorAll('.mn-menu__label')].some((node) => node.textContent === 'All folders'));
  assert.equal(document.querySelector('.mn-menu__item[data-id="repo:@api"]') === null, true, 'a folder is listed once');
  document.querySelector<HTMLButtonElement>(`.mn-menu__item[data-id="folder:${api}"]`)!.click();
  assert.deepEqual(rows(), [added.id]);

  setWorkspaceFromServer({ path: web, label: 'shop-web', isDefault: false, folders: folders.slice(0, 1) });
  await showWorkspaceIssues(host);
  assert.deepEqual(rows(), [main.id]);
  host.remove();
});
