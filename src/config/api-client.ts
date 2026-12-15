/**
 * HTTP client for ~/.minnow config API (npm start only).
 */

import type {
  BugsState,
  Chat,
  ChatGroup,
  IssuesState,
  Message,
  SessionState,
  SessionSummariesState,
} from '../types';
import type { IssuesTaxonomy } from '../issues/taxonomy';
import type { SkillConfig } from '../skills/config';
import type { ToolConfig } from '../tools/tool-settings-types';
import type { SearchConfig } from './search-config';
import type { UserRulesSettings } from './user-rules';
import {
  defaultSessionState,
  defaultSkillConfig,
  defaultToolConfig,
  defaultUserRulesSettings,
} from './defaults';

const JSON_HEADERS = { 'Content-Type': 'application/json' };

/** Managed transcripts and run details belong to the server, never to a config save. */
export function managedChatPresentationForWire(chat: Chat): Chat | null {
  if (chat.chatCommandVersion !== 1 && !chat.agentConversation) return null;
  const presentation: Record<string, unknown> = { id: chat.id };
  for (const key of ['name', 'groupId', 'pinnedAt', 'archivedAt', 'composerDraft', 'updatedAt'] as const) {
    if (chat[key] !== undefined) presentation[key] = chat[key];
  }
  // Renderer-owned /goal state; null clears it because omitted fields mean preserve.
  presentation.activeGoal = chat.activeGoal ?? null;
  // Like an unloaded legacy history, the omitted canonical fields mean preserve.
  return presentation as unknown as Chat;
}

function sessionsWriteForWire<T extends { chats?: Chat[] }>(body: T): T {
  return body.chats ? { ...body, chats: body.chats.map(chat => managedChatPresentationForWire(chat) ?? chat) } : body;
}

// ── Transport ────────────────────────────────────────────────────────────────

/**
 * Fetch `keepalive` bodies are capped at 64 KiB by the Fetch spec (Chromium enforces).
 * Larger keepalive PUTs are often a silent no-op — prefer a small PATCH beacon below this.
 */
export const FETCH_KEEPALIVE_MAX_BYTES = 64 * 1024;

/** Prefer sendBeacon when the serialized sessions delta is under this size (margin under 64 KiB). */
export const SESSIONS_BEACON_MAX_BYTES = 60 * 1024;

/** Partial sessions write body for PATCH /api/config/sessions (and POST beacon alias). */
export interface SessionsPatchDelta {
  baseVersion: number;
  /** Store revision this delta was composed against; mismatch returns 409. */
  baseRevision?: number;
  /** Revisions of changed chats at the time this viewer loaded or last saved them. */
  chatBaseRevisions?: Record<string, number>;
  chatBasePresentationRevisions?: Record<string, number>;
  /** Atomically archive a competing saved version before applying an explicit edit. */
  recoverConflicts?: boolean;
  chats?: Chat[];
  deleteChatIds?: string[];
  groups?: ChatGroup[];
  deleteGroupIds?: string[];
  scalars?: Record<string, unknown>;
}

/** Shutdown transport chosen from serialized body size. */
export type SessionsShutdownTransport = 'beacon' | 'keepalive-put';

/** Pick beacon vs keepalive PUT from UTF-8 body length (unit-tested). */
export function chooseSessionsShutdownTransport(bodyByteLength: number): SessionsShutdownTransport {
  return bodyByteLength < SESSIONS_BEACON_MAX_BYTES ? 'beacon' : 'keepalive-put';
}

export interface ConfigStatusResponse {
  ok: boolean;
  storage: string;
  migrated: boolean;
  schemaVersion: number;
}

export interface MigrateBody {
  localStorage?: {
    sessions?: string;
    tools?: string;
    systemPrompt?: string;
  };
  clearLocalStorage?: boolean;
}

export interface MigrateResponse {
  ok: boolean;
  migrated?: boolean;
  skipped?: boolean;
  written?: string[];
  warnings?: string[];
}

async function parseJsonResponse<T>(res: Response): Promise<T> {
  if (!res.ok) {
    const errBody = await res.json().catch(() => ({}));
    const message =
      errBody && typeof errBody === 'object' && 'error' in errBody
        ? String((errBody as { error: unknown }).error)
        : res.statusText;
    throw new Error(message || `Config API ${res.status}`);
  }
  return res.json() as Promise<T>;
}

