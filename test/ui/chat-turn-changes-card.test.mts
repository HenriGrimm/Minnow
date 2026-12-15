/**
 * The edited-files card: header totals match the rows it lists, branch labels
 * only name branches that were recorded, and a pure deletion says so.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Window } from 'happy-dom';
import { installHappyDomGlobals, seedMinimalSession, teardownHappyDomAsync } from '../os/dom-helpers.mts';
import { createTurnChanges } from '../../src/ui/chat-turn-changes.ts';
import type { ToolResultMessage } from '../../src/types.ts';

const add = (n: number) => Array.from({ length: n }, (_, i) => ({ type: 'add' as const, text: `l${i}` }));
const remove = (n: number) => Array.from({ length: n }, (_, i) => ({ type: 'remove' as const, text: `l${i}` }));
const edit = (n: number) => [{ type: 'unchanged' as const, text: 'ctx' }, ...add(n)];
const tool = (id: string, codeChange: NonNullable<ToolResultMessage['codeChange']>): ToolResultMessage =>
  ({ role: 'tool', tool_call_id: id, content: 'ok', codeChange: { workspacePath: 'C:/w', ...codeChange } });

function texts(card: HTMLElement, selector: string): string[] {
  return [...card.querySelectorAll(selector)].map((el) => el.textContent ?? '');
}

async function withDom(fn: () => void | Promise<void>): Promise<void> {
  const win = new Window();
  installHappyDomGlobals(win);
  try { await fn(); } finally { await teardownHappyDomAsync(win); }
}

test('header totals are the rows shown, not every recorded change', () => withDom(() => {
  const chat = seedMinimalSession('card-totals');
  chat.history = [
    tool('1', { additions: 10, deletions: 0, path: 'a.ts', source: 'file-tool', gitBranch: 'feat', diffLines: edit(10) }),
    tool('2', { additions: 31, deletions: 0, path: 'pr-body.md', source: 'file-tool', gitBranch: 'feat', diffLines: add(31) }),
    tool('3', { additions: 10, deletions: 0, paths: ['a.ts'], source: 'git-commit', gitBranch: 'feat',
      files: [{ path: 'a.ts', additions: 10, deletions: 0 }] }),
    tool('4', { additions: 0, deletions: 31, path: 'pr-body.md', source: 'command-snapshot', gitBranch: 'feat', diffLines: remove(31) }),
  ];
  const card = createTurnChanges(chat, 0, 3)!;
  assert.equal(card.querySelector('.chat-turn-changes__header strong')?.textContent, 'Edited 1 file');
  assert.deepEqual(texts(card, '.chat-turn-changes__base'), ['a.ts']);
  assert.deepEqual(texts(card, '.chat-turn-changes__header .chat-turn-changes__add'), ['+10']);
  assert.deepEqual(texts(card, '.chat-turn-changes__header .chat-turn-changes__del'), ['−0']);
}));

test('no branch label is shown when no branch was recorded', () => withDom(() => {
  const chat = seedMinimalSession('card-no-branch');
  chat.history = [tool('1', { additions: 2, deletions: 0, path: 'notes.txt', diffLines: edit(2) })];
  const card = createTurnChanges(chat, 0, 0)!;
  assert.equal(card.querySelectorAll('.chat-turn-changes__branch').length, 0);
  assert.equal(card.textContent?.includes('Branch not recorded'), false);
}));

test('per-file branch labels appear only for two or more recorded branches', () => withDom(() => {
  const chat = seedMinimalSession('card-branches');
  chat.history = [
    tool('1', { additions: 1, deletions: 0, path: 'a.ts', gitBranch: 'feat', diffLines: edit(1) }),
    tool('2', { additions: 1, deletions: 0, path: 'legacy.ts', diffLines: edit(1) }),
  ];
  const one = createTurnChanges(chat, 0, 1)!;
  assert.deepEqual(texts(one, '.chat-turn-changes__file .chat-turn-changes__branch'), []);
  assert.deepEqual(texts(one, '.chat-turn-changes__heading .chat-turn-changes__branch'), ['feat']);
  chat.history.push(tool('3', { additions: 1, deletions: 0, path: 'b.ts', gitBranch: 'main', diffLines: edit(1) }));
  const two = createTurnChanges(chat, 0, 2)!;
  assert.deepEqual(texts(two, '.chat-turn-changes__file .chat-turn-changes__branch').sort(), ['feat', 'main']);
}));

test('a turn that only deleted files says Deleted', () => withDom(() => {
  const chat = seedMinimalSession('card-deleted');
  chat.history = [tool('1', { additions: 0, deletions: 4, path: 'old.md', status: 'deleted', diffLines: remove(4) })];
  const card = createTurnChanges(chat, 0, 0)!;
  assert.equal(card.querySelector('.chat-turn-changes__header strong')?.textContent, 'Deleted 1 file');
}));
