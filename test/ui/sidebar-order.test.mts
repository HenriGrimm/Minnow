/**
 * Sidebar interleaves groups and ungrouped chats by activity (MIN-221).
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { buildSortedWorkspaceSidebarEntries } from '../../src/state/chat-groups.ts';
import { createEmptyChatObject } from '../../src/state/sessions.ts';
import { normalizeChatRow } from '../../src/state/session-schema.mjs';
import type { Chat, ChatGroup } from '../../src/types.ts';

const WS = 'C:\\workspace\\sidebar-order';

function chatWithActivity(name: string, lastMessageAt: number, groupId?: string): Chat {
  const chat = createEmptyChatObject('', WS);
  chat.name = name;
  chat.lastMessageAt = lastMessageAt;
  chat.updatedAt = lastMessageAt;
  if (groupId) chat.groupId = groupId;
  return chat;
}

function groupWithCreatedAt(name: string, createdAt: number): ChatGroup {
  return {
    id: `grp_${name}`,
    name,
    workspacePath: WS,
    collapsed: false,
    order: 0,
    createdAt,
  };
}

describe('buildSortedWorkspaceSidebarEntries', () => {
  test('concurrent activity cannot displace a chat or reorder its group before a final reply', () => {
    const group = groupWithCreatedAt('Team', 1);
    const a = chatWithActivity('A', 10, group.id);
    const b = chatWithActivity('B', 20, group.id);
    const c = chatWithActivity('C', 30);
    const chats = [a, b, c];
    for (const chat of chats) chat.sidebarActivityAt = chat.lastMessageAt;
    const order = () => buildSortedWorkspaceSidebarEntries([group],
      chats.map(chat => normalizeChatRow(chat) as Chat).sort((x, y) => y.updatedAt - x.updatedAt),
    ).flatMap(entry => entry.kind === 'group' ? entry.members.map(chat => chat.name) : entry.chat.name);
    assert.deepEqual(order(), ['C', 'B', 'A']);
    a.lastMessageAt = a.updatedAt = 40;
    assert.deepEqual(order(), ['C', 'B', 'A']);
    a.sidebarActivityAt = 50;
    assert.deepEqual(order(), ['A', 'B', 'C']);
    c.lastMessageAt = c.updatedAt = 60;
    assert.deepEqual(order(), ['A', 'B', 'C']);
    c.sidebarActivityAt = 70;
    assert.deepEqual(order(), ['C', 'A', 'B']);
  });

  test('interleaves groups and chats by newest activity', () => {
    const staleGroup = groupWithCreatedAt('Stale board', 1000);
    const staleMember = chatWithActivity('Planner', 2000, staleGroup.id);

    const freshChat = chatWithActivity('Fresh chat', 9000);
    const midGroup = groupWithCreatedAt('Mid board', 3000);
    const midMember = chatWithActivity('Task', 5000, midGroup.id);

    const workspaceChats = [freshChat, midMember, staleMember];
    const groups = [staleGroup, midGroup];

    const ordered = buildSortedWorkspaceSidebarEntries(groups, workspaceChats);
    assert.deepEqual(
      ordered.map((entry) =>
        entry.kind === 'group' ? `group:${entry.group.name}` : `chat:${entry.chat.name}`,
      ),
      ['chat:Fresh chat', 'group:Mid board', 'group:Stale board'],
    );
  });

  test('empty group falls back to createdAt for ordering', () => {
    const emptyGroup = groupWithCreatedAt('Empty folder', 8000);
    const olderChat = chatWithActivity('Older chat', 4000);

    const ordered = buildSortedWorkspaceSidebarEntries([emptyGroup], [olderChat]);
    assert.equal(ordered[0]?.kind, 'group');
    assert.equal(ordered[1]?.kind, 'chat');
  });
});
