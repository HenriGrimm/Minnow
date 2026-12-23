import type { Chat, ToolImageAttachment } from '../types';

/** One image a tool showed the agent, with where it came from when that is known. */
export interface ChatScreenshot {
  /** Present only on project images, never on browser captures. */
  file?: { path: string; root: string };
  url: string;
  alt: string;
  /** Page the browser was on, as `host/path`; empty when no earlier call named one. */
  source: string;
}

export interface BrowserCall {
  name: string;
  args: Record<string, unknown> | undefined;
}

/** Image attachments only, in the order the tool returned them. */
export function imageAttachments(attachments: readonly ToolImageAttachment[] | undefined): ToolImageAttachment[] {
  return (attachments ?? []).filter((att) => att?.type === 'image' && typeof att.url === 'string' && att.url.length > 0);
}

/**
 * The page a screenshot shows: the latest earlier call that named a URL for the
 * same tab. Calls without a tab id (reserve, the user preview) match any tab.
 */
export function screenshotPageUrl(
  previous: readonly BrowserCall[],
  shotArgs: Record<string, unknown> | undefined,
  shotIndex = 0,
): string {
  // A browser_batch screenshot shows the page its own last navigate step opened.
  const own = batchPages(shotArgs)?.shots[shotIndex];
  if (own) return own;
  const tab = typeof (shotArgs?.tab ?? shotArgs?.tab_id) === 'string' ? String(shotArgs?.tab ?? shotArgs?.tab_id) : '';
  for (let i = previous.length - 1; i >= 0; i--) {
    const args = previous[i]!.args;
    const url = (typeof args?.url === 'string' ? args.url.trim() : '') || (batchPages(args)?.last ?? '');
    if (!url) continue;
    const callTab = typeof (args?.tab ?? args?.tab_id) === 'string' ? String(args?.tab ?? args?.tab_id) : '';
    if (!tab || !callTab || callTab === tab) return url;
  }
  return '';
}

/** For a browser_batch call: the page each screenshot step shows, and the last page it opened. */
function batchPages(args: Record<string, unknown> | undefined): { shots: string[]; last: string } | null {
  if (!Array.isArray(args?.steps)) return null;
  const shots: string[] = [];
  let last = '';
  for (const step of args.steps as unknown[]) {
    if (!step || typeof step !== 'object') continue;
    const { action, url } = step as { action?: unknown; url?: unknown };
    if (action === 'navigate' && typeof url === 'string' && url.trim()) last = url.trim();
    if (action === 'screenshot') shots.push(last);
  }
  return { shots, last };
}

/** `http://localhost:5174/settings?x=1` → `localhost:5174/settings?x=1`. */
export function formatScreenshotSource(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      const path = parsed.pathname === '/' ? '' : parsed.pathname;
      return `${parsed.host}${path}${parsed.search}`;
    }
  } catch { /* Not absolute; show as given. */ }
  return trimmed;
}

function parseArgs(raw: string | undefined): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  try {
    const value = JSON.parse(raw);
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

/** Every screenshot a turn's tools returned, rebuilt from saved history. */
export function getTurnScreenshots(chat: Chat, start: number, end: number): ChatScreenshot[] {
  const calls = new Map<string, BrowserCall>();
  const browserCalls: BrowserCall[] = [];
  const shots: ChatScreenshot[] = [];
  const seen = new Set<string>();
  for (let i = start; i <= end; i++) {
    const message = chat.history[i];
    if (message?.role === 'assistant' && 'tool_calls' in message) {
      for (const call of message.tool_calls ?? []) {
        // Only browser calls carry a page URL; skip parsing large file-tool arguments.
        const browser = call.function.name.startsWith('browser_');
        const entry = { name: call.function.name, args: browser ? parseArgs(call.function.arguments) : undefined };
        calls.set(call.id, entry);
        if (browser) browserCalls.push(entry);
      }
    } else if (message?.role === 'tool') {
      const images = imageAttachments(message.attachments);
      if (!images.length) continue;
      const call = calls.get(message.tool_call_id);
      // Only a browser capture shows a page; other image tools (issue files) have no source.
      const at = call ? browserCalls.indexOf(call) : -1;
      images.forEach((image, index) => {
        if (seen.has(image.url)) return;
        seen.add(image.url);
        const source = at < 0 ? '' : formatScreenshotSource(screenshotPageUrl(browserCalls.slice(0, at), call?.args, index));
        shots.push({ url: image.url, alt: image.alt ?? 'Screenshot', source });
      });
    }
  }
  return shots;
}
