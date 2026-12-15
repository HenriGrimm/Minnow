/**
 * Per-chat code change totals ledger.
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import type { Chat } from '../../src/types.ts';
import type { SessionState, ToolResultMessage } from '../../src/types.ts';
import {
  EMPTY_CODE_CHANGE_TOTALS,
  ensureCodeChangeTotals,
  formatCodeChangeTotalsText,
  getChatCodeChangeTotals,
  getPerFileChangeSummary,
  getWorkspaceCodeChangeTotals,
  hasCodeChangeTotals,
  recordCodeChange,
  recordWorkspaceCodeChange,
  resetCodeChangeTotals,
  sumChatCodeChangeTotalsForWorkspace,
} from '../../src/usage/code-change-ledger.ts';

function makeChat(): Chat {
  return {
    id: 'chat-code-ledger',
    name: 'Test',
    workspacePath: '',
    modelId: 'm1',
    history: [],
    lastStats: null,
    modelInfo: {},
    updatedAt: 1_700_000_000_000,
  };
}

describe('code-change-ledger', () => {
  test('recordCodeChange increments totals', () => {
    const chat = makeChat();
    recordCodeChange(chat, { additions: 12, deletions: 3, path: 'src/a.ts' });
    recordCodeChange(chat, { additions: 1, deletions: 0 });
    assert.deepEqual(chat.codeChangeTotals, { additions: 13, deletions: 3 });
  });

  test('skips zero stats', () => {
    const chat = makeChat();
    recordCodeChange(chat, { additions: 0, deletions: 0 });
    assert.equal(chat.codeChangeTotals, undefined);
  });

  test('canonical display totals come from each chat\'s recorded results, not stale legacy totals', () => {
    const a = { ...makeChat(), chatCommandVersion: 1 as const, codeChangeTotals: { additions: 0, deletions: 0 } };
    a.history = [{ role: 'tool', tool_call_id: 'a', content: '', codeChange: {
      additions: 7, deletions: 2, paths: ['a.ts', 'shared.ts'],
    } }];
    const b = { ...makeChat(), id: 'other', agentConversation: true } as Chat;
    b.history = [{ role: 'tool', tool_call_id: 'b', content: '', codeChange: {
      additions: 3, deletions: 1, path: 'shared.ts',
    } }];
    assert.deepEqual(getChatCodeChangeTotals(a), { additions: 7, deletions: 2 });
    assert.deepEqual(getChatCodeChangeTotals(b), { additions: 3, deletions: 1 });
    assert.deepEqual(getChatCodeChangeTotals(JSON.parse(JSON.stringify(a))), { additions: 7, deletions: 2 });
    assert.deepEqual(a.codeChangeTotals, { additions: 0, deletions: 0 });
    assert.equal(b.codeChangeTotals, undefined);
    a.history = [];
    assert.deepEqual(getChatCodeChangeTotals(a), EMPTY_CODE_CHANGE_TOTALS);
  });

  test('display totals do not read unloaded history and preserve legacy backfilled counts', () => {
    const chat = makeChat();
    chat.codeChangeTotals = { additions: 5, deletions: 1 };
    assert.deepEqual(getChatCodeChangeTotals(chat), chat.codeChangeTotals);
    chat.chatCommandVersion = 1;
    chat.historyLoaded = false;
    Object.defineProperty(chat, 'history', { get() { throw new Error('History must remain lazy'); } });
    assert.deepEqual(getChatCodeChangeTotals(chat), { additions: 5, deletions: 1 });
  });

  test('reset restores empty totals', () => {
    const chat = makeChat();
    recordCodeChange(chat, { additions: 5, deletions: 1 });
    resetCodeChangeTotals(chat);
    assert.deepEqual(chat.codeChangeTotals, EMPTY_CODE_CHANGE_TOTALS);
  });

  test('ensureCodeChangeTotals initializes object', () => {
    const chat = makeChat();
    const totals = ensureCodeChangeTotals(chat);
    assert.deepEqual(totals, EMPTY_CODE_CHANGE_TOTALS);
  });

  test('format and has helpers', () => {
    assert.equal(hasCodeChangeTotals(undefined), false);
    assert.equal(hasCodeChangeTotals({ additions: 0, deletions: 0 }), false);
    assert.equal(
      formatCodeChangeTotalsText({ additions: 10, deletions: 2 }),
      '+10 −2',
    );
    assert.equal(hasCodeChangeTotals({ additions: 1, deletions: 0 }), true);
  });

  test('recordWorkspaceCodeChange and sum across chats', () => {
    const state: SessionState = {
      version: 5,
      activeId: null,
      sidebarCollapsed: false,
      chats: [],
    };
    recordWorkspaceCodeChange(state, '/proj', { additions: 3, deletions: 1 });
    assert.deepEqual(getWorkspaceCodeChangeTotals(state, '/proj'), {
      additions: 3,
      deletions: 1,
    });

    const chatA = makeChat();
    chatA.workspacePath = '/proj';
    chatA.codeChangeTotals = { additions: 2, deletions: 0 };
    const chatB = { ...makeChat(), id: 'b', codeChangeTotals: { additions: 1, deletions: 2 } };
    chatB.workspacePath = '/proj';
    state.chats = [chatA, chatB];
    assert.deepEqual(sumChatCodeChangeTotalsForWorkspace(state, '/proj'), {
      additions: 3,
      deletions: 2,
    });
  });

  test('getPerFileChangeSummary groups by path and sorts by total changes', () => {
    const chat = makeChat();
    chat.history = [
      {
        role: 'tool',
        tool_call_id: 'tc1',
        content: 'Saved a.ts',
        codeChange: {
          additions: 4,
          deletions: 1,
          path: 'src/a.ts',
          diffLines: [{ type: 'add', text: 'line' }],
        },
      },
      {
        role: 'tool',
        tool_call_id: 'tc2',
        content: 'Saved b.ts',
        codeChange: {
          additions: 2,
          deletions: 8,
          path: 'src/b.ts',
        },
      },
      {
        role: 'tool',
        tool_call_id: 'tc3',
        content: 'Updated a.ts again',
        codeChange: {
          additions: 1,
          deletions: 0,
          path: 'src/a.ts',
        },
      },
      {
        role: 'assistant',
        content: 'done',
      },
    ];

    const summaries = getPerFileChangeSummary(chat);
    assert.equal(summaries.length, 2);
    assert.equal(summaries[0].path, 'src/b.ts');
    assert.equal(summaries[0].additions, 2);
    assert.equal(summaries[0].deletions, 8);
    assert.equal(summaries[1].path, 'src/a.ts');
    assert.equal(summaries[1].additions, 5);
    assert.equal(summaries[1].deletions, 1);
    assert.equal(summaries[1].diffChunks.length, 1);
    assert.equal(summaries[1].diffChunks[0].lines[0].text, 'line');
  });

  test('getPerFileChangeSummary skips unloaded chats without reading history', () => {
    const chat = makeChat();
    chat.historyLoaded = false;
    chat.codeChangeTotals = { additions: 4, deletions: 1 };
    let historyReads = 0;
    Object.defineProperty(chat, 'history', {
      configurable: true,
      enumerable: true,
      get() {
        historyReads += 1;
        return [];
      },
    });

    assert.deepEqual(getPerFileChangeSummary(chat), []);
    assert.equal(historyReads, 0);
  });

  test('getPerFileChangeSummary expands paths array entries', () => {
    const chat = makeChat();
    chat.history = [
      {
        role: 'tool',
        tool_call_id: 'tc1',
        content: 'Committed',
        codeChange: {
          additions: 3,
          deletions: 2,
          paths: ['src/x.ts', 'src/y.ts'],
        },
      },
    ];

    const summaries = getPerFileChangeSummary(chat);
    assert.equal(summaries.length, 2);
    assert.deepEqual(
      summaries.map((s) => s.path).sort(),
      ['src/x.ts', 'src/y.ts'],
    );
    assert.equal(summaries[0].additions, 0);
    assert.equal(summaries[0].countsKnown, false);
    assert.equal(summaries[0].deletions, 0);
  });

  const WS = 'C:/w';
  const add = (n: number) => Array.from({ length: n }, (_, i) => ({ type: 'add' as const, text: `l${i}` }));
  const remove = (n: number) => Array.from({ length: n }, (_, i) => ({ type: 'remove' as const, text: `l${i}` }));
  const tool = (id: string, codeChange: NonNullable<ToolResultMessage['codeChange']>): ToolResultMessage =>
    ({ role: 'tool', tool_call_id: id, content: 'ok', codeChange: { workspacePath: WS, gitBranch: 'feat', ...codeChange } });

  test('a file the chat created and then deleted drops out', () => {
    const chat = makeChat();
    chat.history = [
      { role: 'user', content: 'open a PR' },
      tool('1', { additions: 31, deletions: 0, path: 'pr-body.md', source: 'file-tool', diffLines: add(31) }),
      tool('2', { additions: 0, deletions: 31, paths: ['pr-body.md'], source: 'command-snapshot',
        files: [{ path: 'pr-body.md', additions: 0, deletions: 31, diffLines: remove(31) }] }),
      tool('3', { additions: 2, deletions: 1, path: 'src/a.ts', source: 'file-tool',
        diffLines: [{ type: 'unchanged', text: 'x' }, { type: 'remove', text: 'y' }, ...add(2)] }),
    ];
    assert.deepEqual(getPerFileChangeSummary(chat).map((row) => row.path), ['src/a.ts']);
    assert.deepEqual(getPerFileChangeSummary(chat, 0, 2), []);
  });

  test('a file that existed before and was then deleted stays, marked deleted', () => {
    const chat = makeChat();
    chat.history = [
      tool('1', { additions: 1, deletions: 0, path: 'old.md', source: 'file-tool',
        diffLines: [{ type: 'unchanged', text: 'a' }, ...add(1)] }),
      tool('2', { additions: 0, deletions: 2, path: 'old.md', source: 'file-tool', diffLines: remove(2) }),
    ];
    const [row] = getPerFileChangeSummary(chat);
    assert.equal(row?.path, 'old.md');
    assert.equal(row?.status, 'deleted');
  });

  test('the server\'s added/deleted stamp decides even without a recorded diff', () => {
    const chat = makeChat();
    chat.history = [
      tool('1', { additions: 4, deletions: 0, path: 'tmp.txt', status: 'added' }),
      tool('2', { additions: 0, deletions: 4, path: 'tmp.txt', status: 'deleted' }),
    ];
    assert.deepEqual(getPerFileChangeSummary(chat), []);
  });

  test('a commit does not count the agent\'s edits a second time', () => {
    const chat = makeChat();
    chat.history = [
      tool('1', { additions: 10, deletions: 0, path: 'a.ts', source: 'file-tool',
        diffLines: [{ type: 'unchanged', text: 'x' }, ...add(10)] }),
      tool('2', { additions: 14, deletions: 0, paths: ['a.ts', 'b.ts'], source: 'git-commit', commitSha: 'abc',
        files: [{ path: 'a.ts', additions: 10, deletions: 0 }, { path: 'b.ts', additions: 4, deletions: 0 }] }),
    ];
    const rows = getPerFileChangeSummary(chat);
    assert.deepEqual(rows.map((row) => [row.path, row.additions]), [['a.ts', 10], ['b.ts', 4]]);
    // The commit's own turn shows only what it committed that the chat never edited.
    assert.deepEqual(getPerFileChangeSummary(chat, 1, 1).map((row) => row.path), ['b.ts']);
  });

  test('sidebar totals skip temporary files and commit double counts', () => {
    const chat = { ...makeChat(), chatCommandVersion: 1 as const };
    chat.history = [
      tool('1', { additions: 10, deletions: 0, path: 'a.ts', source: 'file-tool',
        diffLines: [{ type: 'unchanged', text: 'x' }, ...add(10)] }),
      tool('2', { additions: 10, deletions: 0, paths: ['a.ts'], source: 'git-commit',
        files: [{ path: 'a.ts', additions: 10, deletions: 0 }] }),
      tool('3', { additions: 31, deletions: 0, path: 'pr-body.md', source: 'file-tool', diffLines: add(31) }),
      tool('4', { additions: 0, deletions: 31, path: 'pr-body.md', source: 'file-tool', diffLines: remove(31) }),
    ];
    assert.deepEqual(getChatCodeChangeTotals(chat), { additions: 10, deletions: 0 });
  });
});
