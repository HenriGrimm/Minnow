/**
 * Reading text aloud: sentences come out as soon as they are complete, long
 * ones are cut where a voice would pause, and code reads like speech.
 */

import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  MAX_CHUNK_CHARS,
  cutAtWords,
  normalizeForSpeech,
  splitLong,
  takeSentences,
} from '../../server/voice/engine/speech-text.js';

describe('takeSentences', () => {
  test('complete sentences come out and the rest waits for more text', () => {
    const { sentences, rest } = takeSentences('It works. Now the second one is still', false);
    assert.deepEqual(sentences, ['It works.']);
    assert.equal(rest.trim(), 'Now the second one is still');
  });

  test('abbreviations, decimals and a stop before a lowercase word do not end a sentence', () => {
    const { sentences, rest } = takeSentences('Call Dr. Smith, e.g. at 3.5 p.m. today. Then stop. ', false);
    assert.deepEqual(sentences, ['Call Dr. Smith, e.g. at 3.5 p.m. today.']);
    assert.equal(rest, 'Then stop. ', 'a full stop at the end waits to see the next word');
    assert.deepEqual(takeSentences(rest, true).sentences, ['Then stop.']);
  });

  test('a question or exclamation ends a sentence at once', () => {
    assert.deepEqual(takeSentences('Did it pass? ', false).sentences, ['Did it pass?']);
  });

  test('a line break ends a sentence, and the end of the text flushes the rest', () => {
    const { sentences, rest } = takeSentences('- first item\n- second item', true);
    assert.deepEqual(sentences, ['- first item', '- second item']);
    assert.equal(rest, '');
  });
});

describe('cutting long sentences', () => {
  test('nothing is longer than the chunk limit', () => {
    const long = Array.from({ length: 120 }, (_, i) => `word${i}`).join(' ');
    const parts = splitLong(long);
    assert.ok(parts.length > 1);
    for (const part of parts) assert.ok(part.length <= MAX_CHUNK_CHARS, `${part.length} chars`);
    assert.equal(parts.join(' ').replace(/\s+/g, ' '), long);
  });

});

describe('cutAtWords', () => {
  test('a long sentence is cut at its clause mark within the limit', () => {
    const sentence = 'When the build finishes, the server restarts on its own and every open chat reconnects without losing anything.';
    const [piece, rest] = cutAtWords(sentence, 7);
    assert.equal(piece, 'When the build finishes,');
    assert.equal(`${piece} ${rest}`, sentence);
  });

  test('with no clause mark it cuts before a joining word, else at the limit', () => {
    const sentence = 'Here is the change I made to the settings page so that the voice section loads its status first.';
    const [piece, rest] = cutAtWords(sentence, 7);
    assert.equal(piece, 'Here is the change I made');
    assert.match(rest, /^to the settings page/);
    const plain = 'Alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu.';
    assert.equal(cutAtWords(plain, 7)[0], 'Alpha beta gamma delta epsilon zeta eta');
  });

  test('a sentence that fits, or would leave a few words, is left whole', () => {
    assert.deepEqual(cutAtWords('All tests pass.', 7), ['All tests pass.', '']);
    assert.deepEqual(cutAtWords('One two three four five six seven eight nine ten.', 7), ['One two three four five six seven eight nine ten.', '']);
  });

  test('every word survives repeated cuts', () => {
    let text = 'The reply goes on for a while: it names files, runs commands and reports what happened, and then it explains the next step in some detail before it stops.';
    const pieces = [];
    while (text) { const [piece, rest] = cutAtWords(text, 6); pieces.push(piece); text = rest; }
    assert.ok(pieces.length > 2);
    for (const piece of pieces) assert.ok(piece.split(' ').length >= 4, piece);
    assert.equal(pieces.join(' '), 'The reply goes on for a while: it names files, runs commands and reports what happened, and then it explains the next step in some detail before it stops.');
  });
});

describe('normalizeForSpeech', () => {
  test('links read as their site, paths as their file, identifiers as words', () => {
    assert.equal(normalizeForSpeech('See https://docs.example.com/a/b?c=1 for more'), 'See docs.example.com for more');
    assert.match(normalizeForSpeech('Open src/voice/engine-host.js now'), /^Open engine-host\.js now$/);
    assert.equal(normalizeForSpeech('call parseVoiceSettings'), 'call parse Voice Settings');
    assert.equal(normalizeForSpeech('the max_chunk_chars value'), 'the max chunk chars value');
    assert.equal(normalizeForSpeech('an HTTPServer'), 'an HTTP Server');
  });
});
