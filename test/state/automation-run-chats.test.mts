/**
 * Automation run chats stay out of the Code chat list.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isHiddenFromMainSidebar } from '../../src/state/sessions.ts';
import type { Chat } from '../../src/types.ts';

const chat = (extra: Partial<Chat> = {}): Chat => ({ id: 'c', name: 'Chat', workspacePath: '/w', modelId: 'm', history: [], lastStats: null, modelInfo: {}, updatedAt: 0, ...extra } as Chat);

test('a run chat is hidden from the Code sidebar; an ordinary chat is not', () => {
  assert.equal(isHiddenFromMainSidebar(chat({ automation: { jobId: 'job', runId: 'c' } })), true);
  assert.equal(isHiddenFromMainSidebar(chat()), false);
  assert.equal(isHiddenFromMainSidebar(chat({ kind: 'expert-lab' } as Partial<Chat>)), true);
});
