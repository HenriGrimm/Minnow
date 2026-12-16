/**
 * Text for the read-aloud voice: sentences, pieces short enough to voice in time, and the
 * spellings eSpeak NG reads badly.
 *
 * Markdown and code blocks are already gone (the renderer sends
 * `extractSpeechText` output); this handles what is left in prose.
 */

const ABBREVIATIONS = new Set(['e.g', 'i.e', 'etc', 'vs', 'mr', 'mrs', 'ms', 'dr', 'st', 'no', 'fig', 'approx', 'cf']);
/** A cut leaves at least this many words on each side, so no piece is a lone word or two. */
const MIN_PIECE_WORDS = 4;
/** Words a cut may start before: the boundary a listener hears as natural. */
const CUT_BEFORE = new Set([
  'and', 'but', 'or', 'so', 'because', 'which', 'that', 'when', 'while', 'where', 'if', 'then', 'to',
  'with', 'without', 'before', 'after', 'for', 'from', 'into', 'until', 'since', 'though', 'although', 'unless',
]);
/** Longest piece handed to the voice in one go; Kokoro takes at most 510 phonemes. */
export const MAX_CHUNK_CHARS = 280;

/**
 * Cut complete sentences off the front of `buffer`. With `final`, the rest is a
 * sentence too. A sentence ends at . ! ? or … followed by space, or at a line
 * break; "e.g.", decimals and a full stop before a lowercase word ("p.m. today")
 * do not end one. A full stop at the very end waits for the next word.
 * @param {string} buffer
 * @param {boolean} final
 * @returns {{ sentences: string[], rest: string }}
 */
export function takeSentences(buffer, final) {
  /** @type {string[]} */
  const sentences = [];
  let start = 0;
  const pattern = /([.!?…]+)(["'”’)\]]*)(\s+)|\n\s*/g;
  let match;
  while ((match = pattern.exec(buffer)) !== null) {
    const end = match.index + match[0].length;
    if (match[1]) {
      const before = buffer.slice(start, match.index);
      const lastWord = (before.match(/([A-Za-z.]+)$/)?.[1] ?? '').toLowerCase();
      if (match[1] === '.' && ABBREVIATIONS.has(lastWord.replace(/\.$/, ''))) continue;
      if (match[1] === '.' && /^[A-Z]$/.test(before.slice(-1)) && /\s[A-Z]$/.test(` ${before}`.slice(-2))) continue;
      if (match[1] === '.') {
        if (end === buffer.length && !final) break;
        if (/^[a-z]/.test(buffer.slice(end))) continue;
      }
    }
    const sentence = buffer.slice(start, end).trim();
    if (sentence) sentences.push(sentence);
    start = end;
  }
  let rest = buffer.slice(start);
  if (final && rest.trim()) {
    sentences.push(rest.trim());
    rest = '';
  }
  return { sentences: sentences.flatMap(splitLong), rest };
}

/** A sentence too long for one pass of the voice, cut at clauses, then words. */
export function splitLong(sentence) {
  if (sentence.length <= MAX_CHUNK_CHARS) return [sentence];
  /** @type {string[]} */
  const out = [];
  let current = '';
  for (const clause of sentence.split(/(?<=[,;:—])\s+/)) {
    if ((current ? `${current} ${clause}` : clause).length <= MAX_CHUNK_CHARS) {
      current = current ? `${current} ${clause}` : clause;
      continue;
    }
    if (current) out.push(current);
    if (clause.length <= MAX_CHUNK_CHARS) {
      current = clause;
      continue;
    }
    current = '';
    let piece = '';
    for (const word of clause.split(/\s+/)) {
      if ((piece ? `${piece} ${word}` : word).length > MAX_CHUNK_CHARS && piece) {
        out.push(piece);
        piece = word;
      } else {
        piece = piece ? `${piece} ${word}` : word;
      }
    }
    current = piece;
  }
  if (current) out.push(current);
  return out;
}

/**
 * Cut the front of `text` to at most `maxWords` words, so the voice can finish it
 * before the audio already playing runs out. Cuts after a clause mark if there is
 * one, else before a word like "and" or "because", else at the limit. Text that
 * fits, or would leave only a few words behind, comes back whole.
 * @param {string} text
 * @param {number} maxWords
 * @returns {[string, string]} the piece to voice now, and the rest ('' when none)
 */
export function cutAtWords(text, maxWords) {
  const words = text.trim().split(/\s+/);
  const limit = Math.max(MIN_PIECE_WORDS, Math.floor(maxWords));
  if (words.length <= limit + MIN_PIECE_WORDS - 1) return [text.trim(), ''];
  const piece = (count) => /** @type {[string, string]} */ ([words.slice(0, count).join(' '), words.slice(count).join(' ')]);
  for (let count = limit; count >= MIN_PIECE_WORDS; count -= 1) {
    if (/[,;:—]$/.test(words[count - 1])) return piece(count);
  }
  for (let count = limit; count >= MIN_PIECE_WORDS; count -= 1) {
    if (CUT_BEFORE.has(words[count].toLowerCase())) return piece(count);
  }
  return piece(limit);
}

/**
 * Spellings eSpeak NG reads badly: URLs by their host, paths by their last
 * part, `snake_case` and `camelCase` as separate words.
 * @param {string} text
 */
export function normalizeForSpeech(text) {
  return String(text ?? '')
    .replace(/\bhttps?:\/\/([^\s/]+)[^\s]*/gi, (_m, host) => host.replace(/^www\./, ''))
    .replace(/(?:[\w.-]+[\\/])+([\w.-]+)/g, '$1')
    .replace(/\b([A-Za-z]+)_([A-Za-z0-9_]+)\b/g, (m) => m.replace(/_+/g, ' '))
    .replace(/([a-z])(?=[A-Z])/g, '$1 ')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .replace(/\s+/g, ' ')
    .trim();
}
