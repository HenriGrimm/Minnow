import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { Window } from 'happy-dom';
import { installHappyDomGlobals, teardownHappyDomAsync } from '../os/dom-helpers.mts';
import { hasShownChild, isEmptyElement, observeFlag } from '../../src/ui/dom-write.ts';
import { observeComposerNotices } from '../../src/ui/composer-notices.ts';

const settle = () => new Promise(resolve => setTimeout(resolve, 0));

describe('attribute flags that replace costly :has() rules', () => {
  let win: Window;
  beforeEach(() => {
    win = new Window({ url: 'http://localhost/' });
    installHappyDomGlobals(win);
  });
  afterEach(async () => {
    await teardownHappyDomAsync(win);
  });

  it('isEmptyElement follows CSS :empty', () => {
    const node = document.createElement('div');
    assert.equal(isEmptyElement(node), true);
    node.append(document.createTextNode(''), document.createComment('x'));
    assert.equal(isEmptyElement(node), true);
    node.append(document.createTextNode(' '));
    assert.equal(isEmptyElement(node), false);
    node.replaceChildren(document.createElement('span'));
    assert.equal(isEmptyElement(node), false);
  });

  it('observeFlag follows children, hidden, class and text inside the element', async () => {
    document.body.innerHTML = '<footer><p hidden></p><span class="x"></span></footer>';
    const footer = document.querySelector('footer')!;
    const stop = observeFlag(footer, 'data-shown', node => [...node.querySelectorAll('p:not([hidden]), .y')].some(part => !isEmptyElement(part)));
    assert.equal(footer.hasAttribute('data-shown'), false);
    const p = footer.querySelector('p')!;
    p.hidden = false;
    await settle();
    assert.equal(footer.hasAttribute('data-shown'), false, 'shown but empty');
    p.textContent = 'Saved';
    await settle();
    assert.equal(footer.getAttribute('data-shown'), '');
    (p.firstChild as Text).data = '';
    await settle();
    assert.equal(footer.hasAttribute('data-shown'), false);
    const span = footer.querySelector('span')!;
    span.textContent = 'x';
    span.classList.add('y');
    await settle();
    assert.equal(footer.hasAttribute('data-shown'), true);
    span.remove();
    await settle();
    assert.equal(footer.hasAttribute('data-shown'), false);
    stop();
    footer.append(Object.assign(document.createElement('p'), { textContent: 'after stop' }));
    await settle();
    assert.equal(footer.hasAttribute('data-shown'), false);
  });

  it('hasShownChild looks at direct children only', () => {
    document.body.innerHTML = '<div><section hidden><p></p></section></div>';
    const root = document.querySelector('div')!;
    assert.equal(hasShownChild(root), false);
    root.querySelector('section')!.hidden = false;
    assert.equal(hasShownChild(root), true);
  });

  it('marks the composer notices row while a question or an approval shows', async () => {
    document.body.innerHTML = `<div class="composer-notices"><div id="composerRunStatus" hidden></div>
      <div id="toolApprovalHost" class="tool-approval-host" hidden></div><div id="questionHost" class="question-host" hidden></div></div>`;
    const notices = document.querySelector('.composer-notices')!;
    const stop = observeComposerNotices(notices);
    const prompt = () => notices.hasAttribute('data-prompt');
    assert.equal(prompt(), false);
    (document.getElementById('composerRunStatus') as HTMLElement).hidden = false;
    await settle();
    assert.equal(prompt(), false);
    (document.getElementById('questionHost') as HTMLElement).hidden = false;
    await settle();
    assert.equal(prompt(), true);
    (document.getElementById('questionHost') as HTMLElement).hidden = true;
    await settle();
    assert.equal(prompt(), false);
    const approval = document.getElementById('toolApprovalHost')!;
    approval.remove();
    approval.hidden = false;
    notices.prepend(approval);
    await settle();
    assert.equal(prompt(), true);
    stop();
  });
});
