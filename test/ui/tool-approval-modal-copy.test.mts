/**
 * The approval card reads the same in the Code and graphite thread layouts:
 * Allow once, Allow for this chat (with a caption saying what it covers) and
 * Deny, with the keys spelled out and no raw tool ids.
 */

import '../tools/install-dom-before-imports.mts';
import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { installHappyDomGlobals, setupMinimalComposerDom } from '../os/dom-helpers.mts';
import type { ClassifiedAction } from '../../src/lib/permissions.mjs';
import { createEmptyChatObject, setSessionStateForTests } from '../../src/state/sessions.ts';
import { defaultSessionState } from '../../src/config/defaults.ts';

installHappyDomGlobals(window as unknown as import('happy-dom').Window);
const { showToolApprovalModal } = await import('../../src/ui/tool-approval-modal.ts');

function action(grant: { key: string; label: string } | null, risk: 'low' | 'elevated' | 'high' = 'elevated'): ClassifiedAction {
  return { tool: 'execute_command', kind: 'shell', mutates: true, external: false, risk, reasons: [], resources: [],
    floor: false, title: 'Run a command', detail: 'npm test', grant } as ClassifiedAction;
}

function mount(graphite: boolean): HTMLElement {
  document.body.replaceChildren();
  setupMinimalComposerDom(document);
  const chat = createEmptyChatObject('model', 'C:/fixture'); chat.id = 'approval-copy';
  setSessionStateForTests({ ...defaultSessionState(), chats: [chat], activeId: chat.id });
  const host = document.createElement('div'); host.id = 'toolApprovalHost'; host.hidden = true;
  document.getElementById('mainColumn')!.append(host);
  if (graphite) {
    const header = document.createElement('div'); header.id = 'graphiteThreadHeader';
    document.body.append(header);
  }
  return host;
}

function open(host: HTMLElement, toolName: string, act: ClassifiedAction) {
  const controller = new AbortController();
  const decision = showToolApprovalModal({ toolName, title: 'Run a command', description: 'npm test', argsJson: '{}', action: act, signal: controller.signal });
  const labels = [...host.querySelectorAll('.tool-approval-action__label')].map((node) => node.textContent);
  const caption = host.querySelector<HTMLElement>('.tool-approval-grant-note');
  const hint = host.querySelector('.tool-approval-hints')?.textContent ?? '';
  const details = host.querySelector('.tool-approval-details__grid')?.textContent ?? '';
  return { labels, caption, hint, details, text: host.textContent ?? '', close: async () => { controller.abort(); await decision; } };
}

afterEach(() => { document.body.replaceChildren(); setSessionStateForTests(null); });

for (const graphite of [false, true]) {
  test(`${graphite ? 'graphite' : 'Code'} layout: allow once, allow for this chat, deny`, async () => {
    const host = mount(graphite);
    const card = open(host, 'execute_command', action({ key: 'shell:npm', label: '`npm` commands' }));
    try {
      assert.deepEqual(card.labels, ['Allow once', 'Allow for this chat', 'Deny']);
      assert.equal(card.caption?.textContent, 'Allow for this chat skips this prompt for npm commands.');
      assert.equal(card.caption?.querySelector('code')?.textContent, 'npm');
      assert.equal(card.hint, '↵ allow once · 2 allow for this chat · esc deny');
      assert.equal(card.text.includes('thread'), false);
      assert.equal(card.details.includes('execute_command'), false, card.details);
    } finally { await card.close(); }
  });
}

test('without a chat grant there is no second choice and the hint says so', async () => {
  const host = mount(false);
  const card = open(host, 'execute_command', action(null, 'high'));
  try {
    assert.deepEqual(card.labels, ['Allow once', 'Deny']);
    assert.equal(card.caption, null);
    assert.equal(card.hint, '↵ allow once · esc deny');
  } finally { await card.close(); }
});

test('a grant named by a raw tool id reads as its action', async () => {
  const host = mount(false);
  const card = open(host, 'issue_delete', action({ key: 'tool:issue_delete', label: 'issue_delete' }));
  try {
    assert.equal(card.caption?.textContent, 'Allow for this chat skips this prompt for “Delete issue”.');
  } finally { await card.close(); }
});
