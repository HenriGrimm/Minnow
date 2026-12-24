/** The person's other computers: list, add, open and remove (server/computers). */

import { hasHostSessionToken } from './session-token.ts';

export type ComputerState = 'connecting' | 'online' | 'offline' | 'revoked' | 'incompatible';
export type ComputerChatStatus = 'running' | 'needs_you' | 'failed' | 'finished' | 'idle';

export interface ComputerChat {
  id: string;
  title: string;
  workspacePath: string;
  project: string;
  status: ComputerChatStatus;
  at: number;
}

export interface ComputerProject { path: string; name: string; remote: string }

export interface Computer {
  id: string;
  name: string;
  hostName: string;
  version: string;
  /** It runs an older release than this computer. Absent from answers about a single computer. */
  outdated?: boolean;
  platform: string;
  addresses: { kind: 'anywhere' | 'lan'; url: string }[];
  allowLan: boolean;
  state: ComputerState;
  message: string;
  /** How it is reached now, or null while it is not. */
  route: 'anywhere' | 'lan' | null;
  /** The last known chats and projects; still listed while it is offline. */
  chats: ComputerChat[];
  projects: ComputerProject[];
  updatedAt: number | null;
}

/** A computer this one's Leads work with, in either direction. */
export interface LeadShare { computerId: string; name: string; on: boolean; online: boolean; problem: string }
/** A project here whose main Lead is on another computer. */
export interface LeadElsewhere { path: string; computerId: string; computerName: string; chatId: string; title: string; online: boolean }
/** A chat on another computer that a Lead here started. */
export interface SharedLeadChat {
  leadChatId: string;
  chatId: string;
  title: string;
  state: string;
  requests: { requestId: string; kind: string }[];
  computer: { id: string; name: string; online: boolean };
}
interface SharedLeads { shares: readonly LeadShare[]; leads: readonly LeadElsewhere[]; leadChats: readonly SharedLeadChat[] }

export interface InspectedComputer {
  id: string;
  name: string;
  kind: 'anywhere' | 'lan';
  needsCode: boolean;
  codeEntry: boolean;
  known: boolean;
}

export interface MovePreview {
  title: string;
  /** Why the chat is not idle, or empty. */
  busy: string;
  branch: string;
  changedFiles: number;
  /** Ignored files and folders that stay, shortened; the count is complete. */
  leftBehind: string[];
  leftBehindCount: number;
  project: { path: string; name: string } | null;
  model: { id: string; available: boolean; replacement: string };
}

export interface MoveResult { chatId: string; workspacePath: string; project: string; branch: string; marked: boolean }

export interface ComputerLaunch { workspace?: string; chatId?: string; draft?: string }