// ── Sessions ─────────────────────────────────────────────────────────────────

/** GET /api/config/status */
export async function fetchConfigStatus(): Promise<ConfigStatusResponse> {
  const res = await fetch('/api/config/status', { cache: 'no-store' });
  return parseJsonResponse<ConfigStatusResponse>(res);
}

/** GET /api/config/sessions */
export async function getSessions(): Promise<SessionState & { revision?: number; chatRevisions?: Record<string, number>; chatPresentationRevisions?: Record<string, number> }> {
  const res = await fetch('/api/config/sessions', { cache: 'no-store' });
  return parseJsonResponse<SessionState & { revision?: number; chatRevisions?: Record<string, number>; chatPresentationRevisions?: Record<string, number> }>(res);
}

/**
 * GET /api/config/bugs — read-only migration source for Issues (MIN-261).
 * Leftover bugs/state.json is left on disk after migration.
 */
/**
 * GET /api/config/sessions/summaries?workspace=… — chats omit `history` (Phase C.1).
 * `sinceRevision` asks for only what changed after that store revision.
 */
export async function getSessionSummaries(
  workspace?: string,
  signal?: AbortSignal,
  sinceRevision?: number,
): Promise<SessionSummariesState> {
  const params = new URLSearchParams({ view: 'compact' });
  if (workspace != null && workspace !== '') {
    params.set('workspace', workspace);
  }
  if (sinceRevision != null) params.set('sinceRevision', String(sinceRevision));
  const qs = params.toString();
  const res = await fetch(`/api/config/sessions/summaries${qs ? `?${qs}` : ''}`, {
    cache: 'no-store',
    signal,
  });
  return parseJsonResponse<SessionSummariesState>(res);
}

/**
 * GET /api/config/sessions/history/:chatId — full message list for one chat.
 * Callers that compute absolute history indices must omit offset/limit.
 */
export async function getChatHistory(
  chatId: string,
  opts?: { offset?: number; limit?: number; signal?: AbortSignal },
): Promise<Message[]> {
  const params = new URLSearchParams();
  if (opts?.offset != null) params.set('offset', String(opts.offset));
  if (opts?.limit != null) params.set('limit', String(opts.limit));
  const qs = params.toString();
  const path = `/api/config/sessions/history/${encodeURIComponent(chatId)}${qs ? `?${qs}` : ''}`;
  const res = await fetch(path, { cache: 'no-store', signal: opts?.signal });
  const body = await parseJsonResponse<{ chatId: string; history: Message[] }>(res);
  return Array.isArray(body.history) ? body.history : [];
}

/**
 * What session summaries leave out of a chat: full runs (summaries carry stubs
 * without `outputMessages`/`snapshot`), sub-agent runs, terminal history,
 * injected context, runner timings, and the full token ledger.
 */
export type ChatDetail = Pick<Chat, 'injectedContext' | 'runnerTiming' | 'tokenLedger' | 'historyDigest' | 'historyRewriteRevision'> & {
  runs: NonNullable<Chat['runs']>;
  subAgentRuns: NonNullable<Chat['subAgentRuns']>;
  terminalHistory: NonNullable<Chat['terminalHistory']>;
};

export async function getSessionTokenLedgers(chatId?: string): Promise<Record<string, NonNullable<Chat['tokenLedger']>>> {
  const path = '/api/config/sessions/usage' + (chatId ? `?chatId=${encodeURIComponent(chatId)}` : '');
  const response = await fetch(path, { cache: 'no-store' });
  const { ledgers } = await parseJsonResponse<{ ledgers: Record<string, NonNullable<Chat['tokenLedger']>> }>(response);
  return ledgers;
}

/** GET /api/config/sessions/history/:chatId?detail=1 — the whole transcript plus {@link ChatDetail}. */
export async function getChatTranscript(
  chatId: string,
  opts?: { signal?: AbortSignal },
): Promise<{ history: Message[]; detail: ChatDetail | null }> {
  const path = `/api/config/sessions/history/${encodeURIComponent(chatId)}?detail=1`;
  const res = await fetch(path, { cache: 'no-store', signal: opts?.signal });
  const body = await parseJsonResponse<{ chatId: string; history: Message[]; detail?: ChatDetail }>(res);
  return {
    history: Array.isArray(body.history) ? body.history : [],
    detail: body.detail && typeof body.detail === 'object' ? body.detail : null,
  };
}

