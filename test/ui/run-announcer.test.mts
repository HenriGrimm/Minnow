/**
 * One polite status region for agent runs: "Working", "Done, edited N files",
 * "Failed", "Stopped".
 */

import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { Window } from 'happy-dom';
import { installHappyDomGlobals, teardownHappyDomAsync } from '../os/dom-helpers.mts';
import { announceRunStatus, editedFileCount, runAnnouncementText } from '../../src/ui/run-announcer.ts';
import type { Message } from '../../src/types.ts';

let win: Window;

beforeEach(() => {
  win = new Window({ url: 'http://localhost/' });
  installHappyDomGlobals(win);
});

afterEach(async () => {
  await teardownHappyDomAsync(win);
});

test('announcement text for each outcome', () => {
  assert.equal(runAnnouncementText('working'), 'Working');
  assert.equal(runAnnouncementText('done'), 'Done');
  assert.equal(runAnnouncementText('done', 1), 'Done, edited 1 file');
  assert.equal(runAnnouncementText('done', 2), 'Done, edited 2 files');
  assert.equal(runAnnouncementText('failed'), 'Failed');
  assert.equal(runAnnouncementText('stopped'), 'Stopped');
});

test('counts distinct files the last turn edited', () => {
  const call = (id: string, name: string, path: string) => ({ id, type: 'function' as const, function: { name, arguments: JSON.stringify({ path }) } });
  const history = [
    { role: 'user', content: 'first' },
    { role: 'assistant', content: '', tool_calls: [call('a', 'save_file', 'old.js')] },
    { role: 'tool', tool_call_id: 'a', content: 'ok' },
    { role: 'user', content: 'second' },
    { role: 'assistant', content: '', tool_calls: [call('b', 'save_file', 'a.js'), call('c', 'apply_patch', 'b.js'), call('d', 'read_file', 'c.js')] },
    { role: 'tool', tool_call_id: 'b', content: 'ok' },
    { role: 'tool', tool_call_id: 'c', content: 'ok' },
    { role: 'tool', tool_call_id: 'd', content: 'text' },
    { role: 'assistant', content: 'Done.' },
  ] as unknown as Message[];
  assert.equal(editedFileCount(history), 2);
  assert.equal(editedFileCount(history.slice(0, 4)), 0, 'a turn with no replies edited nothing');
});

test('one polite region, and the same words can announce twice', async () => {
  const doc = win.document as unknown as Document;
  announceRunStatus('Working', doc);
  const region = doc.getElementById('runAnnouncer')!;
  assert.equal(region.getAttribute('role'), 'status');
  assert.equal(region.getAttribute('aria-live'), 'polite');
  assert.equal(region.textContent, '', 'cleared first');
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(region.textContent, 'Working');
  announceRunStatus('Working', doc);
  assert.equal(region.textContent, '');
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(region.textContent, 'Working');
  assert.equal(doc.querySelectorAll('#runAnnouncer').length, 1);
});