async function call<T>(path: string, method = 'GET', body?: unknown, timeoutMs = 30_000): Promise<T> {
  const response = await fetch(`/api/computers${path}`, {
    method,
    cache: 'no-store',
    signal: AbortSignal.timeout(timeoutMs),
    ...(body === undefined ? {} : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
  });
  const payload = await response.json().catch(() => null) as (T & { error?: string; code?: string }) | null;
  if (!response.ok) throw Object.assign(new Error(payload?.error ?? 'Something went wrong. Try again.'), { code: payload?.code });
  return payload as T;
}

const at = (id: string, action = ''): string => `/${encodeURIComponent(id)}${action}`;

export const inspectComputer = (input: string) => call<InspectedComputer>('/inspect', 'POST', { input });
export const addComputer = (input: string, code: string, expectedId: string) =>
  call<{ computer: Computer; canOfferWayBack: boolean }>('', 'POST', { input, code, expectedId }, 60_000);
export const changeComputer = (id: string, change: { name?: string; allowLan?: boolean }) => call<{ computer: Computer }>(at(id), 'PATCH', change);
export const removeComputer = (id: string) => call<{ removed: true; signedOut: boolean; name: string }>(at(id), 'DELETE');
export const retryComputer = (id: string) => call(at(id, '/retry'), 'POST', {});
export const giveWayBack = (id: string) => call<{ computer: { id: string; name: string } }>(at(id, '/way-back'), 'POST', {}, 60_000);
export const cloneProjectOn = (id: string, workspace: string) => call<{ project: ComputerProject }>(at(id, '/clone'), 'POST', { workspace }, 7 * 60_000);
const MOVE_TIMEOUT_MS = 45 * 60_000;
export const previewMove = (id: string, direction: 'send' | 'bring', chatId: string) =>
  call<MovePreview>(at(id, `/${direction}`), 'POST', { chatId, preview: true }, 120_000);
export const sendChat = (id: string, chatId: string) => call<MoveResult>(at(id, '/send'), 'POST', { chatId }, MOVE_TIMEOUT_MS);
export const bringChat = (id: string, chatId: string) => call<MoveResult>(at(id, '/bring'), 'POST', { chatId }, MOVE_TIMEOUT_MS);
export const useMovedChatHere = (chatId: string) => call(`/moved?chat=${encodeURIComponent(chatId)}`, 'DELETE');
export const readRepository = (workspace: string) => call<{ remote: string }>(`/repository?workspace=${encodeURIComponent(workspace)}`);
export const shareLead = (id: string, on: boolean) => call(at(id, '/lead'), 'POST', { on });
/** Make a chat on another computer the project's main Lead. */
export const makeMainLeadOn = (id: string, chatId: string, workspace: string) => call(at(id, '/main-lead'), 'POST', { chatId, workspace });
export const requestComputerLink = (id: string, launch?: ComputerLaunch) =>
  call<{ url: string; hash?: string; name: string }>(at(id, '/open'), 'POST', { launch });

// ── Live list ────────────────────────────────────────────────────────────────

/** Short reads: several windows holding one request each would use up the browser's connections. */
const POLL_MS = 3_000;
/** With nothing connected there is only the chance that another window adds one. */
const IDLE_POLL_MS = 30_000;

let computers: readonly Computer[] = [];
let shared: SharedLeads = { shares: [], leads: [], leadChats: [] };
let revision = 0;
let shownAt = 0;
let timer: ReturnType<typeof setTimeout> | undefined;
let reading: Promise<void> | null = null;
const listeners = new Set<() => void>();

export function getComputers(): readonly Computer[] {
  return computers;
}

export function getSharedLeads(): SharedLeads {
  return shared;
}

export function findComputer(id: string): Computer | undefined {
  return computers.find(computer => computer.id === id);
}

function schedule(): void {
  clearTimeout(timer);
  if (!listeners.size || document.visibilityState !== 'visible') return;
  timer = setTimeout(() => void refreshComputers(), computers.length || shared.shares.length || shared.leads.length || shared.leadChats.length ? POLL_MS : IDLE_POLL_MS);
}

export function refreshComputers(): Promise<void> {
  reading ??= (async () => {
    try {
      if (!hasHostSessionToken()) {
        const { leads, leadChats } = await call<Pick<SharedLeads, 'leads' | 'leadChats'>>('/leads', 'GET', undefined, 10_000);
        if (JSON.stringify([leads, leadChats]) === JSON.stringify([shared.leads, shared.leadChats])) return;
        shared = { shares: [], leads, leadChats };
        for (const listener of [...listeners]) listener();
        return;
      }
      const list = await call<{ revision: number; computers: Computer[] } & Partial<SharedLeads>>('', 'GET', undefined, 10_000);
      // “updated 5 min ago” ages while nothing else changes.
      const aged = computers.some(computer => computer.state === 'offline') && Date.now() - shownAt >= 60_000;
      if (list.revision === revision && !aged) return;
      revision = list.revision;
      computers = list.computers;
      shared = { shares: list.shares ?? [], leads: list.leads ?? [], leadChats: list.leadChats ?? [] };
      shownAt = Date.now();
      for (const listener of [...listeners]) listener();
    } catch { /* This computer's own server is restarting; the next read catches up. */ }
  })().finally(() => { reading = null; schedule(); });
  return reading;
}

function onVisibility(): void {
  if (document.visibilityState === 'visible') void refreshComputers();
  else clearTimeout(timer);
}

/** Follow the list while the page is visible. Only this computer's own pages have one. */
export function subscribeComputers(listener: () => void): () => void {
  return hasHostSessionToken() ? subscribeSharedLeads(listener) : () => {};
}

/** Like {@link subscribeComputers}, and other devices' pages hear where the Leads are. */
export function subscribeSharedLeads(listener: () => void): () => void {
  if (!listeners.size) document.addEventListener('visibilitychange', onVisibility);
  listeners.add(listener);
  void refreshComputers();
  return () => {
    listeners.delete(listener);
    if (listeners.size) return;
    clearTimeout(timer);
    document.removeEventListener('visibilitychange', onVisibility);
  };
}