/** One hit from GET /api/config/sessions/search (FTS5 / JSON fallback). */
export interface SessionSearchHit {
  chatId: string;
  name: string;
  workspacePath: string;
  lastMessageAt?: number;
  score: number;
  matchedIn: 'title' | 'message';
  messageIndex?: number;
  role?: 'user' | 'assistant';
  snippet: string;
}

/**
 * GET /api/config/sessions/search?q= — server FTS over titles + message bodies (C.2).
 */
export async function searchSessions(
  query: string,
  opts?: { workspace?: string; limit?: number; match?: 'title' | 'message' },
): Promise<SessionSearchHit[]> {
  const params = new URLSearchParams();
  params.set('q', query);
  if (opts?.workspace != null && opts.workspace !== '') {
    params.set('workspace', opts.workspace);
  }
  if (opts?.limit != null) params.set('limit', String(opts.limit));
  if (opts?.match) params.set('match', opts.match);
  const res = await fetch(`/api/config/sessions/search?${params}`, { cache: 'no-store' });
  const body = await parseJsonResponse<{ results: SessionSearchHit[] }>(res);
  return Array.isArray(body.results) ? body.results : [];
}

// ── Issues ───────────────────────────────────────────────────────────────────

/** GET /api/config/bugs */
export async function getBugs(): Promise<BugsState> {
  const res = await fetch('/api/config/bugs', { cache: 'no-store' });
  return parseJsonResponse<BugsState>(res);
}

/**
 * GET /api/config/issues
 * Returns null when the issues file has never been written (triggers migration);
 * the server answers 200 with `null` then (older servers answered 404).
 */
export async function getIssues(): Promise<IssuesState | null> {
  const res = await fetch('/api/config/issues', { cache: 'no-store' });
  if (res.status === 404) return null;
  return parseJsonResponse<IssuesState | null>(res);
}

/**
 * Conditional GET /api/config/issues for pollers: `unchanged` when the server's ETag
 * still matches the one from the previous read, so nothing is downloaded or parsed.
 */
export async function getIssuesIfChanged(etag: string | null): Promise<
  { unchanged: true } | { unchanged: false; state: IssuesState | null; etag: string | null }
> {
  const res = await fetch('/api/config/issues', {
    cache: 'no-store',
    ...(etag ? { headers: { 'If-None-Match': etag } } : {}),
  });
  if (etag && res.status === 304) return { unchanged: true };
  if (res.status === 404) return { unchanged: false, state: null, etag: null };
  const state = await parseJsonResponse<IssuesState | null>(res);
  return { unchanged: false, state, etag: res.headers.get('ETag') };
}

/**
 * PUT /api/config/issues
 *
 * A failed write rejects with an Error whose `status` is the HTTP status, so
 * the caller can tell an oversized board (413) from a server that is down.
 */
export async function putIssues(state: IssuesState, base?: IssuesState | null): Promise<IssuesState> {
  const res = await fetch('/api/config/issues', {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify(base === undefined ? state : { state, base }),
  });
  try {
    return (await parseJsonResponse<{ ok: boolean; data: IssuesState }>(res)).data;
  } catch (error) {
    throw Object.assign(error instanceof Error ? error : new Error(String(error)), { status: res.status });
  }
}

/**
 * GET /api/config/issues-taxonomy
 * Returns null when the taxonomy file has never been written (client seeds defaults).
 */
export async function getIssuesTaxonomy(): Promise<IssuesTaxonomy | null> {
  const res = await fetch('/api/config/issues-taxonomy', { cache: 'no-store' });
  if (res.status === 404) return null;
  return parseJsonResponse<IssuesTaxonomy>(res);
}

/** PUT /api/config/issues-taxonomy */
export async function putIssuesTaxonomy(taxonomy: IssuesTaxonomy): Promise<void> {
  const res = await fetch('/api/config/issues-taxonomy', {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify(taxonomy),
  });
  await parseJsonResponse<{ ok: boolean }>(res);
}

/**
 * GET /api/config/reviews
 * Returns null when the reviews file has never been written.
 */
export async function getReviews(): Promise<{ reviews?: Record<string, unknown> } | null> {
  const res = await fetch('/api/config/reviews', { cache: 'no-store' });
  if (res.status === 404) return null;
  return parseJsonResponse<{ reviews?: Record<string, unknown> }>(res);
}

