/**
 * Text to Kokoro phonemes with eSpeak NG (the `phonemizer` package: eSpeak NG
 * compiled to WebAssembly).
 *
 * sherpa-onnx 2.0 dropped eSpeak NG, and its lexicon fallback silently skips
 * every word it does not know, which in a developer tool is most of them. So
 * Minnow phonemizes itself and hands sherpa the phonemes. eSpeak drops
 * punctuation, which Kokoro uses for pauses and intonation, so each clause is
 * phonemized on its own and its punctuation put back.
 */

/** @type {Promise<(text: string, language: string) => Promise<string[]>> | null} */
let phonemizerPromise = null;

function loadPhonemizer() {
  phonemizerPromise ??= import('phonemizer').then((mod) => mod.phonemize);
  return phonemizerPromise;
}

/** Warm the WebAssembly module (its first call takes ~150 ms). */
export async function warmPhonemizer() {
  const phonemize = await loadPhonemizer();
  await phonemize('ready', 'en-us');
}

const CLAUSE = /([^,;:.!?—…]+)([,;:.!?—…]*)/g;

/**
 * Phonemes for one sentence, punctuation kept, as one string.
 * @param {string} text
 * @param {string} language eSpeak NG voice, e.g. `en-us` or `en`.
 * @param {Set<string>} [vocabulary] Characters the voice model knows; others are dropped.
 */
export async function textToPhonemes(text, language, vocabulary) {
  const phonemize = await loadPhonemizer();
  /** @type {string[]} */
  const parts = [];
  for (const match of String(text).matchAll(CLAUSE)) {
    const words = match[1].trim();
    const punctuation = (match[2] ?? '').slice(0, 1);
    if (!words) continue;
    const phonemes = (await phonemize(words, language)).join(' ').trim();
    if (!phonemes) continue;
    parts.push(punctuation ? `${phonemes}${punctuation}` : phonemes);
  }
  const joined = parts.join(' ');
  if (!vocabulary) return joined;
  return Array.from(joined).filter((ch) => vocabulary.has(ch)).join('').replace(/\s+/g, ' ').trim();
}

/** Characters listed in a Kokoro `tokens.txt` (one `<char> <id>` per line). */
export function parseTokenVocabulary(tokensText) {
  const vocabulary = new Set();
  for (const line of String(tokensText).split(/\r?\n/)) {
    if (!line) continue;
    const space = line.lastIndexOf(' ');
    const symbol = space > 0 ? line.slice(0, space) : line === ' ' ? ' ' : '';
    if (space === 0) vocabulary.add(' ');
    else if (symbol) vocabulary.add(symbol);
  }
  vocabulary.add(' ');
  return vocabulary;
}
