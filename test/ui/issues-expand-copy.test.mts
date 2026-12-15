/**
 * Expand says it uses AI, names the model, and says where to choose one.
 *
 * The buttons read "Expand" and "Expand and Create" with tooltips that never
 * mentioned a model. With none set, the user found out only from an error
 * toast, posted twice (a ×2 card), that did not say where to pick one.
 */

import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import { Window } from 'happy-dom';

const dom = new Window({ url: 'http://localhost/' });
for (const name of ['window', 'document', 'localStorage', 'HTMLElement', 'HTMLLabelElement', 'HTMLButtonElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLTextAreaElement', 'HTMLFormElement', 'HTMLParagraphElement', 'Node', 'NodeFilter', 'Element', 'SVGElement', 'AbortController', 'AbortSignal'] as const) {
  (globalThis as Record<string, unknown>)[name] = name === 'window' ? dom : dom[name];
}
globalThis.getComputedStyle = dom.getComputedStyle.bind(dom) as typeof getComputedStyle;
document.body.innerHTML = '<button id="capture">New issue</button><div id="sDot"></div><div id="sText"></div>';
const { openQuickCapture } = await import('../../src/ui/issue-capture.ts');
const { resetIssueCaptureForTests } = await import('../../src/ui/issue-capture-popover.ts');
const { setExpandIssueFetcherForTests, startIssueExpandFromUi } = await import('../../src/ui/issues-expand.ts');
const { resetToastsForTests } = await import('../../src/ui/toast.ts');
const store = await import('../../src/state/issues-store.ts');
const config = await import('../../src/tools/config.ts');
// The seam only exists once the copy module does; the old code must still load.
const copy = await import('../../src/ui/issues-expand-copy.ts').catch(() => null);
config.setLocalServerAvailableForTests(false);

const NEEDS_MODEL = 'Expand needs a model. Choose one in Settings → Model routing → Utility tasks';

function useModel(label: string | null): void {
  copy?.setIssueExpandModelForTests(async () => (label ? { label } : null));
}

beforeEach(() => {
  resetIssueCaptureForTests();
  document.getElementById('btnIssuesNewCancel')?.click();
  resetToastsForTests();
  store.setIssuesStateForTests({ version: 2, schemaRevision: 3, nextId: 1, issues: [] });
  setExpandIssueFetcherForTests(null);
});
after(() => {
  resetIssueCaptureForTests();
  document.getElementById('btnIssuesNewCancel')?.click();
  resetToastsForTests();
  store.setIssuesStateForTests(null);
  setExpandIssueFetcherForTests(null);
  copy?.setIssueExpandModelForTests(null);
  dom.close();
});

const button = (id: string) => document.getElementById(id) as HTMLButtonElement | null;
async function until(check: () => boolean, what = 'UI operation completed'): Promise<void> {
  for (let i = 0; i < 100 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.ok(check(), what);
}
async function openForm(): Promise<void> {
  openQuickCapture({ restoreFocus: document.getElementById('capture') });
  await until(() => Boolean(document.getElementById('issuesNewForm')?.classList.contains('is-open')));
}
const modelLine = () => document.getElementById('issuesNewExpandModel');

test('with no model, the form disables both AI buttons and says where to choose one', async () => {
  useModel(null);
  await openForm();
  await until(() => Boolean(modelLine()?.textContent?.includes('Settings')), 'the form explains the missing model');
  assert.equal(modelLine()!.hidden, false);
  assert.ok(modelLine()!.textContent!.includes(NEEDS_MODEL));
  assert.equal(button('issuesNewExpand')!.disabled, true);
  assert.equal(button('issuesNewExpandAndCreate')!.disabled, true);
  const open = [...modelLine()!.querySelectorAll('button')].find((el) => el.textContent === 'Open settings');
  assert.ok(open, 'an Open settings action');
});

test('with a model, the form names the AI, the model, and that nothing is saved yet', async () => {
  useModel('Qwen3 8B');
  await openForm();
  await until(() => modelLine()?.textContent?.startsWith('AI:') === true, 'the form names the model');
  assert.equal(modelLine()!.textContent, 'AI: Qwen3 8B. Nothing is saved until you create the issue.');

  const expand = button('issuesNewExpand')!;
  assert.equal(expand.disabled, false, 'a model set later enables the buttons again');
  assert.equal(expand.querySelector('.issues-btn__label')?.textContent, 'Expand with AI');
  assert.match(expand.title, /Utility tasks model/);
  assert.match(expand.title, /description, type, labels and priority/);

  const createAndExpand = button('issuesNewExpandAndCreate')!;
  assert.equal(createAndExpand.disabled, false);
  assert.equal(createAndExpand.textContent, 'Create and expand with AI');
  assert.match(createAndExpand.title, /Creates the issue now\. The Utility tasks model/);
});

test('the chat capture popover uses the same copy and is disabled without a model', async () => {
  useModel(null);
  openQuickCapture({
    thread: true,
    anchor: document.getElementById('capture'),
    extra: { workspacePath: '/project', items: [{ kind: 'chat', label: 'Build chat', chatId: 'chat-1' }] },
  });
  const panel = document.querySelector('.mn-capture--thread') as HTMLElement;
  const expand = panel.querySelector<HTMLButtonElement>('.mn-capture__expand-and-create')!;
  assert.equal(expand.textContent, 'Capture and expand with AI');
  assert.match(expand.title, /Utility tasks model/);
  await until(() => expand.disabled, 'the popover disables Expand without a model');
  assert.ok(panel.textContent!.includes(NEEDS_MODEL));
});

test('a failed in-place expand reports its error once, not as a ×2 toast', async () => {
  store.setIssuesStateForTests({
    version: 2, schemaRevision: 3, nextId: 2,
    issues: [{
      id: 'MIN-1', title: 'Login broken', description: 'It fails.', type: 'task', status: 'backlog',
      priority: 'none', labels: [], workspacePath: '/project', createdAt: 1, updatedAt: 1, source: 'user',
    }],
  } as never);
  setExpandIssueFetcherForTests(async () => ({ draft: null, error: NEEDS_MODEL }));
  await startIssueExpandFromUi('MIN-1');
  await new Promise((resolve) => setTimeout(resolve, 20));
  const errors = [...document.querySelectorAll('.mn-toast--error')];
  assert.equal(errors.length, 1, `one error toast (saw ${errors.length})`);
  assert.ok(errors[0]!.textContent!.includes(NEEDS_MODEL));
  // Identical toasts merge into one card with a repeat count; the old path posted the error twice.
  const repeat = errors[0]!.querySelector<HTMLElement>('.mn-toast__count');
  assert.ok(!repeat || repeat.hidden, `reported once (badge: ${repeat?.textContent ?? 'none'})`);
});
