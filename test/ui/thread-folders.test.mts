import '../tools/install-dom-before-imports.mts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Window } from 'happy-dom';
import { installHappyDomGlobals, teardownHappyDomAsync } from '../os/dom-helpers.mts';
import { beginChatTurnSetup, endChatTurnSetup } from '../../src/chat/chat-turn-guard.ts';
import { setStorageModeForTests } from '../../src/config/storage-mode.ts';
import { createEmptyChatObject, flushScheduledSessionSaveForTests, setSessionStateForTests } from '../../src/state/sessions.ts';
import { resetWorkspaceStateForTests, setWorkspaceFromServer } from '../../src/state/workspace.ts';
import { setLocalServerAvailableForTests } from '../../src/tools/config.ts';
import { mountThreadFolders, summarizeChatFolders } from '../../src/ui/thread-folders.ts';

const CHECKOUT = '/home/worktrees/repo/chat/one/web';
const repo = (over: Record<string, unknown> = {}) => ({ id: '.', folderId: null, name: 'web', path: CHECKOUT, target: 'main', state: 'ready',
  branch: 'minnow/rates', changes: 0, ahead: 0, merged: true, ...over });
const api = (over: Record<string, unknown> = {}) => repo({ id: '@api', folderId: 'api', name: 'api', path: '/home/worktrees/repo/chat/one/api', target: 'feat/rates', ...over });
const folders = [
  { id: 'api', name: 'api', path: '/home/worktrees/repo/chat/one/api', shared: false, canCopy: false },
  { id: 'docs', name: 'docs', path: '/docs', shared: true, canCopy: true },
  { id: 'assets', name: 'design-assets', path: '/design-assets', shared: true, canCopy: false, reason: 'Shared, no Git' },
];

async function fixture(t: { after(work: () => Promise<void>): void }, answer: (body: any) => any) {
  const dom = new Window();
  const requests: any[] = [];
  const chat = createEmptyChatObject('model', '/web');
  Object.assign(chat, { worktreeRoot: CHECKOUT, gitBranch: 'minnow/rates', chatWorktreeManaged: true });
  installHappyDomGlobals(dom, { fetch: (async (_url, init) => {
    const body = JSON.parse(String(init?.body || '{}'));
    if (['folder_copies', 'copy_folder', 'merge_copies', 'remove_copies'].includes(body.op)) requests.push(body);
    return Response.json(answer(body) ?? { ok: true, current: 'main', repos: [] });
  }) as typeof fetch });
  setStorageModeForTests('localStorage');
  setLocalServerAvailableForTests(true);
  setWorkspaceFromServer({ path: '/web', label: 'Shop', isDefault: false });
  setSessionStateForTests({ chats: [chat], activeId: chat.id });
  await import('../../src/ui/git-panel.ts');
  const controller = new AbortController();
  const host = document.createElement('div');
  document.body.append(host);
  let changed = 0;
  t.after(async () => {
    controller.abort();
    flushScheduledSessionSaveForTests();
    resetWorkspaceStateForTests();
    setLocalServerAvailableForTests(false);
    await teardownHappyDomAsync(dom);
  });
  const wait = async (ready: () => unknown, what: string) => {
    for (let i = 0; i < 200 && !ready(); i++) await new Promise(resolve => setTimeout(resolve, 5));
    assert.ok(ready(), `${what}: ${host.textContent}`);
  };
  const button = (label: string) => [...host.querySelectorAll('button')].find(node => node.textContent === label);
  mountThreadFolders({ host, chat, workspace: '/web', signal: controller.signal, isCurrent: () => !controller.signal.aborted,
    onChanged: () => { changed++; }, reposition() {} });
  await wait(() => !host.textContent?.includes('Loading'), 'loaded');
  return { chat, host, requests, wait, button, changed: () => changed,
    rows: () => [...host.querySelectorAll('.graphite-thread-card__row-body')].map(row => [...row.children].map(node => node.textContent).join(' | ')),
    ops: () => requests.filter(row => row.op !== 'folder_copies') };
}

test('the card sums up several folders in a line', () => {
  assert.equal(summarizeChatFolders({ ok: true, repos: [repo(), api()], folders } as never), '2 own copies, 2 shared');
  assert.equal(summarizeChatFolders({ ok: true, repos: [repo({ changes: 3, ahead: 1 }), api({ ahead: 2 })], folders } as never),
    'web: 3 uncommitted, 1 new commit · api: 2 new commits');
  assert.equal(summarizeChatFolders({ ok: true, repos: [repo(), api({ state: 'missing' })], folders } as never), 'api needs attention');
  assert.equal(summarizeChatFolders({ ok: false, damaged: true }), 'Needs attention');
});

