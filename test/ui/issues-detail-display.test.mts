/**
 * Peek panel DOM contract: description-first sticky, one header row per rail
 * section, and a body only where the section has content.
 *
 * Cards are injected via `setIssuesStateForTests` so addIssue cannot schedule a
 * persist that hangs the runner waiting on /api.
 */

import assert from 'node:assert/strict';
import { afterEach, describe, test } from 'node:test';
import { Window } from 'happy-dom';

import type { IssueCard } from '../../src/types.ts';
import { ISSUES_COMPAT_VERSION, ISSUES_SCHEMA_VERSION } from '../../src/types.ts';
import type { Chat, SessionState } from '../../src/types.ts';
import { defaultSessionState } from '../../src/config/defaults.ts';
import { setChatRunActivity, disposeChatRunActivity } from '../../src/state/chat-run-activity.ts';
import { createEmptyChatObject, setSessionStateForTests } from '../../src/state/sessions.ts';

const { findIssueById, setIssuesStateForTests } = await import('../../src/state/issues-store.ts');
const { closeIssueDetail, openIssueDetail, refreshIssueDetailIfOpen } = await import('../../src/ui/issues-detail.ts');
const { resetIssuesDetailLayoutForTests } = await import('../../src/ui/issues-detail-layout.ts');
const { resetDetailSectionsForTests } = await import('../../src/ui/issues-detail-section.ts');
const { resetGhAvailableCache } = await import('../../src/chat/issues/git-actions.ts');
const { resetIssuesGithubForTests, setIssuesGithubMode } = await import(
  '../../src/state/issues-github.ts'
);
const { setLocalServerAvailableForTests, setToolConfigForTests } = await import(
  '../../src/tools/config.ts'
);
const { defaultToolConfig } = await import('../../src/config/defaults.ts');

const FIXED_NOW = 1_710_000_006_000;

let domWindow: Window | null = null;

function setupDom(): void {
  const window = new Window({ url: 'http://localhost/' });
  domWindow = window;
  globalThis.window = window as unknown as Window & typeof globalThis.window;
  globalThis.document = window.document;
  globalThis.HTMLElement = window.HTMLElement;
  globalThis.Node = window.Node;
  globalThis.NodeFilter = window.NodeFilter;
  globalThis.Element = window.Element;
  globalThis.SVGElement = window.SVGElement;
  globalThis.getComputedStyle = window.getComputedStyle.bind(window);
  setLocalServerAvailableForTests(false);
  setToolConfigForTests(defaultToolConfig());
  resetIssuesGithubForTests();
  setIssuesGithubMode('off');

  document.body.innerHTML = `
    <main id="issuesView" class="issues-page">
      <div class="issues-shell">
        <div class="issues-body"></div>
      </div>
    </main>
  `;
}

function seedIssues(issues: IssueCard[]): void {
  setIssuesStateForTests({
    version: ISSUES_COMPAT_VERSION,
    schemaRevision: ISSUES_SCHEMA_VERSION,
    nextId: 5,
    issues,
    workspaces: {},
  });
}

function headingTexts(root: Element): string[] {
  return [...root.querySelectorAll('.issues-detail__section-title')].map(
    (el) => el.textContent ?? '',
  );
}

/** Count pill beside a rail section's name, or undefined when it has none. */
function sectionCount(root: Element, key: string): string | undefined {
  return (
    root
      .querySelector(`[data-section="${key}"] .issues-detail__row-value`)
      ?.textContent ?? undefined
  );
}

function sectionBody(root: Element, key: string): HTMLElement | null {
  return root.querySelector(`[data-section="${key}"] .issues-detail__section-body`);
}

/** Body children the reader can actually see (latent pickers/fields excluded). */
function visibleBodyChildren(root: Element, key: string): Element[] {
  const body = sectionBody(root, key);
  return [...(body?.children ?? [])].filter((el) => !el.hasAttribute('hidden'));
}

function buttonByLabel(root: Element, label: string): HTMLButtonElement | null {
  return root.querySelector(`button[aria-label="${label}"]`);
}

afterEach(() => {
  closeIssueDetail();
  disposeChatRunActivity();
  resetIssuesDetailLayoutForTests();
  resetDetailSectionsForTests();
  resetGhAvailableCache();
  resetIssuesGithubForTests();
  setIssuesStateForTests(null);
  setSessionStateForTests(null);
  domWindow?.close();
  domWindow = null;
});

