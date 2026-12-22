import type { Chat } from '../types';

export interface ChatVisual {
  id: string;
  title: string;
  /** Raw tool-call arguments; parse with {@link visualHtml} only when drawing. */
  args: string;
  /** History index of the tool result. */
  index: number;
}

function visualTitle(content: string): string | null {
  try {
    const value = JSON.parse(content);
    return value?.kind === 'chat-visual' && value.version === 1 && typeof value.title === 'string' ? value.title : null;
  } catch { return null; }
}

export function visualHtml(visual: ChatVisual): string {
  try {
    const { html } = JSON.parse(visual.args) as { html?: unknown };
    return typeof html === 'string' ? html : '';
  } catch { return ''; }
}

/** Visuals a turn drew, rebuilt from saved history. Failed and pending calls are left out. */
export function getTurnVisuals(chat: Chat, start: number, end: number): ChatVisual[] {
  const calls = new Map<string, string>();
  const visuals: ChatVisual[] = [];
  for (let i = start; i <= end; i++) {
    const message = chat.history[i];
    if (message?.role === 'assistant' && 'tool_calls' in message) {
      for (const call of message.tool_calls ?? []) {
        if (call.function.name === 'show_visual') calls.set(call.id, call.function.arguments);
      }
    } else if (message?.role === 'tool') {
      const args = calls.get(message.tool_call_id);
      const title = args === undefined ? null : visualTitle(message.content);
      if (title !== null) visuals.push({ id: message.tool_call_id, title, args: args!, index: i });
    }
  }
  return visuals;
}