test('each folder shows its branch and state, and a shared one can get its own copy', async t => {
  let copied = false;
  const f = await fixture(t, body => {
    if (body.op === 'folder_copies') return { ok: true, repos: [repo({ changes: 2 }), api({ ahead: 1 }),
      ...(copied ? [repo({ id: '@docs', folderId: 'docs', name: 'docs' })] : [])],
    folders: folders.map(row => row.id === 'docs' && copied ? { ...row, shared: false, canCopy: false } : row) };
    if (body.op === 'copy_folder') { copied = true; return { ok: true, path: '/copy', warning: 'The copy was made, but its setup did not finish.' }; }
    return undefined;
  });
  assert.deepEqual(f.rows(), ['web | minnow/rates · 2 uncommitted', 'api | minnow/rates · 1 new commit', 'docs | Shared', 'design-assets | Shared, no Git']);

  // Nothing moves under a running turn.
  beginChatTurnSetup(f.chat.id);
  f.button('Give this chat its own copy')!.click();
  await f.wait(() => f.host.textContent?.includes('Wait for this chat to finish'), 'blocked');
  assert.equal(f.ops().length, 0);
  endChatTurnSetup(f.chat.id);

  f.button('Give this chat its own copy')!.click();
  await f.wait(() => f.rows().includes('docs | minnow/rates · No changes'), 'copied');
  assert.deepEqual(f.ops(), [{ op: 'copy_folder', cwd: '/web', checkout: CHECKOUT, folderId: 'docs' }]);
  assert.match(f.host.textContent!, /setup did not finish/);
  assert.equal(f.changed(), 1);
});

test('merging reports each folder and then offers only the rest', async t => {
  let merged = false;
  const f = await fixture(t, body => {
    if (body.op === 'folder_copies') return { ok: true, folders, repos: [repo({ ahead: merged ? 0 : 1 }), api({ ahead: 1 })] };
    if (body.op === 'merge_copies') {
      merged = true;
      return { ok: false, conflict: true, error: 'raw', repos: [
        ...(body.repos.includes('.') ? [{ repo: '.', name: 'web', target: 'main', ok: true }] : []),
        { repo: '@api', name: 'api', target: 'feat/rates', ok: false, conflict: true, error: 'long git output' }] };
    }
    return undefined;
  });
  f.button('Merge back')!.click();
  await f.wait(() => f.button('Merge the rest'), 'partly merged');
  assert.deepEqual(f.ops()[0].repos, ['.', '@api']);
  assert.match(f.rows()[0], /Merged into main$/);
  assert.match(f.rows()[1], /Conflicts with feat\/rates\. Ask the agent/);
  assert.match(f.host.textContent!, /Some folders were not merged\. The others are done\./);
  f.button('Merge the rest')!.click();
  await f.wait(() => f.ops().length === 2, 'retried');
  assert.deepEqual(f.ops()[1].repos, ['@api']);
});

test('removing asks first, and asks again before discarding uncommitted work', async t => {
  const f = await fixture(t, body => {
    if (body.op === 'folder_copies') return { ok: true, folders, repos: [repo(), api({ changes: 1 })] };
    if (body.op === 'remove_copies' && !body.discard) return { ok: false, code: 'dirty', names: ['api'], error: 'api has uncommitted changes.' };
    if (body.op === 'remove_copies') return { ok: true, removed: !body.folders, repos: [], kept: [] };
    return undefined;
  });
  f.button('Use the shared folder')!.click();
  assert.equal(f.ops().length, 0, 'the first click only asks');
  f.button('Cancel')!.click();
  assert.equal(f.button('Cancel'), undefined);
  f.button('Use the shared folder')!.click();
  f.button('Use the shared folder')!.click();
  await f.wait(() => f.button('Discard and share'), 'asks about uncommitted work');
  f.button('Cancel')!.click();

  f.button('Remove worktree…')!.click();
  f.button('Remove')!.click();
  await f.wait(() => f.button('Discard and remove'), 'asks about uncommitted work');
  assert.equal(f.ops().every(row => row.discard === false), true);
  assert.equal(f.chat.worktreeRoot, CHECKOUT);
  f.button('Discard and remove')!.click();
  await f.wait(() => f.changed() === 3, 'removed');
  assert.deepEqual(f.ops().at(-1), { op: 'remove_copies', cwd: '/web', checkout: CHECKOUT, discard: true });
  assert.equal(f.chat.worktreeRoot, undefined, 'the chat is back in the shared folders');
});

test('copies deleted outside Minnow are reported, and only the user goes back to the shared folders', async t => {
  let reset = false;
  const f = await fixture(t, body => {
    if (body.op === 'folder_copies') return reset ? { ok: true, repos: [repo()], folders: folders.map(row => ({ ...row, shared: true })) }
      : { ok: false, damaged: true, canReset: true, error: 'The record of this chat’s folder copies is missing.' };
    if (body.op === 'remove_copies') { reset = true; return { ok: true, removed: false, repos: [], kept: [] }; }
    return undefined;
  });
  assert.match(f.host.textContent!, /record of this chat’s folder copies is missing/);
  f.button('Use the shared folders')!.click();
  await f.wait(() => f.rows().includes('api | Shared, no Git') || f.rows().includes('api | Shared'), 'shared again');
  assert.deepEqual(f.ops(), [{ op: 'remove_copies', cwd: '/web', checkout: CHECKOUT, folders: [] }]);
});
