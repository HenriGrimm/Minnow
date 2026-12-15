/**
 * Ephemeral empty chats stay out of sidebar lists until send or draft text.
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  formatDraftChatSidebarName,
  getSidebarListedChatsForWorkspace,
  hasComposerDraft,
  isEphemeralEmptyChat,
  isSidebarListedChat,
  pruneEphemeralEmptyChats,
} from '../../src/state/session-workspace-scope.ts';
import { createEmptyChatObject } from '../../src/state/sessions.ts';
import { superPlanSummary } from '../helpers/super-plan-fixture.ts';
import type { SessionState } from '../../src/types.ts';

const WS = 'C:\\workspace\\draft-sidebar';

function stateWithChats(...chats: ReturnType<typeof createEmptyChatObject>[]): SessionState {
  return {
    version: 5,
    activeId: chats[0]?.id ?? '',
    sidebarCollapsed: false,
    chats,
  };
}

describe('chat sidebar listing', () => {
  test('ephemeral empty chats are hidden from sidebar lists', () => {
    const fresh = createEmptyChatObject('', WS);
    assert.equal(isEphemeralEmptyChat(fresh), true);
    assert.equal(isSidebarListedChat(fresh), false);

    const state = stateWithChats(fresh);
    assert.deepEqual(getSidebarListedChatsForWorkspace(WS, state), []);
  });

  test('draft-only chats appear in sidebar lists', () => {
    const draft = createEmptyChatObject('', WS);
    draft.composerDraft = 'Fix the sidebar new-chat flow';
    assert.equal(isEphemeralEmptyChat(draft), false);
    assert.equal(hasComposerDraft(draft), true);
    assert.equal(isSidebarListedChat(draft), true);
    assert.equal(
      formatDraftChatSidebarName(draft),
      'Fix the sidebar new-chat flow',
    );

    const state = stateWithChats(draft);
    assert.equal(getSidebarListedChatsForWorkspace(WS, state).length, 1);
  });

  test('a draft that starts with a slash command is named by its text, not the command', () => {
    const draft = createEmptyChatObject('', WS);
    const name = (text: string) => { draft.composerDraft = text; return formatDraftChatSidebarName(draft); };
    assert.equal(name('/plan Move auth into the server'), 'Move auth into the server');
    assert.equal(name('/ask\nWhy does the build fail?'), 'Why does the build fail?');
    assert.equal(name('/ask'), 'Draft');
    assert.equal(name('/usr/bin/env node is missing'), '/usr/bin/env node is missing');
  });

  test('lazy-unloaded chats with messageCount appear in sidebar lists', () => {
    // C.2: summaries inflate history:[] — rails must use denormalized messageCount.
    const unloaded = createEmptyChatObject('', WS);
    unloaded.history = [];
    unloaded.historyLoaded = false;
    unloaded.messageCount = 3;
    unloaded.name = 'Prior chat';
    assert.equal(isEphemeralEmptyChat(unloaded), false);
    assert.equal(isSidebarListedChat(unloaded), true);

    const state = stateWithChats(unloaded);
    assert.equal(getSidebarListedChatsForWorkspace(WS, state).length, 1);
  });

  test('managed work stays listed and survives pruning before its first transcript arrives', () => {
    const keep = createEmptyChatObject('', WS);
    const running = createEmptyChatObject('', WS);
    running.chatCommandVersion = 1;
    running.historyLoaded = false;
    running.messageCount = 0;
    for (const status of ['queued', 'running', 'waiting_for_host', 'waiting_for_approval']) {
      running.agentExecution = { executionId: 'first-turn', status };
      const state = stateWithChats(keep, running);
      assert.deepEqual(getSidebarListedChatsForWorkspace(WS, state), [running], status);
      pruneEphemeralEmptyChats(state, keep.id);
      assert.ok(state.chats.includes(running), status);
    }
    running.agentExecution = { executionId: 'first-turn', status: 'completed' };
    assert.equal(isSidebarListedChat(running), false, 'no phantom work after settlement');
  });

  test('lazy-unloaded chats with messageCount 0 stay hidden', () => {
    const unloadedEmpty = createEmptyChatObject('', WS);
    unloadedEmpty.historyLoaded = false;
    unloadedEmpty.messageCount = 0;
    assert.equal(isEphemeralEmptyChat(unloadedEmpty), true);
    assert.equal(isSidebarListedChat(unloadedEmpty), false);
  });

  test('lazy-unloaded chats with missing messageCount stay listed (fail-safe)', () => {
    // If ensureChatShape drops messageCount, prefer a visible rail over prune wipe.
    const unloadedUnknown = createEmptyChatObject('', WS);
    unloadedUnknown.history = [];
    unloadedUnknown.historyLoaded = false;
    delete unloadedUnknown.messageCount;
    assert.equal(isEphemeralEmptyChat(unloadedUnknown), false);
    assert.equal(isSidebarListedChat(unloadedUnknown), true);

    const keep = createEmptyChatObject('', WS);
    keep.history.push({ role: 'user', content: 'anchor' });
    const state = stateWithChats(keep, unloadedUnknown);
    pruneEphemeralEmptyChats(state, keep.id);
    assert.ok(state.chats.some((c) => c.id === unloadedUnknown.id));
  });

  test('super-plan chats with pipeline state appear even with empty history', () => {
    const run = createEmptyChatObject('', WS);
    run.modeId = 'super-plan';
    run.superPlanRunId = 'run-1';
    run.superPlanView = superPlanSummary('interviewing', { runId: 'run-1' });
    assert.equal(isEphemeralEmptyChat(run), false);
    assert.equal(isSidebarListedChat(run), true);

    const keep = createEmptyChatObject('', WS);
    keep.history.push({ role: 'user', content: 'anchor' });
    const state = stateWithChats(keep, run);
    pruneEphemeralEmptyChats(state, keep.id);
    assert.ok(state.chats.some((c) => c.id === run.id));
  });

  test('a super-plan chat that only kept its run id still appears', () => {
    const run = createEmptyChatObject('', WS);
    run.modeId = 'super-plan';
    run.superPlanRunId = 'run-2';
    assert.equal(isSidebarListedChat(run), true);
  });

  test('a blank super-plan composer without pipeline state stays hidden', () => {
    const spare = createEmptyChatObject('', WS);
    spare.modeId = 'super-plan';
    assert.equal(isEphemeralEmptyChat(spare), true);
    assert.equal(isSidebarListedChat(spare), false);
  });

  test('pruneEphemeralEmptyChats keeps the active row and listed chats', () => {
    const keep = createEmptyChatObject('', WS);
    const orphan = createEmptyChatObject('', WS);
    const listed = createEmptyChatObject('', WS);
    listed.history.push({ role: 'user', content: 'hello' });
    const draft = createEmptyChatObject('', WS);
    draft.composerDraft = 'still typing';

    const state = stateWithChats(keep, orphan, listed, draft);
    pruneEphemeralEmptyChats(state, keep.id);
    assert.equal(state.chats.length, 3);
    assert.ok(state.chats.some((c) => c.id === keep.id));
    assert.ok(state.chats.some((c) => c.id === listed.id));
    assert.ok(state.chats.some((c) => c.id === draft.id));
    assert.equal(state.chats.some((c) => c.id === orphan.id), false);
  });
});