/** PUT /api/config/reviews */
export async function putReviews(state: unknown): Promise<void> {
  const res = await fetch('/api/config/reviews', {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify(state),
  });
  await parseJsonResponse<{ ok: boolean }>(res);
}

// ── Session writes ───────────────────────────────────────────────────────────

/** Raised when the server rejected a write because another window advanced the store. */
export class SessionsRevisionConflictError extends Error {
  readonly revision: number | undefined;
  readonly conflictingChatIds: string[];

  constructor(message: string, revision: number | undefined, conflictingChatIds: string[] = []) {
    super(message || 'Session state changed in another window');
    this.name = 'SessionsRevisionConflictError';
    this.revision = revision;
    this.conflictingChatIds = conflictingChatIds;
  }
}

async function parseSessionsWriteResponse(res: Response, onPresentationRevisions?: (revisions: Record<string, number>) => void): Promise<number | undefined> {
  if (res.status === 409) {
    const body = (await res.json().catch(() => ({}))) as {
      error?: unknown;
      revision?: unknown;
      conflictingChatIds?: unknown;
    };
    throw new SessionsRevisionConflictError(
      typeof body.error === 'string' ? body.error : '',
      typeof body.revision === 'number' ? body.revision : undefined,
      Array.isArray(body.conflictingChatIds)
        ? body.conflictingChatIds.filter((id): id is string => typeof id === 'string')
        : [],
    );
  }
  const body = await parseJsonResponse<{ ok: boolean; revision?: number; chatPresentationRevisions?: Record<string, number> }>(res);
  if (body.chatPresentationRevisions && typeof body.chatPresentationRevisions === 'object' && !Array.isArray(body.chatPresentationRevisions)) {
    const revisions = Object.fromEntries(Object.entries(body.chatPresentationRevisions).filter(([, value]) => Number.isSafeInteger(value) && value >= 0));
    onPresentationRevisions?.(revisions);
  }
  return typeof body.revision === 'number' ? body.revision : undefined;
}

/** Extra keys the sessions PUT carries alongside the state blob. */
export interface PutSessionsOptions {
  /** Chats to remove. Absence from `state.chats` never deletes anything. */
  deleteChatIds?: string[];
  deleteGroupIds?: string[];
  /**
   * Opt in to removing stored chats missing from this payload. Only safe for a
   * caller that provably holds the complete list — the client never sets it.
   */
  pruneMissingChats?: boolean;
  /** Revision this write was composed against; mismatch returns 409. */
  baseRevision?: number;
  chatBaseRevisions?: Record<string, number>;
  chatBasePresentationRevisions?: Record<string, number>;
  /** Receipt callback; never serialized into the write body. */
  onPresentationRevisions?: (revisions: Record<string, number>) => void;
}

/** How many times a write re-bases onto a newer revision before giving up. */
const SESSIONS_CONFLICT_RETRIES = 2;

/**
 * Send a sessions write, re-basing onto the server's revision on 409.
 *
 * `sessions.db` keeps one global revision counter, so two viewers saving
 * disjoint chats can collide. Retry those writes with the original per-chat
 * bases: the server rejects a chat whose own revision changed. A caller
 * without bases cannot safely rebase a whole-chat payload.
 *
 * The upsert-only rule in `writeWholeSessionState` and the `pruneMissingChats`
 * guard still stand behind this — do not relax either. They are what stopped the
 * 2026-08 history wipe, and a second concurrent writer is precisely the
 * condition they defend against.
 *
 * A lazy boot's whole-state describe carries chats the viewer never edited.
 * It passes `rebaseOnConflict: false`; the caller drops that describe after a
 * 409 and retains only genuine local edits.
 */
