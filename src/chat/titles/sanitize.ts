import { AUTO_TITLE_MAX_LEN } from '../../constants';

/** Model outputs that signal reasoning instead of a real title (start-anchored). */
const THINKING_TITLE_PATTERNS = [
  /^here'?s (a )?(thinking|my thinking)/i,
  /^let me (think|analyze|analyse|consider|break|walk|work)/i,
  /^i(?:'ll| will) (think|analyze|analyse|consider|break)/i,
  /^i need to (think|analyze|analyse|consider|understand)/i,
  /^thinking (about|through|carefully)/i,
  /^my (thinking|analysis|reasoning)\b/i,
  /^analyzing (the|this|your|what)/i,
  /^analysing (the|this|your|what)/i,
  /^to (answer|address|respond to) (this|your|the)/i,
  /^the user (is asking|asked|wants|needs|seems)/i,
  /^(okay|ok),?\s+(so|let me|first)/i,
  /^first,?\s+(i|let me|the user)/i,
  /^step \d+[:.)]/i,
  /^reasoning:/i,
  /^thought:/i,
  /^analysis:/i,
  /^break(?:ing)? (this|it|down)/i,
  /^working through/i,
  /^looking at (this|your|the|what)/i,
  /^hmm+,?\s/i,
];

/** High-confidence reasoning phrases anywhere in the candidate title. */
const THINKING_TITLE_SUBSTRINGS = [
  /thinking process/i,
  /chain[- ]?of[- ]?thought/i,
  /<\s*\/?think\s*>/i,
  /redacted_thinking/i,
  // An agent CLI asked for a title can answer with a tool call instead.
  /<\s*\/?(?:parameter|invoke|function_calls?|function|tool_call|tool_use|tool_result)\b/i,
  /\bmcp__[a-z0-9_]+/i,
];

function isThinkingBoilerplateTitle(text: string): boolean {
  if (THINKING_TITLE_PATTERNS.some((pattern) => pattern.test(text))) return true;
  return THINKING_TITLE_SUBSTRINGS.some((pattern) => pattern.test(text));
}

/** Strip fences, quotes, and excess length from a model title string. */
export function normalizeTitle(raw: string): string | null {
  let text = raw.trim();
  if (!text) return null;

  text = text.replace(/```+/g, '').trim();

  text = text.replace(/^title:\s*/i, '').trim();

  text = text.replace(/\s+/g, ' ').trim();
  text = text.replace(/^["'`]+|["'`]+$/g, '').trim();
  text = text.replace(/\.$/, '').trim();

  if (!text || !/[\p{L}\p{N}]/u.test(text)) return null;

  if (/^untitled$/i.test(text)) return null;
  if (isThinkingBoilerplateTitle(text)) return null;

  if (text.length > AUTO_TITLE_MAX_LEN) {
    return `${text.slice(0, AUTO_TITLE_MAX_LEN)}…`;
  }
  return text;
}

const SKILL_FOOTER_RE = /\n?\[skill:\s*([a-z0-9][a-z0-9-]*)\s*\]\s*$/i;

/**
 * Deterministic sidebar title from the first user message when LLM title fails.
 * The `[skill: id]` audit footer never becomes the title; a message that was
 * only a skill is titled by the skill ("/onboarding" → "Onboarding").
 */
export function fallbackTitleFromSeed(seed: string): string | null {
  const footer = seed.match(SKILL_FOOTER_RE);
  const body = footer ? seed.replace(SKILL_FOOTER_RE, '') : seed;
  if (footer && !/[\p{L}\p{N}]/u.test(body)) {
    const words = footer[1]!.split('-').filter(Boolean);
    return words.map((word, index) => index === 0 ? word[0]!.toUpperCase() + word.slice(1) : word).join(' ');
  }
  let text = body.trim().replace(/\s+/g, ' ');
  if (!text || !/[\p{L}\p{N}]/u.test(text)) return null;

  if (text.length > AUTO_TITLE_MAX_LEN) {
    return `${text.slice(0, AUTO_TITLE_MAX_LEN)}…`;
  }
  return text;
}
