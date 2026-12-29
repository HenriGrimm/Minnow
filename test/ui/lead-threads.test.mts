import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { Window } from 'happy-dom';
import { setSessionStateForTests } from '../../src/state/sessions';
import type { Chat, SessionState } from '../../src/types';

const chat = (id: string, extra: Partial<Chat> = {}) => ({ id, name: id, workspacePath: '/work/app', history: [], startedByLead: 'lead', ...extra }) as unknown as Chat;
const lead = chat('lead', { startedByLead: undefined, lead: { version: 1, projectId: 'p' } });
const execution = (status: string) => ({ status, executionId: 'e' }) as Chat['agentExecution'];
const chats = [
  lead,
  chat('ask', { name: 'Polish the phone app', lastMessageAt: 10, agentRequestSummary: [{ requestId: 'r', kind: 'question' }],
    codeChangePullRequest: { number: 418, url: 'https://github.com/a/b/pull/418' } }),
  chat('run', { name: 'Build exports', lastMessageAt: 20, agentExecution: execution('running'),
    history: [{ role: 'assistant', content: 'Running **the tests**' }] as Chat['history'] }),
  chat('old', { name: 'Old notes', lastMessageAt: 30 }),
  chat('done', { name: 'Finished work', lastMessageAt: 5, unread: true, agentExecution: execution('completed') }),
  chat('broken', { name: 'Broken build', lastMessageAt: 4, agentExecution: execution('failed') }),
  chat('put-away', { archivedAt: 1 }),
  chat('stranger', { startedByLead: 'someone-else' }),
];

beforeEach(() => {
  const win = new Window({ url: 'http://localhost/#/app/code/chat' });
  Object.assign(globalThis, {
    window: win, document: win.document, localStorage: win.localStorage, HTMLElement: win.HTMLElement, MutationObserver: win.MutationObserver,
    fetch: async () => new Response('{}', { status: 503 }),
  });
  setSessionStateForTests({ version: 6, activeId: 'lead', sidebarCollapsed: false, chats } as unknown as SessionState);
});

test('threads group by who acts next, with unread results first among the idle', async () => {
  const { listLeadThreads, filterLeadThreads } = await import('../../src/ui/surfaces/lead-threads');
  const threads = listLeadThreads(chats, 'lead', { chats: [
    { chatId: 'far', title: 'Windows tests', state: 'needs_you', requests: [{ requestId: 'q', kind: 'approval' }], computer: { id: 'c', name: 'Studio', online: true } },
    { chatId: 'ask', title: 'local rows are not repeated', state: 'needs_you', requests: [] },
  ] });
  const group = (id: string) => threads.filter(thread => thread.group === id).map(thread => thread.id);
  assert.deepEqual(group('waiting'), ['ask', 'far']);
  assert.deepEqual(group('working'), ['run']);
  assert.deepEqual(group('idle'), ['done', 'old', 'broken']);
  assert.equal(threads.find(thread => thread.id === 'run')!.detail, 'Running the tests');
  assert.equal(threads.find(thread => thread.id === 'far')!.detail, 'Needs your approval · on Studio');
  assert.equal(threads.find(thread => thread.id === 'broken')!.failed, true);
  assert.deepEqual(filterLeadThreads(threads, '#418').map(thread => thread.id), ['ask']);
  assert.deepEqual(filterLeadThreads(threads, 'EXPORTS build').map(thread => thread.id), ['run']);
});

test('the page searches, folds groups and remembers the fold', async () => {
  const { createLeadThreads } = await import('../../src/ui/surfaces/lead-threads');
  const view = createLeadThreads(lead);
  document.body.append(view.root);
  view.setVisible(true);
  const headings = () => [...view.root.querySelectorAll('.lead-threads__heading')].map(node => node.textContent);
  assert.deepEqual(headings(), ['Waiting on you · 1', 'Working · 1', 'Idle · 3']);
  assert.equal(view.root.querySelector('[data-thread-id="ask"] .lead-thread__pr')?.textContent, '#418');
  assert.equal(view.root.querySelectorAll('.lead-thread__unread').length, 1);

  view.root.querySelector<HTMLButtonElement>('[data-group="idle"] .lead-threads__heading')!.click();
  assert.equal(view.root.querySelectorAll('[data-group="idle"] .lead-thread').length, 0);
  const search = view.root.querySelector('input')!;
  search.value = 'notes';
  search.dispatchEvent(new window.Event('input'));
  assert.deepEqual([...view.root.querySelectorAll<HTMLElement>('.lead-thread')].map(row => row.dataset.threadId), ['old'], 'a search looks inside folded groups');
  search.value = 'nothing like it';
  search.dispatchEvent(new window.Event('input'));
  assert.match(view.root.querySelector('.lead-threads__empty')!.textContent!, /No threads match/);
  view.dispose();

  const again = createLeadThreads(lead);
  assert.equal(again.root.querySelectorAll('[data-group="idle"] .lead-thread').length, 0);
  assert.equal(again.root.querySelectorAll('[data-group="waiting"] .lead-thread').length, 1);
  again.dispose();
});

test('a Lead opens with Threads beside it once; other chats never offer it', async () => {
  (await import('../../src/state/issues-store')).setIssuesStateForTests({ version: 2, nextId: 1, workspaces: {}, issues: [] } as never);
  document.documentElement.setAttribute('data-reduce-motion', '');
  document.body.innerHTML = `<main id="workspaceSplit"><header id="graphiteThreadHeader"></header><section id="mainColumn"><textarea id="msgInput"></textarea></section></main>`;
  const stage = document.getElementById('workspaceSplit')!;
  Object.defineProperty(stage, 'getClientRects', { value: () => [{}] });
  Object.defineProperty(stage, 'clientWidth', { value: 1440 });
  const { dismissSurface, mountSurfacePanels, openSurface, refreshSurfacePanels, toggleSurfacePanel } = await import('../../src/ui/surfaces/surfaces-column');
  const { mountGraphiteContextSurfaces } = await import('../../src/ui/surfaces/graphite-context-surfaces');
  mountGraphiteContextSurfaces();
  mountSurfacePanels(stage, { setFileBrowseChat: () => {} });
  const side = document.getElementById('surfaceSide')!;
  const show = async (id: string) => {
    setSessionStateForTests({ version: 6, activeId: id, sidebarCollapsed: false, chats } as unknown as SessionState);
    refreshSurfacePanels();
    await Promise.resolve();
  };
  await show('lead');
  assert.equal(side.hidden, false);
  assert.equal(side.querySelector('[data-surface-tab="threads"] [role="tab"]')?.textContent, 'Threads1', 'the badge counts chats waiting on the person');
  dismissSurface('threads');
  await Promise.resolve();

  await show('old');
  assert.equal(openSurface('threads'), false);
  toggleSurfacePanel('side');
  assert.ok(side.querySelector('[role="menuitem"][aria-label="Agents"]'));
  assert.equal(side.querySelector('[role="menuitem"][aria-label="Threads"]'), null);

  await show('lead');
  assert.equal(side.querySelector('[data-surface-tab="threads"]'), null, 'closing it sticks');
  assert.equal(openSurface('threads'), true);
});
