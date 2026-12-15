/**
 * What the Issues list says when it is empty.
 *
 * It used to show one line for every case: "File one with Quick capture or
 * New issue (C)", naming a Quick capture input the current layout hides, and
 * the same line when filters hid every issue, with no way to clear them.
 */

import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { Window } from 'happy-dom';

const dom = new Window({ url: 'http://localhost/' });
for (const name of ['window', 'document', 'localStorage', 'HTMLElement', 'HTMLLabelElement', 'HTMLButtonElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLTextAreaElement', 'HTMLFormElement', 'HTMLParagraphElement', 'Node', 'NodeFilter', 'Element', 'SVGElement', 'AbortController', 'AbortSignal'] as const) {
  (globalThis as Record<string, unknown>)[name] = name === 'window' ? dom : dom[name];
}
globalThis.getComputedStyle = dom.getComputedStyle.bind(dom) as typeof getComputedStyle;
document.body.innerHTML = '<main id="issuesView"></main><div id="sDot"></div><div id="sText"></div>';
const { initIssuesPage, openIssues, renderIssuesPanel } = await import('../../src/ui/issues-page.ts');
const store = await import('../../src/state/issues-store.ts');
const { createDefaultIssuesTaxonomy } = await import('../../src/issues/taxonomy.ts');
const { setIssuesTaxonomyForTests } = await import('../../src/state/issues-taxonomy-store.ts');
const { setWorkspaceFromServer } = await import('../../src/state/workspace.ts');
const { fetchWorkspaceRepos } = await import('../../src/state/workspace-repos.ts');
const config = await import('../../src/tools/config.ts');
config.setLocalServerAvailableForTests(false);

const originalFetch = globalThis.fetch;
let repos: unknown[] = [];
globalThis.fetch = (async () => Response.json({ ok: true, repos })) as typeof fetch;

setWorkspaceFromServer({ path: 'C:/empty-one', label: 'empty-one', isDefault: false });
store.setIssuesStateForTests({ version: 2, schemaRevision: 3, nextId: 1, issues: [] });
initIssuesPage();
await openIssues({ screen: 'issues' });

after(() => {
  document.getElementById('btnIssuesNewCancel')?.click();
  setIssuesTaxonomyForTests(null);
  store.setIssuesStateForTests(null);
  globalThis.fetch = originalFetch;
  dom.close();
});

beforeEach(() => {
  document.getElementById('btnIssuesNewCancel')?.click();
  setIssuesTaxonomyForTests(null);
});

const mount = () => document.getElementById('issuesPanelMount')!;
const empty = () => mount().querySelector<HTMLElement>('.issues-empty')!;
const form = () => document.getElementById('issuesNewForm') as HTMLFormElement | null;
const button = (label: string) =>
  [...empty().querySelectorAll<HTMLButtonElement>('button')].find((el) => el.textContent?.trim().startsWith(label));
const description = () => document.querySelector('#issuesNewDescriptionHost .mn-editor__body')?.textContent ?? '';
async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(check(), what);
}

test('a workspace with no issues explains them and offers three filled-in starting points', async () => {
  renderIssuesPanel();
  const block = empty();
  assert.equal(block.classList.contains('hidden'), false);
  assert.equal(block.querySelector('.issues-empty__title')?.textContent, 'Start tracking work');
  assert.match(block.textContent!, /An issue is a bug, task or idea you want done\. Write it down, then hand it to an agent from the issue’s Work on this panel\./);
  assert.doesNotMatch(block.textContent!, /Quick capture/, 'never points at the hidden Quick capture input');
  assert.deepEqual(
    [...block.querySelectorAll('.issues-empty__pick')].map((el) => el.textContent?.trim()),
    ['Report a bug', 'Plan a feature', 'Add a task'],
  );
  const create = button('New issue');
  assert.ok(create, 'a New issue button');
  assert.equal(create.getAttribute('aria-keyshortcuts'), 'C');
  assert.equal(button('Import from GitHub'), undefined, 'no GitHub import without a GitHub remote');

  button('Report a bug')!.click();
  await until(() => Boolean(form()?.classList.contains('is-open')), 'the pick opens the New issue form');
  assert.equal((document.getElementById('issuesNewType') as HTMLInputElement).value, 'bug');
  assert.match(description(), /What happened/);
  assert.match(description(), /Steps to reproduce/);
  assert.equal(store.listIssues().length, 0, 'nothing is created until the form is submitted');
});

test('a pick whose type was deleted falls back to a task', async () => {
  const taxonomy = createDefaultIssuesTaxonomy();
  setIssuesTaxonomyForTests({ ...taxonomy, types: taxonomy.types.filter((type) => type.id !== 'feature') });
  renderIssuesPanel();
  button('Plan a feature')!.click();
  await until(() => Boolean(form()?.classList.contains('is-open')), 'the pick opens the New issue form');
  assert.equal((document.getElementById('issuesNewType') as HTMLInputElement).value, 'task');
  assert.match(description(), /Done when/);
});

test('Import from GitHub appears when the workspace has a GitHub remote', async () => {
  repos = [{ id: '.', relPath: '.', absPath: 'C:/empty-two', isRoot: true, remote: { host: 'github', slug: 'acme/app' } }];
  setWorkspaceFromServer({ path: 'C:/empty-two', label: 'empty-two', isDefault: false });
  await fetchWorkspaceRepos({ workspacePath: 'C:/empty-two' });
  await openIssues({ screen: 'issues' });
  await until(() => Boolean(button('Import from GitHub')), 'the GitHub import button appears');
});

test('when filters hide every issue, the list says so and Clear filters brings them back', async () => {
  store.setIssuesStateForTests({
    version: 2, schemaRevision: 3, nextId: 2,
    issues: [{
      id: 'MIN-1', type: 'task', title: 'Fix login', description: '', status: 'todo', priority: 'none',
      labels: [], workspacePath: 'C:/empty-two', createdAt: 1, updatedAt: 1, source: 'user',
    }],
  } as never);
  const search = document.getElementById('issuesSearch') as HTMLInputElement;
  search.value = 'nothing matches this';
  search.dispatchEvent(new dom.Event('input', { bubbles: true }));
  assert.equal(mount().querySelector('.issues-row'), null);
  assert.match(empty().textContent!, /No issues match these filters\./);
  assert.equal(empty().querySelector('.issues-empty__title'), null, 'not the first-run block');

  const clear = button('Clear filters');
  assert.ok(clear, 'a Clear filters button');
  clear.click();
  assert.equal(search.value, '');
  assert.ok(mount().querySelector('.issues-row[data-issue-id="MIN-1"]'), 'the issue shows again');
  assert.equal(empty().classList.contains('hidden'), true);
});
