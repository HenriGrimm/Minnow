/**
 * The page's sentence splitter (system voice and streamed replies).
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { takeSpeechSentences } from '../../src/voice/speech-sentences.ts';

test('streamed text gives up only the sentences it is sure of', () => {
  const first = takeSpeechSentences('Meet at 3 p.m. today. Bring the', false);
  assert.deepEqual(first.sentences, ['Meet at 3 p.m. today.']);
  assert.equal(first.rest, 'Bring the');
  const waiting = takeSpeechSentences('It works. ', false);
  assert.deepEqual(waiting.sentences, [], 'a full stop at the end waits for the next word');
  assert.deepEqual(takeSpeechSentences('It works. ', true).sentences, ['It works.']);
});

test('questions and line breaks end a sentence at once', () => {
  assert.deepEqual(takeSpeechSentences('Ready? ', false).sentences, ['Ready?']);
  assert.deepEqual(takeSpeechSentences('one\ntwo', true).sentences, ['one', 'two']);
});