async function sendSessionsWrite(
  method: 'PUT' | 'PATCH',
  body: Record<string, unknown>,
  options: { rebaseOnConflict?: boolean; onPresentationRevisions?: (revisions: Record<string, number>) => void } = {},
): Promise<number | undefined> {
  const rebaseOnConflict = options.rebaseOnConflict !== false;
  // Snapshot once: conflict retries must not pick up nested edits made while awaiting
  // the receipt, or serialize the same legacy transcript again just to rebase a scalar.
  const { baseRevision: initialRevision, ...fields } = sessionsWriteForWire(body);
  const serializedFields = JSON.stringify(fields);
  const revisionPrefix = serializedFields.slice(0, -1) + (serializedFields.length > 2 ? ',' : '');
  let baseRevision = initialRevision;
  const changedChatIds = [
    ...(Array.isArray(body.chats) ? body.chats.map((chat) => (chat as Chat).id) : []),
    ...(Array.isArray(body.deleteChatIds) ? body.deleteChatIds as string[] : []),
  ];
  const bases = body.chatBaseRevisions as Record<string, unknown> | undefined;
  const hasChatBases = changedChatIds.every((id) =>
    typeof id === 'string' && Number.isSafeInteger(bases?.[id]) && Number(bases?.[id]) >= 0);
  for (let attempt = 0; ; attempt += 1) {
    const res = await fetch('/api/config/sessions', {
      method,
      headers: JSON_HEADERS,
      body: baseRevision === undefined ? serializedFields
        : `${revisionPrefix}"baseRevision":${JSON.stringify(baseRevision)}}`,
    });
    try {
      return await parseSessionsWriteResponse(res, options.onPresentationRevisions);
    } catch (err) {
      const rebased =
        rebaseOnConflict &&
        hasChatBases &&
        err instanceof SessionsRevisionConflictError &&
        err.conflictingChatIds.length === 0 &&
        attempt < SESSIONS_CONFLICT_RETRIES &&
        typeof err.revision === 'number' &&
        typeof baseRevision === 'number';
      if (!rebased) throw err;
      baseRevision = (err as SessionsRevisionConflictError).revision;
    }
  }
}

function assertNoConversationArchive(input: unknown): void {
  const data = input as { conversationArchive?: unknown; kind?: unknown } | null;
  if (data?.conversationArchive || data?.kind === 'minnow.conversation-archive') {
    throw new Error('Use importManagedChatArchive to import a versioned conversation archive');
  }
}

/** PUT /api/config/sessions — returns the server's new revision when it reports one. */
export async function putSessions(
  state: SessionState,
  options: PutSessionsOptions = {},
): Promise<number | undefined> {
  assertNoConversationArchive(state);
  const { onPresentationRevisions, ...wireOptions } = options;
  return sendSessionsWrite('PUT', { ...state, ...wireOptions }, { onPresentationRevisions });
}

/**
 * PATCH /api/config/sessions — partial upsert / explicit deletes.
 *
 * Pass `rebaseOnConflict: false` for a body that describes chats this client
 * does not own (the lazy-boot whole-state describe); the caller then drops the
 * describe on 409 rather than overwriting another window's edits.
 */
export async function patchSessions(
  delta: SessionsPatchDelta,
  options: { rebaseOnConflict?: boolean; onPresentationRevisions?: (revisions: Record<string, number>) => void } = {},
): Promise<number | undefined> {
  assertNoConversationArchive(delta);
  return sendSessionsWrite('PATCH', delta as unknown as Record<string, unknown>, options);
}

/**
 * Best-effort whole-blob session save during `pagehide` / abrupt shutdown.
 * `keepalive` lets the browser finish the request after the tab closes.
 *
 * Browsers cap keepalive bodies at {@link FETCH_KEEPALIVE_MAX_BYTES} (64 KiB) and
 * drop oversized ones silently. A full SessionState routinely exceeds that, so an
 * over-cap body is reported as not dispatched rather than pretended into success.
 *
 * @returns whether the request was actually handed to the browser.
 */
export function putSessionsKeepalive(
  state: SessionState,
  options: PutSessionsOptions = {},
): boolean {
  try {
    assertNoConversationArchive(state);
    const body = JSON.stringify(sessionsWriteForWire({ ...state, ...options }));
    if (utf8ByteLength(body) >= FETCH_KEEPALIVE_MAX_BYTES) {
      return false;
    }
    void fetch('/api/config/sessions', {
      method: 'PUT',
      headers: JSON_HEADERS,
      body,
      keepalive: true,
    }).catch(() => {
    });
    return true;
  } catch {
    return false;
  }
}

/** UTF-8 length, falling back to string length where TextEncoder is absent. */
function utf8ByteLength(text: string): number {
  return typeof TextEncoder !== 'undefined'
    ? new TextEncoder().encode(text).length
    : text.length;
}