describe('issues detail display', () => {
  test('the Repositories row shows the workspace repo as the GitHub default', async (t) => {
    setupDom();
    const workspacePath = '/workspace-with-root';
    const repos = ['backend', '.'].map((id) => ({
      id, relPath: id, absPath: id === '.' ? workspacePath : `${workspacePath}/${id}`, isRoot: id === '.', remote: null,
    }));
    t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) =>
      String(input).startsWith('/api/workspace/repos') ? Response.json({ ok: true, repos }) : Response.json({}));
    seedIssues([{
      id: 'GET-3', title: 'Default repo', description: '', type: 'task', status: 'backlog',
      priority: 'none', labels: [], source: 'user', workspacePath,
      createdAt: FIXED_NOW, updatedAt: FIXED_NOW,
    }]);
    openIssueDetail('GET-3');
    for (let i = 0; i < 20 && !sectionCount(document.body, 'repos'); i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(sectionCount(document.body, 'repos'), 'Workspace (default)');
    assert.equal(findIssueById('GET-3')?.repos, undefined);
  });

  test('several folders: the detail names the folder and keeps a target that left', async (t) => {
    setupDom();
    const { resetWorkspaceStateForTests, setWorkspaceFromServer } = await import('../../src/state/workspace.ts');
    const repo = (id: string, absPath: string) => ({ id, relPath: id, absPath, isRoot: id === '.', remote: null });
    t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL) =>
      String(input).startsWith('/api/workspace/repos') ? Response.json({ ok: true, repos: [repo('.', '/shop/web')] }) : Response.json({}));
    t.after(() => resetWorkspaceStateForTests());
    const folders = [{ id: '.', name: 'web', path: '/shop/web', isMain: true }, { id: 'api', name: 'api', path: '/shop/api', isMain: false }];
    const base = { description: '', type: 'task', status: 'todo', priority: 'none', labels: [], source: 'user', createdAt: FIXED_NOW, updatedAt: FIXED_NOW } as const;
    seedIssues([
      { ...base, id: 'API-1', title: 'In api', workspacePath: '/shop/api', labels: [] },
      { ...base, id: 'WEB-1', title: 'Lost target', workspacePath: '/shop/web', labels: [], repos: ['@ops'],
        github: { number: 5, url: 'https://github.com/acme/ops/issues/5', repo: 'acme/ops', syncedAt: 1 } },
    ]);
    setWorkspaceFromServer({ path: '/shop/web', label: 'web', isDefault: false, folders });
    openIssueDetail('API-1');
    assert.equal(sectionCount(document.body, 'folder'), 'api');

    setWorkspaceFromServer({ path: '/shop/web', label: 'web', isDefault: false, folders: folders.slice(0, 1) });
    openIssueDetail('WEB-1');
    assert.equal(sectionCount(document.body, 'folder'), undefined, 'one folder: no Folder row');
    const row = () => document.querySelector('[data-section="repos"]')?.textContent ?? '';
    for (let i = 0; i < 20 && !document.body.textContent?.includes('not in this workspace'); i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.match(row() || document.body.textContent!, /ops is not in this workspace/);
    assert.match(document.body.textContent!, /Sync paused/);
    assert.deepEqual(findIssueById('WEB-1')?.repos, ['@ops']);
  });

  test('Git actions let a multi-repo issue choose the checkout, push, and PR destination', async (t) => {
    setupDom();
    setLocalServerAvailableForTests(true);
    const workspacePath = '/multi';
    const repos = ['apps/api/backend', 'frontend'].map((id) => ({
      id, relPath: id, absPath: `${workspacePath}/${id}`, isRoot: false, remote: null,
    }));
    const calls: Record<string, unknown>[] = [];
    t.mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.startsWith('/api/workspace/repos')) {
        assert.equal(new URL(url, 'http://localhost').searchParams.get('checkout'), workspacePath);
        return Response.json({ ok: true, repos });
      }
      if (url === '/api/tools') return Response.json({ result: 'gh version 2.80.0' });
      if (url !== '/api/git') return Response.json({});
      const body = JSON.parse(String(init?.body));
      calls.push(body);
      if (body.op === 'forgeStatus') return Response.json({ ok: true, supported: true, authenticated: true });
      if (body.op === 'branches') return Response.json({ ok: true, local: [], ...(String(body.cwd).startsWith('/trees/issue') ? { current: 'minnow/issue' } : {}) });
      if (body.op === 'checkoutSwitch') return Response.json({ ok: true, branch: body.branch });
      if (body.op === 'push') return Response.json({ ok: true });
      if (body.op === 'prCreate') return Response.json({ ok: true, url: 'https://github.com/acme/web/pull/7' });
      return Response.json({ ok: false });
    });
    seedIssues([{
      id: 'GET-3', title: 'Fix checkout', description: '', type: 'task', status: 'backlog',
      priority: 'none', labels: [], source: 'user', workspacePath, repos: repos.map((repo) => repo.id),
      createdAt: FIXED_NOW, updatedAt: FIXED_NOW,
    }]);
    openIssueDetail('GET-3');
    const select = (id: string) => {
      const button = [...document.querySelectorAll<HTMLButtonElement>('[role="menu"] button')]
        .find((row) => row.dataset.id === id);
      assert.ok(button, `Missing Git menu action ${id}`);
      button.click();
    };
    const choose = async (action: string, repo: string) => {
      buttonByLabel(document.body, 'Git actions')!.click();
      select(action);
      for (let i = 0; i < 20 && !document.querySelector('[role="menu"]'); i++) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      select(repo);
    };
    await choose('git-branch', 'apps/api/backend');
    for (let i = 0; i < 20 && !findIssueById('GET-3')?.gitLinks?.length; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    await choose('git-pr', 'frontend');
    for (let i = 0; i < 20 && !findIssueById('GET-3')?.gitLinks?.some((link) => link.kind === 'pr'); i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    const mutations = calls.filter((call) => ['checkoutSwitch', 'push', 'prCreate'].includes(String(call.op)));
    assert.deepEqual(mutations.map((call) => [call.op, call.cwd, call.repo]), [
      ['checkoutSwitch', workspacePath, 'apps/api/backend'],
      ['checkoutSwitch', workspacePath, 'frontend'],
      ['push', workspacePath, 'frontend'],
      ['prCreate', workspacePath, 'frontend'],
    ]);
    assert.equal(mutations[2].branch, mutations[1].branch);
    assert.equal(mutations[3].head, mutations[2].branch);
    assert.deepEqual(findIssueById('GET-3')?.gitLinks?.map((link) => [link.kind, link.repo]), [
      ['branch', 'apps/api/backend'], ['branch', 'frontend'], ['pr', 'frontend'],
    ]);

    const chat = createEmptyChatObject('model', workspacePath);
    const mirror = '/trees/issue';
    const rows = repos.map(repo => ({ id: repo.id, path: repo.absPath, checkoutIdentity: repo.id,
      commonIdentity: repo.id, gitIdentity: repo.id, branch: 'develop', head: 'a'.repeat(40) }));
    chat.worktreeRoot = mirror;
    chat.workspacePreparation = {
      status: 'ready', binding: { path: mirror, checkoutIdentity: 'mirror', branch: 'minnow/issue',
        repos: rows.map(row => ({ ...row, path: `${mirror}/${row.id}`, branch: 'minnow/issue' })) },
      intent: { version: 1, kind: 'automatic', id: 'setup', chatId: chat.id, projectId: 'project', sourceWorkspaceId: 'source',
        slotPath: mirror, title: chat.name, source: { path: workspacePath, checkoutIdentity: 'source', repos: rows } },
    };
    setSessionStateForTests({ chats: [chat], activeId: chat.id });
    findIssueById('GET-3')!.chatIds = [chat.id];
    refreshIssueDetailIfOpen();
    calls.length = 0;
    await choose('git-pr', 'apps/api/backend');
    for (let i = 0; i < 20 && !calls.some((call) => call.op === 'prCreate'); i++) {
      await new Promise(resolve => setTimeout(resolve, 5));
    }
    assert.deepEqual(calls.filter(call => ['checkoutSwitch', 'push', 'prCreate'].includes(String(call.op)))
      .map(call => [call.op, call.cwd, call.branch || call.head, call.base]), [
      ['push', `${mirror}/apps/api/backend`, 'minnow/issue', undefined],
      ['prCreate', `${mirror}/apps/api/backend`, 'minnow/issue', 'develop'],
    ]);
  });

  test('launch card shows model and worktree beside Start chat with an empty prompt', () => {
    setupDom();
    seedIssues([{
      id: 'GET-3', title: 'Fix the thread launcher', description: '', type: 'task',
      status: 'backlog', priority: 'none', labels: [], source: 'user',
      workspacePath: '/repo', createdAt: FIXED_NOW, updatedAt: FIXED_NOW,
    }]);
    openIssueDetail('GET-3');

    const actions = () => document.querySelector<HTMLElement>('.issues-detail__compact-actions')!;
    const worktree = () => actions().querySelector<HTMLButtonElement>('.issues-detail__use-worktree')!;
    const button = (selector: string, label: string) =>
      [...document.querySelectorAll<HTMLButtonElement>(selector)].find((el) => el.textContent?.trim() === label)!;
    const prompt = document.querySelector<HTMLTextAreaElement>('.issues-detail__compact-launch textarea')!;
    assert.equal(prompt.value, '', 'the launch prompt must not be pre-typed');
    assert.ok(prompt.placeholder);
    assert.equal(document.querySelector('[aria-controls="issueLaunchOptions"]'), null);
    assert.ok(actions().querySelector('.issues-detail__model'));
    assert.ok(worktree());
    assert.equal(document.querySelectorAll('.issues-detail__use-worktree').length, 1);
    assert.equal(document.querySelector('.issues-workflow-menu-wrap'), null);
    assert.ok(button('.issues-detail__compact-actions button', 'Start chat'));

    assert.equal(worktree().getAttribute('aria-pressed'), 'false');
    button('.issues-detail__compact-actions button', 'New worktree').click();
    assert.equal(worktree().getAttribute('aria-pressed'), 'true');
    refreshIssueDetailIfOpen();
    assert.equal(worktree().getAttribute('aria-pressed'), 'true');
    worktree().click();
    assert.equal(worktree().getAttribute('aria-pressed'), 'false');

  });

  test('description line breaks render without rewriting an untouched issue', () => {
    setupDom();
    const description = 'Test available models.<br><br>Use the spreadsheet.';
    seedIssues([{
      id: 'GET-3', title: 'Model testing', description, type: 'task',
      status: 'backlog', priority: 'none', labels: [], source: 'user',
      workspacePath: '/repo', createdAt: FIXED_NOW, updatedAt: FIXED_NOW,
    }]);
    openIssueDetail('GET-3');
    const paragraph = document.querySelector('.mn-editor__para');
    assert.equal(paragraph?.querySelectorAll('br').length, 2);
    assert.equal(paragraph?.textContent, 'Test available models.Use the spreadsheet.');
    closeIssueDetail();
    assert.equal(findIssueById('GET-3')?.description, description);
  });

  test('wrapped title editing saves a single line and Enter respects composition', () => {
    setupDom();
    seedIssues([{
      id: 'GET-3', type: 'task', title: 'Original title', description: '',
      status: 'backlog', priority: 'none', labels: [], workspacePath: '',
      createdAt: FIXED_NOW, updatedAt: FIXED_NOW, source: 'user',
    }]);
    openIssueDetail('GET-3');
    const title = document.querySelector<HTMLTextAreaElement>('.issues-detail__title');
    assert.ok(title);
    assert.equal(title.tagName, 'TEXTAREA');
    title.value = '  Longer title\nwith pasted content  ';
    title.dispatchEvent(new domWindow!.Event('change'));
    assert.equal(findIssueById('GET-3')?.title, 'Longer title with pasted content');

    title.focus();
    const composing = new domWindow!.KeyboardEvent('keydown', {
      key: 'Enter', isComposing: true, cancelable: true,
    });
    title.dispatchEvent(composing);
    assert.equal(composing.defaultPrevented, false);
    assert.equal(document.activeElement, title);
    const enter = new domWindow!.KeyboardEvent('keydown', { key: 'Enter', cancelable: true });
    title.dispatchEvent(enter);
    assert.equal(enter.defaultPrevented, true);
    assert.notEqual(document.activeElement, title);

    title.value = '   ';
    title.dispatchEvent(new domWindow!.Event('change'));
    assert.equal(findIssueById('GET-3')?.title, 'Longer title with pasted content');
    assert.equal(title.value, 'Longer title with pasted content');
  });

  test('empty peek is identity, description, and one row per rail section', () => {
    setupDom();
    seedIssues([
      {
        id: 'GET-3',
        type: 'task',
        title: 'test',
        description: '',
        status: 'backlog',
        priority: 'none',
        labels: ['TEST'],
        workspacePath: 'C:/Users/dukky/Projects/getsitdone',
        createdAt: FIXED_NOW,
        updatedAt: FIXED_NOW,
        source: 'user',
      },
    ]);

    openIssueDetail('GET-3');

    const sticky = document.querySelector('.issues-detail__sticky');
    const scroll = document.querySelector('.issues-detail__scroll');
    assert.ok(sticky);
    assert.ok(scroll);

    assert.equal(sticky.querySelector('.issues-detail__id')?.textContent, 'GET-3');
    assert.equal(
      sticky.querySelector('.issues-detail__id')?.getAttribute('aria-label'),
      'Copy issue id GET-3',
    );
    assert.equal(
      sticky.querySelector('.issues-detail__close')?.getAttribute('aria-label'),
      'Close issue detail',
    );
    assert.ok(sticky.querySelector('.issues-detail__layout-expand'));
    assert.equal(
      sticky.querySelector('.issues-detail__more')?.getAttribute('aria-label'),
      'Issue actions',
    );
    assert.equal(sticky.querySelector('.issues-detail__delete'), null);
    assert.equal(sticky.querySelectorAll('select').length, 0);
    assert.ok(scroll.querySelector('.issues-detail__prop[aria-label="Type: Task"]'));
    assert.ok(scroll.querySelector('.issues-detail__prop[aria-haspopup="menu"]'));
    assert.deepEqual(
      [...scroll.querySelectorAll('.issues-detail__props .issues-detail__property-label')].map((el) => el.textContent),
      ['Status', 'Type', 'Priority'],
    );
    assert.equal(scroll.querySelector('.issues-detail__rail .issues-workflow-menu-wrap'), null);
    assert.ok(scroll.querySelector('.issues-detail__properties .issues-detail__labels'));
    assert.ok(scroll.querySelector('.issues-detail__rail > .issues-detail__workflow'));
    assert.equal(sticky.querySelector('.issues-detail__workflow'), null);
    assert.equal(sticky.textContent?.includes('Send to background'), false);
    // Priority is a picker like the others, so it carries a glyph too.
    assert.ok(scroll.querySelector('.issues-priority-chip .issues-priority-chip__icon'));

    // Three zones: document, links rail, conversation.
    assert.ok(scroll.querySelector('.issues-detail__doc'));
    assert.ok(scroll.querySelector('.issues-detail__rail'));
    assert.ok(scroll.querySelector('.issues-detail__talk'));

    const titles = headingTexts(scroll);
    assert.equal(titles.includes('Description'), true);
    assert.equal(titles.includes('Plan'), false, 'no plan file, no Plan section');
    assert.equal(titles.includes('Related'), false, 'no refs, no Related section');
    // Everything else is one labelled row, so nothing is an orphan form control.
    for (const heading of ['Code', 'Attachments', 'Git', 'Chats']) {
      assert.ok(titles.includes(heading), `${heading} row is missing`);
    }

    // No counts and no bodies for the sections with nothing in them.
    for (const key of ['code', 'attachments', 'sub-issues', 'chats']) {
      assert.equal(sectionCount(scroll, key), undefined, `${key} should have no count`);
      assert.equal(visibleBodyChildren(scroll, key).length, 0, `${key} body should be latent`);
    }

    const copy = scroll.textContent ?? '';
    assert.equal(copy.includes('No code links yet.'), false);
    assert.equal(copy.includes('No sub-issues yet.'), false);
    assert.equal(copy.includes('No chats yet.'), false);
    assert.equal(copy.includes('No plan yet.'), false);
    assert.equal(copy.includes('No related issues yet.'), false);

    // Add affordances live in the header, and the code field waits behind one.
    assert.ok(buttonByLabel(scroll, 'Add code link'));
    assert.ok(buttonByLabel(scroll, 'Attach files'));
    assert.ok(buttonByLabel(scroll, 'Add a sub-issue'));
    assert.ok(buttonByLabel(scroll, 'Add a chat'));
    const gitActions = buttonByLabel(scroll, 'Git actions');
    assert.ok(gitActions);

    let pasteRow = scroll.querySelector(
      '[data-section="code"] .issues-detail__add-code',
    ) as HTMLElement | null;
    assert.equal(pasteRow, null, 'the paste field is created by +, not always present');
    buttonByLabel(scroll, 'Add code link')?.click();
    pasteRow = scroll.querySelector('[data-section="code"] .issues-detail__add-code');
    assert.ok(pasteRow);
    assert.equal(pasteRow.hidden, false);

    gitActions?.click();
    assert.ok(
      [...document.querySelectorAll('[role="menu"] button')].some(
        (btn) => btn.textContent?.includes('Create branch'),
      ),
    );
    assert.ok(scroll.querySelector('.issues-detail__section--document'));
    assert.ok(scroll.querySelector('.issues-detail__section--meta'));
  });

  test('filled peek counts what a section holds and folds it away on demand', () => {
    setupDom();
    seedIssues([
      {
        id: 'GET-4',
        type: 'task',
        title: 'Has body',
        description: 'A real description.',
        status: 'backlog',
        priority: 'none',
        labels: [],
        workspacePath: '/repo',
        createdAt: FIXED_NOW,
        updatedAt: FIXED_NOW,
        source: 'user',
        planPath: 'documentation/plans/issues/GET-4.md',
        codeRefs: [{ path: 'src/ui/issues-detail.ts', startLine: 12 }],
        issueRefs: [{ issueId: 'GET-3', kind: 'related', addedAt: FIXED_NOW }],
      },
    ]);

    openIssueDetail('GET-4');

    const scroll = document.querySelector('.issues-detail__scroll');
    assert.ok(scroll);
    const titles = headingTexts(scroll);
    assert.ok(titles.includes('Code'));
    assert.ok(titles.includes('Plan'));
    assert.ok(titles.includes('Related'));
    assert.equal(titles.includes('Description'), true);

    assert.equal(sectionCount(scroll, 'code'), 'issues-detail.ts');
    assert.equal(sectionCount(scroll, 'related'), '1');
    assert.equal(sectionCount(scroll, 'attachments'), undefined);

    // A section with content folds, and the fold survives a re-render.
    const codeLabel = scroll.querySelector(
      '[data-section="code"] button.issues-detail__row-trigger',
    ) as HTMLButtonElement | null;
    assert.ok(codeLabel, 'a section with content is collapsible');
    const codeAction = codeLabel.parentElement?.querySelector('.issues-detail__row-trailing button');
    assert.ok(codeAction, 'a populated resource keeps its separate add action');
    assert.equal(codeLabel.contains(codeAction), false);
    assert.equal(codeLabel.getAttribute('aria-expanded'), 'false');
    codeLabel.click();
    assert.equal(codeLabel.getAttribute('aria-expanded'), 'true');
    assert.equal(sectionBody(scroll, 'code')?.hidden, false);

    openIssueDetail('GET-4');
    const repainted = document.querySelector('.issues-detail__scroll');
    assert.ok(repainted);
    assert.equal(
      repainted
        .querySelector('[data-section="code"] button.issues-detail__row-trigger')
        ?.getAttribute('aria-expanded'),
      'true',
      'the fold is remembered across renders',
    );

    // Empty sections still expose an add action, so their row is a button.
    assert.equal(repainted.querySelectorAll('[data-section="attachments"] .issues-detail__row button').length, 1);
    assert.ok(repainted.querySelector('[data-section="attachments"] button.issues-detail__row-trigger[aria-label]'));
  });

  test('linked GitHub issue lives in Git, not a second GITHUB block', () => {
    setupDom();
    setIssuesGithubMode('mirror');
    seedIssues([
      {
        id: 'GET-7',
        type: 'task',
        title: 'Linked',
        description: '',
        status: 'backlog',
        priority: 'none',
        labels: [],
        workspacePath: '/repo',
        createdAt: FIXED_NOW,
        updatedAt: FIXED_NOW,
        source: 'github',
        github: {
          number: 5,
          url: 'https://github.com/acme/app/issues/5',
          syncedAt: FIXED_NOW,
          localUpdatedAt: FIXED_NOW,
        },
        gitLinks: [
          {
            kind: 'github-issue',
            ref: '#5',
            url: 'https://github.com/acme/app/issues/5',
            title: 'GH issue: #5',
            addedAt: FIXED_NOW,
          },
        ],
      },
    ]);

    openIssueDetail('GET-7');

    const scroll = document.querySelector('.issues-detail__scroll');
    assert.ok(scroll);
    const titles = headingTexts(scroll);
    assert.ok(titles.includes('Git'));
    assert.equal(titles.includes('GitHub'), false);
    const copy = scroll.textContent ?? '';
    assert.equal(copy.includes('Linked to #5'), false);
    assert.equal(copy.includes('GH issue: #5'), false);
    assert.equal(copy.includes('Sync this issue'), false);
    assert.match(copy, /#5/);
    assert.match(copy, /synced/);
    const githubRow = scroll.querySelector('.issues-detail__git-chip--github');
    assert.ok(githubRow);
    assert.ok([...githubRow.querySelectorAll('button')].some((btn) => btn.textContent === 'Open'));
    assert.ok([...githubRow.querySelectorAll('button')].some((btn) => btn.textContent === 'Sync'));
    assert.equal(githubRow.querySelector('a'), null);
    assert.equal(scroll.querySelectorAll('.issues-detail__git-chip').length, 1);

    const linked = findIssueById('GET-7')!;
    seedIssues([{ ...linked, updatedAt: FIXED_NOW + 1,
      github: { ...linked.github!, localChangedAt: FIXED_NOW + 1 } }]);
    refreshIssueDetailIfOpen();
    const identity = document.querySelector('.issues-detail__identity');
    assert.ok(identity?.querySelector('.issues-detail__id'));
    assert.equal(identity?.querySelector('.issues-github-sync-badge')?.textContent, 'GitHub · Needs push');
    assert.equal(identity?.querySelector('.issues-github-reference')?.textContent, '#5');
    const input = document.querySelector<HTMLInputElement>('[aria-label="GitHub assignees"]')!;
    input.focus();
    input.value = '@ada, @sam';
    input.blur();
    assert.deepEqual(findIssueById('GET-7')?.githubAssignees, ['ada', 'sam']);
  });

  test('Push to GitHub is in the Git toolbar only when mirror is on and unlinked', () => {
    setupDom();
    setIssuesGithubMode('mirror');
    seedIssues([
      {
        id: 'GET-8',
        type: 'task',
        title: 'Unlinked',
        description: '',
        status: 'backlog',
        priority: 'none',
        labels: [],
        workspacePath: '/repo',
        createdAt: FIXED_NOW,
        updatedAt: FIXED_NOW,
        source: 'user',
      },
    ]);

    openIssueDetail('GET-8');

    const scroll = document.querySelector('.issues-detail__scroll');
    assert.ok(scroll);
    assert.ok(headingTexts(scroll).includes('Git'));
    const gitActions = scroll.querySelector(
      '[data-section="git"] button[aria-label="Git actions"]',
    ) as HTMLButtonElement | null;
    assert.ok(gitActions);
    gitActions.click();
    assert.ok(
      [...document.querySelectorAll('[role="menu"] button')].some(
        (btn) => btn.textContent?.includes('Push to GitHub'),
      ),
    );
    const link = [...document.querySelectorAll<HTMLButtonElement>('[role="menu"] button')]
      .find(btn => btn.textContent?.includes('Link a commit or URL'));
    assert.ok(link);
    link.click();
    const sha = scroll.querySelector<HTMLInputElement>('input[aria-label="Commit sha"]');
    assert.ok(sha);
    assert.equal(sha.closest('[hidden]'), null);
  });

  test('typing a description in peek is written to the store on close', () => {
    setupDom();
    seedIssues([
      {
        id: 'GET-3',
        type: 'task',
        title: 'test',
        description: '',
        status: 'backlog',
        priority: 'none',
        labels: [],
        workspacePath: '/repo',
        createdAt: FIXED_NOW,
        updatedAt: FIXED_NOW,
        source: 'user',
      },
    ]);

    openIssueDetail('GET-3');
    const para = document.querySelector('.mn-editor__para');
    assert.ok(para);
    para.textContent = 'Repro: save from peek.';
    closeIssueDetail();

    assert.equal(findIssueById('GET-3')?.description, 'Repro: save from peek.');
  });

  test('editing an existing description is written to the store on close', () => {
    setupDom();
    seedIssues([
      {
        id: 'GET-4',
        type: 'task',
        title: 'Has body',
        description: 'A real description.',
        status: 'backlog',
        priority: 'none',
        labels: [],
        workspacePath: '/repo',
        createdAt: FIXED_NOW,
        updatedAt: FIXED_NOW,
        source: 'user',
      },
    ]);

    openIssueDetail('GET-4');
    const para = document.querySelector('.mn-editor__para');
    assert.ok(para);
    para.textContent = 'Updated description.';
    closeIssueDetail();

    assert.equal(findIssueById('GET-4')?.description, 'Updated description.');
  });

  test('agent comments and activity are rendered, not silently stored', () => {
    setupDom();
    seedIssues([
      {
        id: 'GET-5',
        type: 'task',
        title: 'agent reported back',
        description: '',
        status: 'backlog',
        priority: 'none',
        labels: [],
        workspacePath: '/repo',
        createdAt: FIXED_NOW,
        updatedAt: FIXED_NOW,
        source: 'user',
        comments: [
          {
            id: 'cmt-1',
            authorKind: 'agent',
            author: 'builder',
            body: 'Found it: **two** parses.',
            createdAt: FIXED_NOW,
          },
        ],
        activity: [
          { id: 'act-1', kind: 'moved', at: FIXED_NOW + 1000, actorKind: 'agent' },
        ],
      },
    ]);

    openIssueDetail('GET-5');

    const comment = document.querySelector('.issues-comment');
    assert.ok(comment, 'an agent comment must be visible in the panel');
    assert.ok(comment.classList.contains('issues-comment--agent'));
    assert.match(comment.textContent ?? '', /builder/);
    assert.match(comment.textContent ?? '', /two/);
    assert.ok(comment.querySelector('strong'), 'comment markdown is rendered');
    assert.ok(document.querySelector('.issues-activity-row'), 'activity is shown too');
    assert.ok(document.querySelector('.issues-comments__input'), 'a composer is offered');
    assert.ok(headingTexts(document.body).includes('Comments'));
    assert.equal(sectionCount(document.body, 'comments'), '1');
  });

  test('an issue with no comments is a labelled Activity row and a composer', () => {
    setupDom();
    seedIssues([
      {
        id: 'GET-6',
        type: 'task',
        title: 'quiet',
        description: '',
        status: 'backlog',
        priority: 'none',
        labels: [],
        workspacePath: '/repo',
        createdAt: FIXED_NOW,
        updatedAt: FIXED_NOW,
        source: 'user',
      },
    ]);

    openIssueDetail('GET-6');

    assert.equal(document.querySelector('.issues-comment'), null);
    assert.ok(document.querySelector('.issues-comments__input'));
    const titles = headingTexts(document.body);
    assert.ok(titles.includes('Activity'), 'the composer keeps a name');
    assert.equal(titles.includes('Comments'), false);
    assert.equal(sectionCount(document.body, 'comments'), undefined);
  });

  test('Chats section lists linked sessions and unlinks without deleting the chat', () => {
    setupDom();
    const chat: Chat = {
      id: 'chat-issue-1',
      name: 'Fix header',
      workspacePath: '/repo',
      modelId: '',
      modeId: 'debug',
      history: [],
      historyLoaded: true,
      lastStats: null,
      modelInfo: {},
      updatedAt: FIXED_NOW,
      lastMessageAt: FIXED_NOW,
    };
    const sessions: SessionState = { ...defaultSessionState(), version: 6, activeId: chat.id, chats: [chat] };
    setSessionStateForTests(sessions);
    seedIssues([
      {
        id: 'GET-9',
        type: 'task',
        title: 'Header',
        description: '',
        status: 'todo',
        priority: 'none',
        labels: [],
        workspacePath: '/repo',
        createdAt: FIXED_NOW,
        updatedAt: FIXED_NOW,
        source: 'user',
        chatIds: ['chat-issue-1', 'gone-chat'],
      },
    ]);

    openIssueDetail('GET-9');

    const scroll = document.querySelector('.issues-detail__scroll');
    assert.ok(scroll);
    assert.ok(headingTexts(scroll).includes('Chats'));
    assert.equal(sectionCount(scroll, 'chats'), '2');
    const copy = scroll.textContent ?? '';
    assert.match(copy, /Fix header/);
    assert.match(copy, /Debug/);
    assert.match(copy, /Ready/);
    const liveStatus = scroll.querySelector<HTMLElement>('[data-linked-chat-activity="chat-issue-1"]');
    assert.ok(liveStatus);
    setChatRunActivity(chat.id, 'running');
    assert.equal(liveStatus.textContent, 'running');
    setChatRunActivity(chat.id, 'completed');
    assert.equal(liveStatus.textContent, 'finished');
    assert.equal(scroll.querySelector('[data-linked-chat-activity="chat-issue-1"]'), liveStatus);
    assert.equal(findIssueById('GET-9')?.status, 'todo');
    assert.match(copy, /Chat unavailable/);
    assert.ok(buttonByLabel(scroll, 'Add a chat'));

    const removeLive = [...scroll.querySelectorAll('.issues-detail__chat-remove')].find(
      (btn) => btn.getAttribute('aria-label') === 'Remove chat Fix header from this issue',
    );
    assert.ok(removeLive);
    assert.ok(removeLive.classList.contains('issues-detail__sec-btn'));
    assert.ok(removeLive.classList.contains('issues-detail__sec-btn--danger'));
    removeLive.click();

    assert.deepEqual(findIssueById('GET-9')?.chatIds, ['gone-chat']);
    assert.equal(sessions.chats.some((row) => row.id === 'chat-issue-1'), true);
  });

  test('empty Chats section is one row with a + control', () => {
    setupDom();
    seedIssues([
      {
        id: 'GET-10',
        type: 'task',
        title: 'Fresh',
        description: '',
        status: 'todo',
        priority: 'none',
        labels: [],
        workspacePath: '/repo',
        createdAt: FIXED_NOW,
        updatedAt: FIXED_NOW,
        source: 'user',
      },
    ]);

    openIssueDetail('GET-10');
    const scroll = document.querySelector('.issues-detail__scroll');
    assert.ok(scroll);
    assert.ok(headingTexts(scroll).includes('Chats'));
    assert.equal(scroll.textContent?.includes('No chats yet.'), false);
    assert.equal(sectionCount(scroll, 'chats'), undefined);
    assert.equal(visibleBodyChildren(scroll, 'chats').length, 0);
    assert.ok(buttonByLabel(scroll, 'Add a chat'));
  });
});

