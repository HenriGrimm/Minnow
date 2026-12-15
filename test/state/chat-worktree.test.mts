/**
 * Pure helpers for per-chat worktree composer state (MIN-276).
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  enableChatWorktreeOnSend,
  deferredChatWorktreeChoice,
  formatComposerBranchLabel,
  formatComposerRunTargetLabel,
  isChatWorktreeMode,
  isManagedChatWorktreePath,
  parseChatRunTargetChoice,
  applyChatRunTargetChoice,
  isChatWorktreeSetupPending,
  resolveChatSpawnCwd,
  resolveChatToolWorkspaceRoot,
  suggestChatWorktreeBranchName,
} from '../../src/state/chat-worktree.ts';
import { normalizeChatRow } from '../../src/state/session-schema.mjs';
import { setWorkspaceFromServer } from '../../src/state/workspace.ts';
import { setLocalServerAvailableForTests } from '../../src/tools/config.ts';

describe('chat-worktree helpers', () => {
  test('managed Retry and Local use canonical endpoints and never the legacy worktree mutator', async () => {
    const previousFetch = globalThis.fetch, calls: { url: string; body?: any }[] = [];
    const chat = { id: 'managed', workspacePath: '/repo', chatCommandVersion: 1, worktreeSetupRequired: true } as any;
    globalThis.fetch = (async (url, init) => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url: String(url), body });
      if (!body) return Response.json({ chat: { id: 'managed' }, intentId: 'intent-id', status: 'failed' });
      assert.equal(body.expectedIntentId, 'intent-id');
      return Response.json({ chat: body.action === 'retry'
        ? { id: 'managed', worktreeRoot: '/isolated', gitBranch: 'minnow/test', chatWorktreeManaged: true }
        : { id: 'managed', worktreeSetupRequired: false, worktreeEnabled: false } });
    }) as typeof fetch;
    try {
      assert.deepEqual(deferredChatWorktreeChoice(chat), { kind: 'automatic' });
      assert.equal((await applyChatRunTargetChoice(chat, { kind: 'automatic' })).ok, true);
      assert.equal(chat.worktreeRoot, '/isolated');
      assert.equal(deferredChatWorktreeChoice(chat), undefined);
      assert.equal((await applyChatRunTargetChoice(chat, { kind: 'local' })).ok, true);
      assert.equal(chat.worktreeRoot, undefined);
      assert.equal(chat.worktreeSetupRequired, undefined);
      assert.deepEqual(calls.filter(call => call.body).map(call => call.body.action), ['retry', 'local']);
      assert.ok(calls.every(call => call.url.startsWith('/api/chats/managed')));
    } finally { globalThis.fetch = previousFetch; }
  });

  test('managed attach delegates checkout validation to the server without trusting the supplied branch', async () => {
    const previousFetch = globalThis.fetch, actions: any[] = [];
    const chat = { id: 'retained', workspacePath: '/repo', chatCommandVersion: 1 } as any;
    globalThis.fetch = (async (_url, init) => {
      if (!init?.body) return Response.json({ chat: { id: chat.id }, intentId: 'saved', status: 'local' });
      const action = JSON.parse(String(init.body));
      actions.push(action);
      if (action.path !== '/retained') return Response.json({ error: { message: 'Unregistered worktree' } }, { status: 403 });
      return Response.json({ chat: { id: chat.id, worktreeRoot: '/retained', gitBranch: 'verified',
        workspacePreparation: { status: 'ready' }, chatWorktreeManaged: true } });
    }) as typeof fetch;
    try {
      assert.equal((await applyChatRunTargetChoice(chat, { kind: 'attach', path: '/other' })).ok, false);
      assert.equal(chat.worktreeRoot, undefined);
      assert.equal((await applyChatRunTargetChoice(chat, { kind: 'attach', path: '/retained', branch: 'untrusted' })).ok, true);
      assert.equal(chat.worktreeRoot, '/retained');
      assert.equal(chat.gitBranch, 'verified');
      assert.deepEqual(actions.map(({ clientRequestId: _, ...action }) => action), [
        { action: 'attach', expectedIntentId: 'saved', path: '/other' },
        { action: 'attach', expectedIntentId: 'saved', path: '/retained' },
      ]);
    } finally { globalThis.fetch = previousFetch; }
  });

  test('managed recovery failure retains isolation flags without Local fallback', async () => {
    const previousFetch = globalThis.fetch;
    const chat = { id: 'failed-managed', workspacePath: '/repo', chatCommandVersion: 1, worktreeSetupRequired: true } as any;
    globalThis.fetch = (async (_url, init) => init?.body
      ? Response.json({ error: { message: 'Inspect the retained checkout before retrying' } }, { status: 409 })
      : Response.json({ chat: { id: chat.id }, intentId: 'intent-id', status: 'failed' })) as typeof fetch;
    try {
      const result = await applyChatRunTargetChoice(chat, { kind: 'automatic' });
      assert.equal(result.ok, false);
      assert.match(result.error!, /Inspect the retained checkout/);
      assert.equal(chat.worktreeSetupRequired, true);
      assert.equal(chat.worktreeRoot, undefined);
    } finally { globalThis.fetch = previousFetch; }
  });

  test('deferred selection survives normalization without creating a checkout', () => {
    setWorkspaceFromServer({ path: '/repo', label: 'repo', isDefault: false });
    const chat = { id: 'deferred-chat', workspacePath: '' } as never;
    enableChatWorktreeOnSend(chat);
    const restored = normalizeChatRow(JSON.parse(JSON.stringify(chat)));
    assert.equal(restored.worktreeEnabled, true);
    assert.equal(restored.workspacePath, '/repo');
    assert.equal(restored.worktreeRoot, undefined);
    assert.equal(restored.worktreeSetupRequired, undefined);
    restored.worktreeSetupRequired = true;
    assert.equal(normalizeChatRow(restored).worktreeSetupRequired, true);
    assert.equal(normalizeChatRow({ worktreeEnabled: 'true', worktreeSetupRequired: 1 }).worktreeEnabled, undefined);
    assert.equal(normalizeChatRow({ worktreeSetupRequired: 1 }).worktreeSetupRequired, undefined);
  });

  test('automatic setup coalesces, binds the originating repo, and Local preserves files', async () => {
    const originalFetch = globalThis.fetch;
    setLocalServerAvailableForTests(true);
    const calls: any[] = [];
    let complete!: (response: Response) => void;
    globalThis.fetch = (async (_url, init) => {
      const body = JSON.parse(String(init?.body));
      calls.push(body);
      if (body.op === 'enable_chat') return new Promise<Response>(resolve => { complete = resolve; });
      return Response.json({ ok: true, current: 'main' });
    }) as typeof fetch;
    const chat = { id: 'auto-test', name: 'Fix login', workspacePath: '/issue/repo', worktreeRoot: undefined as string | undefined, worktreeSetupRequired: undefined as boolean | undefined };
    try {
      assert.deepEqual(parseChatRunTargetChoice({ kind: 'automatic' }), { kind: 'automatic' });
      const first = applyChatRunTargetChoice(chat as never, { kind: 'automatic' });
      const duplicate = applyChatRunTargetChoice(chat as never, { kind: 'automatic' });
      assert.equal(first, duplicate);
      assert.equal(isChatWorktreeSetupPending(chat.id), true);
      assert.equal(chat.worktreeRoot, undefined);
      assert.equal(calls[0].cwd, '/issue/repo');
      complete(Response.json({ ok: true, path: '/managed/chat/auto-test', branch: 'minnow/fix-login-123' }));
      assert.equal((await first).ok, true);
      assert.equal(isChatWorktreeSetupPending(chat.id), false);
      assert.equal(chat.worktreeRoot, '/managed/chat/auto-test');
      assert.equal(chat.worktreeSetupRequired, undefined);
      await applyChatRunTargetChoice(chat as never, { kind: 'local' });
      assert.equal(chat.worktreeRoot, undefined);
      assert.equal(calls.some(c => c.op === 'remove_chat'), false);
      globalThis.fetch = (async () => Response.json({ ok: false, error: 'Install failed; worktree kept' })) as typeof fetch;
      assert.equal((await applyChatRunTargetChoice(chat as never, { kind: 'automatic' })).ok, false);
      assert.equal(chat.worktreeRoot, undefined);
      assert.equal(isChatWorktreeSetupPending(chat.id), false);
      assert.equal(chat.worktreeSetupRequired, true);
      const restored = JSON.parse(JSON.stringify(chat));
      assert.equal(restored.worktreeSetupRequired, true);
      await applyChatRunTargetChoice(restored, { kind: 'local' });
      assert.equal(restored.worktreeSetupRequired, undefined);
    } finally {
      globalThis.fetch = originalFetch;
      setLocalServerAvailableForTests(false);
    }
  });
  test('isChatWorktreeMode is true when worktreeRoot is set', () => {
    setWorkspaceFromServer({ path: '/repo/main', label: 'main', isDefault: false });
    assert.equal(isChatWorktreeMode({ worktreeRoot: '/tmp/wt' }), true);
    assert.equal(isChatWorktreeMode({ worktreeRoot: '' }), false);
    assert.equal(isChatWorktreeMode({}), false);
  });

  test('isChatWorktreeMode is false when worktreeRoot is only a casing twin of the workspace', () => {
    setWorkspaceFromServer({
      path: 'c:\\Users\\me\\repo',
      label: 'repo',
      isDefault: false,
    });
    assert.equal(isChatWorktreeMode({ worktreeRoot: 'C:/Users/me/repo' }), false);
  });

  test('formatComposerRunTargetLabel reflects worktree vs local', () => {
    setWorkspaceFromServer({ path: '/repo/main', label: 'main', isDefault: false });
    assert.equal(formatComposerRunTargetLabel({}), 'Local');
    assert.equal(formatComposerRunTargetLabel({ worktreeRoot: '/wt' }), 'Worktree');
  });

  test('formatComposerBranchLabel falls back to Branch', () => {
    assert.equal(formatComposerBranchLabel(), 'Branch');
    assert.equal(formatComposerBranchLabel('main'), 'main');
  });

  test('isManagedChatWorktreePath matches sanitized chat slot paths', () => {
    const chatId = 'chat-abc-123';
    const path = `/home/user/.minnow/worktrees/repo-hash/chat/${chatId}`;
    assert.equal(isManagedChatWorktreePath(chatId, path), true);
    // With copies of other folders beside it, the checkout is inside the slot.
    assert.equal(isManagedChatWorktreePath(chatId, `${path}/web`), true);
    assert.equal(isManagedChatWorktreePath(chatId, `${path}-other`), false);
    assert.equal(isManagedChatWorktreePath(chatId, '/other/path'), false);
  });

  test('suggestChatWorktreeBranchName uses the chat title, not the current branch', () => {
    assert.equal(
      suggestChatWorktreeBranchName({
        name: 'Test Worktree',
        workspacePath: '/tmp/opaque-id',
        gitBranch: 'main',
      }),
      'test-worktree',
    );
  });

  test('suggestChatWorktreeBranchName skips placeholder chat names', () => {
    assert.equal(
      suggestChatWorktreeBranchName(
        { name: 'New chat', workspacePath: '', gitBranch: 'main' },
        '/Users/dev/Minnow',
      ),
      'minnow',
    );
  });

  test('parseChatRunTargetChoice accepts local, attach, and create payloads', () => {
    assert.deepEqual(parseChatRunTargetChoice({ kind: 'local' }), { kind: 'local' });
    assert.deepEqual(
      parseChatRunTargetChoice({ kind: 'attach', path: '/wt', branch: 'feat' }),
      { kind: 'attach', path: '/wt', branch: 'feat' },
    );
    assert.deepEqual(
      parseChatRunTargetChoice({
        kind: 'create',
        name: 'fix-login',
        startPoint: 'main',
        checkoutExisting: false,
      }),
      {
        kind: 'create',
        name: 'fix-login',
        startPoint: 'main',
        checkoutExisting: false,
      },
    );
    assert.equal(parseChatRunTargetChoice({ kind: 'attach', path: '  ' }), null);
    assert.equal(parseChatRunTargetChoice({ kind: 'nope' }), null);
  });

  test('applyChatRunTargetChoice attach stamps worktreeRoot before tools run', async () => {
    setWorkspaceFromServer({ path: '/repo/main', label: 'main', isDefault: false });
    const chat = { id: 'chat-1', worktreeRoot: undefined as string | undefined, gitBranch: 'main' };
    const res = await applyChatRunTargetChoice(chat as never, {
      kind: 'attach',
      path: '/repo/feature-wt',
      branch: 'feat/login',
    });
    assert.equal(res.ok, true);
    assert.equal(isChatWorktreeMode(chat), true);
    assert.equal(chat.gitBranch, 'feat/login');
  });

  test('resolveChatSpawnCwd prefers the chat worktree over workspacePath', () => {
    setWorkspaceFromServer({ path: '/repo/main', label: 'main', isDefault: false });
    assert.equal(
      resolveChatSpawnCwd({
        worktreeRoot: '/repo/wt',
        workspacePath: '/repo/main',
      }),
      '/repo/wt',
    );
    assert.equal(
      resolveChatSpawnCwd({ workspacePath: '/repo/main' }),
      '/repo/main',
    );
    assert.equal(resolveChatSpawnCwd(undefined), undefined);
  });

  test('background issue chats keep their own workspace and explicit checkout when Code uses another folder', async () => {
    setWorkspaceFromServer({ path: '/repo/main', label: 'main', isDefault: false });
    const chat = { id: 'issue-chat', workspacePath: '/repo/issue-workspace', background: true, worktreeRoot: undefined as string | undefined };
    assert.equal(resolveChatToolWorkspaceRoot(chat), '/repo/issue-workspace');
    await applyChatRunTargetChoice(chat as never, { kind: 'attach', path: '/repo/main', branch: 'main' });
    assert.equal(chat.worktreeRoot, '/repo/main');
    assert.equal(resolveChatToolWorkspaceRoot(chat), '/repo/main');
    assert.equal(isChatWorktreeMode(chat), true);
    await applyChatRunTargetChoice(chat as never, { kind: 'attach', path: '/repo/issue-workspace', branch: 'issue-base' });
    assert.equal(chat.worktreeRoot, undefined);
    assert.equal(resolveChatToolWorkspaceRoot(chat), '/repo/issue-workspace');
  });
});
