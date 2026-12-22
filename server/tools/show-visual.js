/** The page travels in the saved tool call; the result only confirms that it can be drawn. */
export const MAX_VISUAL_HTML = 64_000;

const VIEWPORT_UNIT = /\d(?:s|l|d)?v(?:h|b|min|max)\b/i;
const REMOTE_RESOURCE = /<(?:script|link|img|iframe|video|audio|source)\b[^>]*\b(?:src|href)\s*=\s*["']?\s*(?:https?:)?\/\//i;

export async function toolShowVisual(args) {
  const title = typeof args.title === 'string' ? args.title.trim() : '';
  if (!title || title.length > 160) throw new Error('title must be 1 to 160 characters');
  if (typeof args.html !== 'string' || !args.html.trim()) throw new Error('html is required');
  if (args.html.length > MAX_VISUAL_HTML) {
    throw new Error(`html must be at most ${MAX_VISUAL_HTML} characters. Aggregate the data or draw it with a short inline script.`);
  }
  if (VIEWPORT_UNIT.test(args.html)) {
    throw new Error('The frame grows to fit its content, so vh, vmin and vmax have no fixed size. Use px, rem or aspect-ratio for heights.');
  }
  if (REMOTE_RESOURCE.test(args.html)) {
    throw new Error('The frame has no network access. Inline the script, style or image (data: URL) instead of linking to it.');
  }
  return JSON.stringify({ kind: 'chat-visual', version: 1, title });
}