describe('issues detail Copy issue action', () => {
  test('the actions dropdown copies the whole card as Markdown', async () => {
    setupDom();
    const copied: string[] = [];
    Object.defineProperty(globalThis, 'navigator', {
      value: { clipboard: { writeText: async (text: string) => void copied.push(text) } },
      configurable: true,
      writable: true,
    });
    seedIssues([
      {
        id: 'GET-20',
        type: 'task',
        title: 'Copy me',
        description: 'Body text.',
        status: 'todo',
        priority: 'none',
        labels: ['ui'],
        workspacePath: '/repo',
        createdAt: FIXED_NOW,
        updatedAt: FIXED_NOW,
        source: 'user',
        comments: [
          { id: 'c1', authorKind: 'user', author: 'Henri', body: 'Note one.', createdAt: FIXED_NOW },
        ],
      },
    ]);

    openIssueDetail('GET-20');
    const more = document.querySelector<HTMLButtonElement>('.issues-detail__more');
    assert.ok(more);
    more.click();

    const item = document.querySelector<HTMLButtonElement>(
      '[role="menu"] button[data-id="copy-issue"]',
    );
    assert.ok(item, 'Copy issue row is in the dropdown');
    assert.match(item.textContent ?? '', /Copy issue/);
    item.click();
    await new Promise((resolve) => setTimeout(resolve, 0));

    assert.equal(copied.length, 1);
    const text = copied[0] ?? '';
    assert.match(text, /^# GET-20 — Copy me\n/);
    assert.match(text, /- Labels: ui/);
    assert.match(text, /## Description\n\nBody text\./);
    assert.match(text, /## Comments \(1\)\n\n### Henri · /);
    assert.match(text, /Note one\./);
  });
});
