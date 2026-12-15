/**
 * Property: a save trimmed to the changed cards merges to exactly what the
 * whole board would have merged to.
 *
 * `trimIssuesSaveToChanges` is only safe because `mergeIssuesState` returns
 * the remote card for any id absent from both `base` and `local`. This drives
 * random boards through both paths — edits, deletions, new cards, concurrent
 * remote edits, parent links and issue refs — and compares the results.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeIssuesState, trimIssuesSaveToChanges } from '../../src/issues/state-merge.ts';
import type { IssueCard, IssuesState } from '../../src/types.ts';

/** Small deterministic PRNG so a failure names a reproducible seed. */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function card(id: string, n: number): IssueCard {
  return {
    id, title: `Issue ${n}`, description: '', type: 'task', status: 'todo', priority: 'none',
    labels: [], workspacePath: '/w', createdAt: 1, updatedAt: 1,
  };
}

function pick<T>(random: () => number, items: T[]): T {
  return items[Math.floor(random() * items.length)]!;
}

/** Apply a few random edits in place; ids for new cards come from `fresh`. */
function edit(state: IssuesState, random: () => number, fresh: () => string, when: number): void {
  const steps = 1 + Math.floor(random() * 4);
  for (let i = 0; i < steps; i++) {
    const roll = random();
    const issues = state.issues;
    if (roll < 0.15 && issues.length > 1) {
      issues.splice(Math.floor(random() * issues.length), 1);
    } else if (roll < 0.3) {
      issues.push(card(fresh(), issues.length + 1));
    } else if (issues.length) {
      const target = pick(random, issues);
      const field = random();
      if (field < 0.3) target.title = `${target.title}+${when}`;
      else if (field < 0.5) target.labels = [...target.labels, pick(random, ['bug', 'ui', 'perf'])];
      else if (field < 0.65) target.status = pick(random, ['todo', 'in_progress', 'done']);
      else if (field < 0.8) {
        const parent = pick(random, issues);
        if (parent.id !== target.id) target.parentId = parent.id;
      } else {
        const other = pick(random, issues);
        target.issueRefs = [{ issueId: other.id, kind: 'related', addedAt: when }];
      }
      target.updatedAt = when + Math.floor(random() * 3);
    }
    if (random() < 0.2) state.views = [{ id: `view-${when}-${i}`, name: 'Mine', filters: {} }] as IssuesState['views'];
  }
}

test('a trimmed save merges to the same board as a whole-board save', () => {
  for (let seed = 1; seed <= 400; seed++) {
    const random = rng(seed);
    let next = 0;
    const base: IssuesState = { version: 2, nextId: 1, workspaces: {}, issues: [] };
    const size = 3 + Math.floor(random() * 12);
    for (let i = 0; i < size; i++) base.issues.push(card(`MIN-${++next}`, i + 1));

    const local = structuredClone(base);
    const remote = structuredClone(base);
    // Separate id ranges: a same-id clash between windows is covered below.
    edit(local, random, () => `MIN-${1000 + ++next}`, 10);
    edit(remote, random, () => `MIN-${5000 + ++next}`, 20);

    const trimmed = trimIssuesSaveToChanges(base, local);
    assert.ok(trimmed, `seed ${seed}: trimming refused a board without duplicate ids`);
    let full: IssuesState | Error;
    let partial: IssuesState | Error;
    try { full = mergeIssuesState(base, local, remote); } catch (error) { full = error as Error; }
    try { partial = mergeIssuesState(trimmed.base, trimmed.local, remote); } catch (error) { partial = error as Error; }
    if (full instanceof Error || partial instanceof Error) {
      assert.equal(String(partial), String(full), `seed ${seed}`);
      continue;
    }
    assert.deepEqual(partial, full, `seed ${seed}`);
  }
});

test('a card created in both windows under one id still gets a fresh id in a trimmed save', () => {
  const base: IssuesState = { version: 2, nextId: 3, workspaces: {}, issues: [card('MIN-1', 1), card('MIN-2', 2)] };
  const local = structuredClone(base);
  const remote = structuredClone(base);
  local.issues.push({ ...card('MIN-3', 3), title: 'Mine' });
  remote.issues.push({ ...card('MIN-3', 3), title: 'Theirs' });

  const trimmed = trimIssuesSaveToChanges(base, local)!;
  const full = mergeIssuesState(base, local, remote);
  const partial = mergeIssuesState(trimmed.base, trimmed.local, remote);
  assert.deepEqual(partial, full);
  assert.deepEqual(partial.issues.map((issue) => `${issue.id}:${issue.title}`), [
    'MIN-1:Issue 1', 'MIN-2:Issue 2', 'MIN-3:Theirs', 'MIN-4:Mine',
  ]);
});

test('duplicate ids are not trimmed, so the repair sees the whole list', () => {
  const base: IssuesState = { version: 2, nextId: 2, workspaces: {}, issues: [card('MIN-1', 1), card('MIN-1', 2)] };
  assert.equal(trimIssuesSaveToChanges(base, structuredClone(base)), null);
});