/**
 * Queue a PATCH-shaped sessions delta via `navigator.sendBeacon` (POST alias).
 * sendBeacon cannot PATCH; the server accepts POST /api/config/sessions as PATCH.
 * @returns true when the browser accepted the beacon (best-effort success).
 */
export function sendSessionsPatchBeacon(delta: SessionsPatchDelta): boolean {
  try {
    if (typeof navigator === 'undefined' || typeof navigator.sendBeacon !== 'function') {
      return false;
    }
    const body = JSON.stringify(sessionsWriteForWire(delta));
    const blob = new Blob([body], { type: 'application/json' });
    return navigator.sendBeacon('/api/config/sessions', blob);
  } catch {
    return false;
  }
}

/**
 * Shutdown flush: beacon POST when the delta is small; otherwise keepalive whole-blob PUT.
 *
 * `clearedOk` reports what actually left the process. Reporting an unconfirmed
 * keepalive PUT as success let the client drop dirty markers for a write the
 * browser had silently discarded, so the edits were gone on the next boot.
 *
 * An oversized delta is split into per-chat beacons rather than collapsed into one
 * whole-blob PUT that would be over the cap anyway.
 *
 * @returns whether the dirty sets may be cleared.
 */
export function flushSessionsOnShutdown(
  delta: SessionsPatchDelta | null,
  fullState: SessionState,
  fullStateOptions: PutSessionsOptions = {},
): { transport: SessionsShutdownTransport; clearedOk: boolean } {
  if (delta) {
    delta = sessionsWriteForWire(delta);
    const byteLength = utf8ByteLength(JSON.stringify(delta));
    const transport = chooseSessionsShutdownTransport(byteLength);
    if (transport === 'beacon') {
      const queued = sendSessionsPatchBeacon(delta);
      if (queued) return { transport, clearedOk: true };
    } else if (splitSessionsPatchBeacons(delta)) {
      return { transport: 'beacon', clearedOk: true };
    }
  }
  const dispatched = putSessionsKeepalive(fullState, fullStateOptions);
  return { transport: 'keepalive-put', clearedOk: dispatched };
}

/**
 * Send an over-cap delta as one beacon per chat plus a tail beacon for everything
 * else. Each chat is independent, so a partial success still persists that chat.
 * @returns true when every piece was queued.
 */
function splitSessionsPatchBeacons(delta: SessionsPatchDelta): boolean {
  const chats = Array.isArray(delta.chats) ? delta.chats : [];
  const { chats: _chats, chatBaseRevisions: _bases, chatBasePresentationRevisions: _presentationBases, ...rest } = delta;
  void _chats;
  void _bases;
  void _presentationBases;

  let allQueued = true;
  for (const chat of chats) {
    const piece: SessionsPatchDelta = { baseVersion: delta.baseVersion, chats: [chat],
      recoverConflicts: delta.recoverConflicts,
      chatBaseRevisions: { [chat.id]: delta.chatBaseRevisions?.[chat.id] ?? 0 } };
    if (delta.chatBasePresentationRevisions?.[chat.id] !== undefined) piece.chatBasePresentationRevisions = { [chat.id]: delta.chatBasePresentationRevisions[chat.id] };
    if (utf8ByteLength(JSON.stringify(piece)) >= SESSIONS_BEACON_MAX_BYTES) {
      allQueued = false;
      continue;
    }
    if (!sendSessionsPatchBeacon(piece)) allQueued = false;
  }

  const hasTail =
    rest.deleteChatIds?.length ||
    rest.groups?.length ||
    rest.deleteGroupIds?.length ||
    rest.scalars;
  const tail: SessionsPatchDelta = {
    ...rest,
    chatBaseRevisions: Object.fromEntries((rest.deleteChatIds ?? [])
      .map((id) => [id, delta.chatBaseRevisions?.[id] ?? 0])),
  };
  if (hasTail && !sendSessionsPatchBeacon(tail)) {
    allQueued = false;
  }
  return allQueued;
}

// ── Other config ─────────────────────────────────────────────────────────────

/** GET /api/config/tools */
export async function getTools(): Promise<ToolConfig> {
  const res = await fetch('/api/config/tools', { cache: 'no-store' });
  return parseJsonResponse<ToolConfig>(res);
}

/** PATCH /api/config/tools with a JSON merge patch (only the fields that changed). */
export async function patchTools(patch: object): Promise<ToolConfig> {
  const res = await fetch('/api/config/tools', {
    method: 'PATCH',
    headers: JSON_HEADERS,
    body: JSON.stringify(patch),
  });
  return (await parseJsonResponse<{ ok: boolean; data: ToolConfig }>(res)).data;
}

