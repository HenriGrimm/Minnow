import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { Window } from 'happy-dom';
import { highlightCodeElement } from '../../src/markdown/highlighter.ts';
import { installHappyDomGlobals } from '../os/dom-helpers.mts';

const win = new Window();
installHappyDomGlobals(win as never);
afterEach(() => document.body.replaceChildren());

function code(): HTMLElement {
  const block = document.createElement('code');
  block.className = 'language-ts';
  block.textContent = 'const a = 1;';
  document.body.append(block);
  return block;
}

test('code is coloured in the same task once the grammars are loaded', async () => {
  await highlightCodeElement(code());
  const block = code();
  void highlightCodeElement(block);
  assert.ok(block.querySelector('.hljs-keyword'), 'opening another chat never paints plain code first');
});
