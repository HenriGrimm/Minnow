/**
 * Sentence splitting for the page side of read aloud (the system voice and
 * streamed replies); the on-device voice splits again on the server.
 */

const ABBREVIATIONS = new Set(['e.g', 'i.e', 'etc', 'vs', 'mr', 'mrs', 'ms', 'dr', 'st', 'no', 'fig', 'approx', 'cf', 'a.m', 'p.m']);

/**
 * Complete sentences at the front of `buffer`; with `final`, the rest counts
 * as one too.
 */
export function takeSpeechSentences(buffer: string, final: boolean): { sentences: string[]; rest: string } {
  const sentences: string[] = [];
  const pattern = /([.!?…]+)(["'”’)\]]*)(\s+)|\n\s*/g;
  let start = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(buffer)) !== null) {
    const end = match.index + match[0].length;
    if (match[1] === '.') {
      const before = buffer.slice(start, match.index);
      const lastWord = (before.match(/([A-Za-z.]+)$/)?.[1] ?? '').toLowerCase().replace(/\.$/, '');
      if (ABBREVIATIONS.has(lastWord)) continue;
      // "3 p.m. today": a full stop before a lowercase word ends nothing, so one
      // at the very end of streamed text waits for the next word.
      if (end === buffer.length && !final) break;
      if (/^[a-z]/.test(buffer.slice(end))) continue;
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
  return { sentences, rest };
}