/** PUT /api/config/tools */
export async function putTools(config: ToolConfig): Promise<void> {
  const res = await fetch('/api/config/tools', {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify(config),
  });
  await parseJsonResponse<{ ok: boolean }>(res);
}

/** GET /api/config/search */
export async function getSearch(): Promise<SearchConfig> {
  const res = await fetch('/api/config/search', { cache: 'no-store' });
  return parseJsonResponse<SearchConfig>(res);
}

/** PUT /api/config/search */
export async function putSearch(config: SearchConfig): Promise<SearchConfig> {
  const res = await fetch('/api/config/search', {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify(config),
  });
  const body = await parseJsonResponse<{ ok: boolean; data: SearchConfig }>(res);
  return body.data;
}

/** GET /api/config/research */
/** PUT /api/config/research */
/** GET /api/config/skills */
export async function getSkills(): Promise<SkillConfig> {
  const res = await fetch('/api/config/skills', { cache: 'no-store' });
  return parseJsonResponse<SkillConfig>(res);
}

/** PATCH /api/config/skills with a JSON merge patch (only the fields that changed). */
export async function patchSkills(patch: Partial<SkillConfig>): Promise<SkillConfig> {
  const res = await fetch('/api/config/skills', {
    method: 'PATCH',
    headers: JSON_HEADERS,
    body: JSON.stringify(patch),
  });
  return (await parseJsonResponse<{ ok: boolean; data: SkillConfig }>(res)).data;
}

/** PUT /api/config/skills */
export async function putSkills(config: SkillConfig): Promise<void> {
  const res = await fetch('/api/config/skills', {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify(config),
  });
  await parseJsonResponse<{ ok: boolean }>(res);
}

/** GET /api/config/rules */
export async function getRules(): Promise<UserRulesSettings> {
  const res = await fetch('/api/config/rules', { cache: 'no-store' });
  return parseJsonResponse<UserRulesSettings>(res);
}

/** GET /api/config/rules with the ETag a later save must match. */
export async function getRulesVersioned(): Promise<{ data: UserRulesSettings; etag: string | null }> {
  const res = await fetch('/api/config/rules', { cache: 'no-store' });
  const etag = res.headers.get('ETag');
  return { data: await parseJsonResponse<UserRulesSettings>(res), etag };
}

/** Rules changed on disk after they were loaded; `current` is what is there now. */
export class RulesConflictError extends Error {
  constructor(readonly current: UserRulesSettings, readonly etag: string | null) {
    super('Your rules were changed elsewhere since this page loaded them. Reload the page to see them, then make your change again.');
    this.name = 'RulesConflictError';
  }
}

/** PUT /api/config/rules only if they still match `etag`; 409 → {@link RulesConflictError}. */
export async function putRulesIfMatch(settings: UserRulesSettings, etag: string): Promise<{ data: UserRulesSettings; etag: string | null }> {
  const res = await fetch('/api/config/rules', {
    method: 'PUT',
    headers: { ...JSON_HEADERS, 'If-Match': etag },
    body: JSON.stringify(settings),
  });
  if (res.status === 409) {
    const body = await res.json().catch(() => ({})) as { data?: UserRulesSettings };
    throw new RulesConflictError(body.data ?? settings, res.headers.get('ETag'));
  }
  const nextEtag = res.headers.get('ETag');
  return { data: (await parseJsonResponse<{ ok: boolean; data: UserRulesSettings }>(res)).data, etag: nextEtag };
}

/** PUT /api/config/rules */
export async function putRules(settings: UserRulesSettings): Promise<void> {
  const res = await fetch('/api/config/rules', {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify(settings),
  });
  await parseJsonResponse<{ ok: boolean }>(res);
}

/** POST /api/config/migrate */
export async function postMigrate(body: MigrateBody): Promise<MigrateResponse> {
  const res = await fetch('/api/config/migrate', {
    method: 'POST',
    headers: JSON_HEADERS,
    body: JSON.stringify(body),
  });
  return parseJsonResponse<MigrateResponse>(res);
}

export {
  defaultSessionState,
  defaultSkillConfig,
  defaultToolConfig,
  defaultUserRulesSettings,
};
