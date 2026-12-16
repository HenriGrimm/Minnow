/**
 * Dictation range merge tests for live composer STT.
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { DictationRange } from '../../src/voice/dictation-range.ts';

function makeTextarea(initial: string, start: number, end = start): HTMLTextAreaElement {
  const el = {
    value: initial,
    selectionStart: start,
    selectionEnd: end,
    setSelectionRange(startPos: number, _endPos: number) {
      this.selectionStart = startPos;
      this.selectionEnd = startPos;
    },
  } as HTMLTextAreaElement;
  return el;
}

describe('dictation-range', () => {
  test('start anchors caret and preserves surrounding text', () => {
    const input = makeTextarea('Hello world', 11);
    const range = new DictationRange();
    range.start(input);
    range.applySegment('again');
    range.render(input);
    assert.equal(input.value, 'Hello world again');
    assert.equal(input.selectionStart, 'Hello world again'.length);
  });

  test('applySegment joins committed segments with spacing', () => {
    const input = makeTextarea('', 0);
    const range = new DictationRange();
    range.start(input);
    range.applySegment('Hello');
    range.applySegment('world');
    range.render(input);
    assert.equal(input.value, 'Hello world');
  });

  test('setFinal replaces dictation span', () => {
    const input = makeTextarea('Prefix ', 7);
    const range = new DictationRange();
    range.start(input);
    range.applySegment('partial');
    range.setFinal('final text');
    range.render(input);
    assert.equal(input.value, 'Prefix final text');
  });

  test('a sent message stays sent: dictation goes on in the emptied field', () => {
    const input = makeTextarea('', 0);
    const range = new DictationRange();
    range.start(input);
    range.applySegment('Nice.', 0);
    range.setInterim('Um, what do we need', 1);
    range.render(input);
    assert.equal(input.value, 'Nice. Um, what do we need');

    // Sent mid-utterance: the field is emptied by someone else.
    input.value = '';
    input.setSelectionRange(0, 0);
    range.sync(input);
    range.setInterim('Um, what do we need in this project? Um', 1);
    range.render(input);
    assert.equal(input.value, 'in this project? Um', 'the words already sent are left out of the same utterance');

    range.applySegment('Um, what do we need in this project? Um, okay.', 1);
    range.applySegment('Next one.', 2);
    range.render(input);
    assert.equal(input.value, 'in this project? Um, okay. Next one.');
  });

  test('typing during dictation is kept and dictation continues at the caret', () => {
    const input = makeTextarea('', 0);
    const range = new DictationRange();
    range.start(input);
    range.applySegment('Fix the login page', 0);
    range.render(input);

    input.value = 'Fix the login page, please\n';
    input.setSelectionRange(input.value.length, input.value.length);
    range.sync(input);
    range.applySegment('Then run the tests', 1);
    range.render(input);
    assert.equal(input.value, 'Fix the login page, please\nThen run the tests');
  });

  test('an unchanged field is not written again', () => {
    const input = makeTextarea('Hi', 2);
    const range = new DictationRange();
    range.start(input);
    range.sync(input);
    assert.equal(range.render(input), false);
    range.setInterim('there', 0);
    range.sync(input);
    assert.equal(range.render(input), true);
    assert.equal(input.value, 'Hi there');
  });

  test('restore reverts to pre-dictation value', () => {
    const input = makeTextarea('Keep me', 4);
    const range = new DictationRange();
    range.start(input);
    range.applySegment('changed');
    range.restore(input);
    assert.equal(input.value, 'Keep me');
    assert.equal(input.selectionStart, 4);
  });
});
