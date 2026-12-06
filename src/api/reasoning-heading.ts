/**
 * Step titles inside streamed reasoning.
 *
 * OpenAI Responses summaries (and Grok, Codex, Anthropic summaries now and then)
 * open each step with a bold line: `**Inspecting the seed data**`. Many local
 * models write `## Heading` lines in their raw chain of thought. The live
 * "Thinking…" row shows the latest such title so a long think reads as
 * progress. Most reasoning has none, and callers then show plain "Thinking…":
 * a missed title costs nothing, a wrong one is noise, so the rules are strict.
 */

/** Longer bold lines are emphasis, not titles. */
const MAX_HEADING_CHARS = 80;

const FENCE = /^\s{0,3}(`{3,}|~{3,})/;
const ATX = /^\s{0,3}#{1,6}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/;
/** The whole line is one bold run, optionally followed by a colon. */
const STRONG = /^\s{0,3}(?:\*\*([^*\n]+?)\*\*|__([^_\n]+?)__)[ \t]*:?[ \t]*$/;

export interface ReasoningHeadingScan {
  /** Last title found in the scanned text, if any. */
  heading?: string;
  /** Whether the text ended inside a fenced code block. */
  inFence: boolean;
}

/** Plain title text, or undefined when the candidate is not title-shaped. */
function cleanHeading(raw: string): string | undefined {
  const text = raw
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[*_`]+/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[\s:.…]+$/u, '')
    .trim();
  if (text.length < 2 || text.length > MAX_HEADING_CHARS) return undefined;
  if (!/\p{L}/u.test(text)) return undefined;
  return text;
}

/**
 * Scan one chunk of reasoning for its last title. Pass `inFence` from the
 * previous chunk's scan so code blocks that span chunks stay ignored.
 * `partial` marks text still streaming: its unterminated last line is skipped,
 * so neither a half-written `## Hea` nor `**Note** that…` flashes as a title.
 */
export function scanReasoningHeading(text: string, inFence = false, partial = false): ReasoningHeadingScan {
  let heading: string | undefined;
  let fence = inFence;
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  const end = partial ? lines.length - 1 : lines.length;
  for (let i = 0; i < end; i++) {
    const line = lines[i]!;
    if (FENCE.test(line)) {
      fence = !fence;
      continue;
    }
    if (fence) continue;
    const strong = STRONG.exec(line);
    if (strong) {
      heading = cleanHeading(strong[1] ?? strong[2] ?? '') ?? heading;
      continue;
    }
    const atx = ATX.exec(line);
    if (atx) heading = cleanHeading(atx[1] ?? '') ?? heading;
  }
  return { heading, inFence: fence };
}

/** Latest step title in a whole (possibly still streaming) reasoning text. */
export function reasoningHeading(text: string): string | undefined {
  if (!text) return undefined;
  return scanReasoningHeading(text, false, true).heading;
}
