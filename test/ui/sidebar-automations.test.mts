import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { Window } from 'happy-dom';
import { automationSidebarRows, readAutomationsGroupPrefs, takeAutomationsGroup } from '../../src/ui/sidebar-automations.ts';
import type { Chat } from '../../src/types.ts';

const run = (id: string, jobId: string, name: string, at: number, extra: Partial<Chat> = {}) => ({
  id, name, workspacePath: '/work/app', history: [], updatedAt: at, lastMessageAt: at,
  automation: { jobId, runId: id }, ...extra,
}) as unknown as Chat;

beforeEach(() => {
  const win = new Window();
  Object.assign(globalThis, { window: win, document: win.document, HTMLElement: win.HTMLElement, localStorage: win.localStorage, queueMicrotask });
});

test('one row per automation in this workspace, pointing at its latest run', () => {
  const chats = [
    run('r1', 'job-a', 'Nightly deps', 100),
    run('r2', 'job-a', 'Nightly deps', 300, { unread: true }),
    run('r3', 'job-b', 'PR Reviewer', 200),
    run('r4', 'job-c', 'Elsewhere', 400, { workspacePath: '/work/other' }),
    { id: 'c1', name: 'My chat', workspacePath: '/work/app', history: [] } as unknown as Chat,
  ];
  const rows = automationSidebarRows(chats, '/work/app');
  assert.deepEqual(rows.map((row) => [row.jobId, row.latestRunId, row.unread]), [['job-a', 'r2', 1], ['job-b', 'r3', 0]]);
});

test('the group is collapsed by default, expands, opens the hub and can be hidden', () => {
  const list = document.createElement('div');
  const opened: string[] = [];
  let renders = 0;
  const rows = automationSidebarRows([run('r1', 'job-a', 'Nightly deps', 100, { unread: true })], '/work/app');
  const hooks = { open: (jobId: string, runId: string) => opened.push(`${jobId}:${runId}`), rerender: () => { renders++; } };
  let group = takeAutomationsGroup(list, rows, hooks);
  list.append(group);
  assert.equal(group.hidden, false);
  const toggle = group.querySelector<HTMLButtonElement>('.sidebar-automations__toggle')!;
  assert.equal(toggle.getAttribute('aria-expanded'), 'false');
  assert.equal(group.querySelector<HTMLElement>('.sidebar-automations__rows')!.hidden, true);
  assert.ok(toggle.querySelector('.sidebar-automations__dot'), 'a collapsed group still shows new runs');

  toggle.click();
  assert.equal(readAutomationsGroupPrefs().collapsed, false);
  group = takeAutomationsGroup(list, rows, hooks);
  group.querySelector<HTMLButtonElement>('.sidebar-automations__row')!.click();
  assert.deepEqual(opened, ['job-a:r1']);

  group.querySelector<HTMLButtonElement>('.sidebar-automations__hide')!.click();
  assert.equal(takeAutomationsGroup(list, rows, hooks).hidden, true);
  assert.equal(renders, 2);
});

test('no automations in this workspace means no group', () => {
  const list = document.createElement('div');
  assert.equal(takeAutomationsGroup(list, [], { open() {}, rerender() {} }).hidden, true);
});
