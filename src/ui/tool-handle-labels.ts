/**
 * Words for the opaque ids tools pass around. A stop names a run id, a screenshot
 * a tab id: the step row shows the command or page those ids point at, learned
 * from the earlier rows that started the run or navigated the tab. Ids are
 * random, so one bounded map serves every transcript.
 */

export type ToolHandleKind = 'run' | 'tab' | 'agent' | 'chat';
export type ToolHandleResolver = (kind: ToolHandleKind, id: string) => string | undefined;

const MAX_LABELS = 500;
const labels = new Map<string, string>();

function key(kind: ToolHandleKind, id: string): string {
  return `${kind}:${id}`;
}

/** Remember what an id points at; the oldest entry goes once the map is full. */
export function rememberToolHandle(kind: ToolHandleKind, id: string, label: string): void {
  const handle = id.trim();
  const text = label.replace(/\s+/g, ' ').trim();
  if (!handle || !text) return;
  const k = key(kind, handle);
  labels.delete(k);
  labels.set(k, text);
  while (labels.size > MAX_LABELS) {
    const oldest = labels.keys().next().value;
    if (oldest === undefined) break;
    labels.delete(oldest);
  }
}

export const resolveToolHandle: ToolHandleResolver = (kind, id) => labels.get(key(kind, id.trim()));

/** `localhost:5173/settings` from a URL; nothing for blank or unparseable pages. */
export function pageLabelFromUrl(raw: string): string | undefined {
  try {
    const url = new URL(raw.trim());
    if (url.protocol === 'about:' || !url.host) return undefined;
    const path = url.pathname.replace(/\/+$/, '');
    return `${url.host}${path}`;
  } catch {
    return undefined;
  }
}

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function json(result: string): Record<string, unknown> | null {
  const trimmed = result.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

/** Learn the ids a settled, successful tool call introduced. */
export function recordToolHandles(toolName: string, args: Record<string, unknown>, result: string): void {
  if (toolName === 'execute_command' || toolName === 'start_background_command') {
    const payload = json(result);
    const runId = text(payload?.runId);
    const command = text(args.command);
    if (payload?.ok === true && runId && command) rememberToolHandle('run', runId, command);
    return;
  }
  if (toolName === 'spawn_sub_agent') {
    const runId = text(json(result)?.runId);
    const title = text(args.title);
    if (runId && title) rememberToolHandle('agent', runId, title);
    return;
  }
  if (toolName === 'chat_create' || toolName === 'chat_read') {
    const payload = json(result);
    const chatId = text(payload?.chat_id);
    const title = text(payload?.title) ?? text(args.title);
    if (chatId && title) rememberToolHandle('chat', chatId, title);
    return;
  }
  if (!toolName.startsWith('browser_')) return;
  const url = text(args.url);
  const page = url ? pageLabelFromUrl(url) : undefined;
  const tabId = text(args.tab_id) ?? text(args.tabId)
    ?? /^(?:Reserved agent browser tab|Opened preview tab)\s+(\S+?)\.?(?:\s|$)/.exec(result.trim())?.[1];
  if (!tabId) return;
  if (page) {
    rememberToolHandle('tab', tabId, page);
    return;
  }
  // browser_switch_tab reports the page it landed on.
  const landed = /^Agent tab: .+\nTitle: .*\n(\S+)/.exec(result.trim())?.[1];
  const landedPage = landed ? pageLabelFromUrl(landed) : undefined;
  if (landedPage) rememberToolHandle('tab', tabId, landedPage);
}

export function resetToolHandleLabelsForTests(): void {
  labels.clear();
}

export function toolHandleLabelCountForTests(): number {
  return labels.size;
}
