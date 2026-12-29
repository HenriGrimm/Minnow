/** Chats of other apps on this computer (server/chat-import). */

export type ChatImportSource = 'claude' | 'codex';

export interface ImportableChat {
  /** `<source>:<id in that app>`. */
  id: string;
  source: ChatImportSource;
  title: string;
  /** The folder it was held in. */
  cwd: string;
  updatedAt: number;
  /** Held in the open project. */
  inProject: boolean;
  /** The chat it became, if this project already has it. */
  chatId?: string;
}

export interface ImportedChat { chatId: string; title: string }
export interface ImportOutcome { imported: ImportedChat[]; failed: { title: string; error: string }[] }
export interface ImportModel { providerId?: string; modelId: string }

/** Chats per request, so a long import is not one long wait for the server. */
const BATCH = 50;

async function call(path: string, init?: RequestInit): Promise<any> {
  const response = await fetch(`/api/chat-import/${path}`, { cache: 'no-store', ...init });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(typeof body?.error === 'string' ? body.error : 'The import failed. Try again.');
  return body;
}

export async function listImportableChats(): Promise<ImportableChat[]> {
  return (await call('chats')).chats;
}

export async function importChats(ids: readonly string[], model: ImportModel): Promise<ImportOutcome> {
  const outcome: ImportOutcome = { imported: [], failed: [] };
  for (let at = 0; at < ids.length; at += BATCH) {
    const { results } = await call('chats', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: ids.slice(at, at + BATCH), ...model }),
    });
    for (const result of results) (result.chatId ? outcome.imported : outcome.failed).push(result);
  }
  return outcome;
}

/** Where a chat stands in the app it also lives in. */
export interface LinkedChatState {
  state: 'closed' | 'open' | 'working' | 'gone';
  /** A message sent here waits until the other app is done. */
  held: boolean;
  /** Replies from here still have to be added there. */
  waiting: boolean;
}

/** Brings in what is new in Claude Code and Codex, and adds replies from here. */
export const refreshLinkedChats = (): Promise<{ enabled: boolean; chats: Record<string, LinkedChatState> }> => call('linked', { method: 'POST' });

export async function setLinkedChatsEnabled(enabled: boolean): Promise<void> {
  await call('linked', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ enabled }) });
}

export async function importChatFile(file: File, model: ImportModel): Promise<ImportOutcome> {
  const query = new URLSearchParams({ providerId: model.providerId ?? '', modelId: model.modelId });
  const { results } = await call(`file?${query}`, {
    method: 'POST', body: file,
    headers: { 'Content-Type': 'application/octet-stream', 'x-file-name': encodeURIComponent(file.name) },
  });
  return { imported: results, failed: [] };
}
