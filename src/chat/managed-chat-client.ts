import type { InterruptedExecutionReview } from '../../server/chats/repository';
import { buildHistoryUserContent, persistableUserImages } from './build-api-messages';
import { decodeModelSelectKey } from '../lib/model-select-key';
import { randomUUID } from '../lib/random-id';
import { getViewWorkspacePath } from '../state/view-workspace';
import { sha256Hex } from '../lib/sha256-hex';
import { adoptManagedChatConfiguration, adoptManagedChatPresentation, applySharedChatFrame, canArmSkillGoal, findChatById, persistSessionsBeforeDeliveryAck, setActiveGoal, touchChat, scheduleSaveSessions } from '../state/sessions';
import { formatHistoryWithSkillTag } from '../skills/parse-slash';
import { resolveTurnSkill, normalizeCavemanUserText } from '../skills/pinned-skill';
import { getSkillCatalog, parseSkillInvocation } from '../skills/client';
import { isSkillEnabled } from '../skills/config';
import { CAVEMAN_SKILL_ID, isCavemanIntensity } from '../skills/caveman-client';
import { syncComposerPinnedSkillFromActiveChat } from '../ui/composer-pinned-skill';
import type { RemoteChatAction, RemoteChatCommand } from './remote-chat-client';
import { attachmentImageDataUrl } from '../attachments/attachment-image';
import { chatReadOnlyReason } from '../state/chat-relationships';
import { validateChatRequest, validateChatSendIntent, type ChatRequest } from '../../server/chats/contracts';
import { acceptFirstMessageSubmission } from './first-message-submission';
import { waitForModelReasoningDefaultsSave } from '../config/model-reasoning-defaults';
import { usesCliReasoningFavorite } from '../models/cursor-variants.mjs';

const pending = new Map<string, { fingerprint: string; id: string }>();
const pendingDeletes = new Map<string, string>();
const pendingAnswers = new Map<string, { fingerprint: string; id: string }>();
const pendingForks = new Map<string, { fingerprint: string; id: string; revision: number }>();
const CHAT_WRITE_HEADERS = { 'Content-Type': 'application/json', 'X-Minnow-Chat-Protocol': '1' };

export interface ManagedChatRequestPage { requests: ChatRequest[]; pendingCount: number; nextCursor: string | null; truncated: boolean; }
export async function readManagedChatRequestPage(chatId: string, options: { cursor?: string; signal?: AbortSignal } = {}): Promise<ManagedChatRequestPage> {
  const query = new URLSearchParams({ limit: '32', ...(options.cursor ? { pending_cursor: options.cursor } : {}) });
  const response = await fetch(`/api/chats/${encodeURIComponent(chatId)}/requests?${query}`, { cache: 'no-store', signal: options.signal });
  const body = await response.json();
  if (!response.ok) throw new Error(errorMessage(body));
  if (!Array.isArray(body.requests) || body.requests.length > 40 || !Number.isSafeInteger(body.pendingCount) || body.pendingCount < 0 ||
      (body.nextCursor !== null && (typeof body.nextCursor !== 'string' || !/^[A-Za-z0-9_-]{1,160}$/.test(body.nextCursor))) || typeof body.truncated !== 'boolean') throw new Error('This conversation returned an invalid request page.');
  const requests = body.requests.map((value: unknown) => {
    const parsed = validateChatRequest(value);
    if (!parsed.ok || parsed.value.chatId !== chatId) throw new Error('A request does not belong to this conversation.');
    return parsed.value;
  });
  return { requests, pendingCount: body.pendingCount, nextCursor: body.nextCursor, truncated: body.truncated };
}

export async function readInterruptedExecution(chatId: string): Promise<InterruptedExecutionReview> {
  const response = await fetch(`/api/chats/${encodeURIComponent(chatId)}/recovery`, { cache: 'no-store', signal: AbortSignal.timeout(8000) });
  const body = await response.json();
  if (!response.ok) throw new Error(errorMessage(body));
  return body;
}

export async function retireInterruptedExecution(chatId: string, review: InterruptedExecutionReview, clientRequestId: string): Promise<void> {
  const response = await fetch(`/api/chats/${encodeURIComponent(chatId)}/recovery`, { method: 'POST', headers: CHAT_WRITE_HEADERS,
    body: JSON.stringify({ executionId: review.executionId, revision: review.revision, clientRequestId }), signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(errorMessage(await response.json()));
}

/** Retry the same human answer identity after a lost acknowledgement. */
export async function respondManagedChatRequest(chatId: string, requestId: string, answer: unknown): Promise<ChatRequest> {
  const storageKey = `minnow.requestAnswer.${chatId}.${requestId}`;
  const digest = await fingerprint(answer);
  let prior = pendingAnswers.get(storageKey);
  if (!prior) { try { prior = JSON.parse(sessionStorage.getItem(storageKey) || 'null') ?? undefined; } catch {} }
  const id = prior?.fingerprint === digest && /^[A-Za-z0-9_-]{1,160}$/.test(prior.id) ? prior.id : randomUUID();
  const retained = { fingerprint: digest, id }; pendingAnswers.set(storageKey, retained);
  if (pendingAnswers.size > 256) pendingAnswers.delete(pendingAnswers.keys().next().value!);
  try { sessionStorage.setItem(storageKey, JSON.stringify(retained)); } catch {}
  let response: Response | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      response = await fetch(`/api/chats/${encodeURIComponent(chatId)}/requests/${encodeURIComponent(requestId)}/respond`, {
        method: 'POST', headers: CHAT_WRITE_HEADERS, body: JSON.stringify({ clientRequestId: id, answer }), signal: AbortSignal.timeout(10_000),
      }); break;
    } catch (error) { if (attempt) throw error; }
  }
  const body = await response!.json();
  if (!response!.ok) throw new Error(errorMessage(body));
  const parsed = validateChatRequest(body.request);
  if (!parsed.ok || parsed.value.requestId !== requestId || parsed.value.chatId !== chatId || parsed.value.state !== 'answered') throw new Error('The answer did not return its saved receipt.');
  pendingAnswers.delete(storageKey); try { sessionStorage.removeItem(storageKey); } catch {}
  window.dispatchEvent(new window.CustomEvent('minnow:managed-chat-change', { detail: { chatId, ...body } }));
  return parsed.value;
}
export interface ConversationDeleteReceipt {
  chatId: string; clientRequestId: string; disposition: 'deleted'; revision: number; retainedWorktree: boolean;
  replacementChat?: import('../types').Chat;
}

/** Keep a lost deletion acknowledgement retryable without unlinking local state. */
export async function deleteManagedConversation(chatId: string): Promise<ConversationDeleteReceipt> {
  const storageKey = `minnow.deleteConversation.${chatId}`;
  let clientRequestId = pendingDeletes.get(chatId);
  if (!clientRequestId) { try { clientRequestId = sessionStorage.getItem(storageKey) || undefined; } catch {} }
  if (clientRequestId && !/^[A-Za-z0-9_-]{1,160}$/.test(clientRequestId)) clientRequestId = undefined;
  clientRequestId ??= randomUUID(); pendingDeletes.set(chatId, clientRequestId);
  if (pendingDeletes.size > 256) pendingDeletes.delete(pendingDeletes.keys().next().value!);
  try { sessionStorage.setItem(storageKey, clientRequestId); } catch {}
  let response: Response | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      response = await fetch(`/api/chats/${encodeURIComponent(chatId)}`, { method: 'DELETE', headers: CHAT_WRITE_HEADERS,
        body: JSON.stringify({ clientRequestId }), signal: AbortSignal.timeout(10_000) });
      break;
    } catch (error) { if (attempt) throw error; }
  }
  const body = await response!.json();
  if (!response!.ok) throw new Error(errorMessage(body));
  const receipt = body.receipt as ConversationDeleteReceipt | undefined;
  if (receipt?.chatId !== chatId || receipt.clientRequestId !== clientRequestId || receipt.disposition !== 'deleted') throw new Error('The conversation did not return its deletion receipt.');
  pendingDeletes.delete(chatId); try { sessionStorage.removeItem(storageKey); } catch {}
  window.dispatchEvent(new window.CustomEvent('minnow:managed-chat-deleted', { detail: { chatId } }));
  return receipt;
}
export interface ManagedChatReceipt {
  commandId: string; chatId: string; state: string; revision: number; executionId?: string | null;
  held?: boolean; assistantFinal?: string; error?: { message?: string } | null;
}

export type ManagedHistoryAction = { action: 'delete' } | { action: 'replay'; currentModel?: true } | { action: 'edit'; message: string; text: string };

export async function rewriteManagedChatHistory(chatId: string, index: number, expectedHistoryDigest: string, action: ManagedHistoryAction): Promise<void> {
  const payload = { index, expectedHistoryDigest, ...action };
  const storageKey = `minnow.historyRewrite.${chatId}`;
  const digest = await fingerprint(payload);
  let saved: { fingerprint: string; id: string } | undefined;
  try { saved = JSON.parse(sessionStorage.getItem(storageKey) || 'null') ?? undefined; } catch {}
  const clientRequestId = saved?.fingerprint === digest && /^[A-Za-z0-9_-]{1,160}$/.test(saved.id) ? saved.id : randomUUID();
  try { sessionStorage.setItem(storageKey, JSON.stringify({ fingerprint: digest, id: clientRequestId })); } catch {}
  let response: Response | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      response = await fetch(`/api/chats/${encodeURIComponent(chatId)}/history`, { method: 'POST', headers: CHAT_WRITE_HEADERS,
        body: JSON.stringify({ ...payload, clientRequestId }), signal: AbortSignal.timeout(15_000) });
      break;
    } catch (error) { if (attempt) throw error; }
  }
  const body = await response!.json();
  const clear = () => {
    try { if (JSON.parse(sessionStorage.getItem(storageKey) || 'null')?.id === clientRequestId) sessionStorage.removeItem(storageKey); } catch {}
  };
  if (!response!.ok) { if (response!.status < 500) clear(); throw new Error(errorMessage(body)); }
  const { receipt, frame } = body;
  if (receipt?.chatId !== chatId || receipt.clientRequestId !== clientRequestId || receipt.action !== action.action ||
      receipt.index !== index || (action.action === 'delete' ? receipt.commandId !== null : !/^[A-Za-z0-9_-]{1,160}$/.test(receipt.commandId ?? '')) ||
      frame?.chatId !== chatId || frame.hostId !== 'minnow-server' || !frame.history) {
    throw new Error('The history change did not return its saved receipt. Retry to recover the receipt.');
  }
  clear();
  window.dispatchEvent(new window.CustomEvent('minnow:managed-chat-change', { detail: { chatId, frame } }));
}

/** Revision and receipt identity survive lost acknowledgements, including reload. */
export async function forkManagedChat(chatId: string, messageId: string, options: {
  message?: string; selection?: import('../../server/chats/contracts').ModelSelection;
} = {}): Promise<{ chatId: string; commandId: string }> {
  const storageKey = `minnow.managedFork.${chatId}.${messageId}`;
  const digest = await fingerprint({ messageId, ...options });
  let retained = pendingForks.get(storageKey);
  if (!retained) { try { retained = JSON.parse(sessionStorage.getItem(storageKey) || 'null') ?? undefined; } catch {} }
  if (retained?.fingerprint !== digest || !/^[A-Za-z0-9_-]{1,160}$/.test(retained.id) || !Number.isSafeInteger(retained.revision) || retained.revision < 0) {
    const response = await fetch(`/api/chats/${encodeURIComponent(chatId)}`, { cache: 'no-store', signal: AbortSignal.timeout(10_000) });
    const body = await response.json();
    if (!response.ok) throw new Error(errorMessage(body));
    if (body.chat?.id !== chatId || !Number.isSafeInteger(body.chat.revision) || body.chat.revision < 0) throw new Error('This server cannot revision-check a canonical fork. Update Minnow before retrying.');
    retained = { fingerprint: digest, id: randomUUID(), revision: body.chat.revision };
  }
  pendingForks.set(storageKey, retained);
  if (pendingForks.size > 256) pendingForks.delete(pendingForks.keys().next().value!);
  try { sessionStorage.setItem(storageKey, JSON.stringify(retained)); } catch {}
  const payload = { ...options, messageId, expectedRevision: retained.revision, clientRequestId: retained.id };
  let response: Response | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    try { response = await fetch(`/api/chats/${encodeURIComponent(chatId)}/fork`, { method: 'POST', headers: CHAT_WRITE_HEADERS,
      body: JSON.stringify(payload), signal: AbortSignal.timeout(10_000) }); break; }
    catch (error) { if (attempt) throw error; }
  }
  const clear = () => { pendingForks.delete(storageKey); try { sessionStorage.removeItem(storageKey); } catch {} };
  const body = await response!.json();
  if (!response!.ok) { if (response!.status < 500) clear(); throw new Error(errorMessage(body)); }
  const receipt = body.receipt;
  if (receipt?.sourceChatId !== chatId || receipt.sourceMessageId !== messageId ||
    !/^[A-Za-z0-9_-]{1,160}$/.test(receipt.chatId ?? '') || !/^[A-Za-z0-9_-]{1,160}$/.test(receipt.commandId ?? '')) {
    throw new Error('The fork acknowledgement is incomplete. Retry to recover its original receipt.');
  }
  clear();
  window.dispatchEvent(new window.CustomEvent('minnow:managed-chat-change', { detail: { chatId: receipt.chatId } }));
  return receipt;
}

/** "Compact now": fold older turns of an idle server chat into its summary. Returns the status line. */
export async function compactManagedChat(chatId: string): Promise<string> {
  const response = await fetch(`/api/chats/${encodeURIComponent(chatId)}/compact`, { method: 'POST', headers: CHAT_WRITE_HEADERS,
    body: JSON.stringify({ clientRequestId: randomUUID() }), signal: AbortSignal.timeout(15_000) });
  const body = await response.json();
  if (!response.ok) throw new Error(errorMessage(body));
  if (body.receipt?.chatId !== chatId) throw new Error('The compaction did not return its saved receipt.');
  window.dispatchEvent(new window.CustomEvent('minnow:managed-chat-change', { detail: { chatId, ...(body.frame ? { frame: body.frame } : {}) } }));
  return typeof body.receipt.status === 'string' && body.receipt.status ? body.receipt.status : 'Context compacted';
}

/** Acknowledge the exact visible activity; a later reply retains its unread state. */
export async function acknowledgeManagedChatActivity(chatId: string, cursor: import('../../server/chats/activity').ChatActivityCursor): Promise<import('../../server/chats/activity').ChatActivityProjection> {
  const response = await fetch(`/api/chats/${encodeURIComponent(chatId)}/ack`, { method: 'POST', headers: CHAT_WRITE_HEADERS,
    body: JSON.stringify(cursor), signal: AbortSignal.timeout(5000) });
  const body = await response.json();
  if (!response.ok || body.chatId !== chatId || !body.activity) throw new Error(errorMessage(body));
  return body.activity;
}

export async function stopLegacyConversationScope(chatId: string, ownerId: string): Promise<void> {
  const response = await fetch(`/api/chats/${encodeURIComponent(chatId)}/commands`, { method: 'POST', headers: CHAT_WRITE_HEADERS,
    body: JSON.stringify({ action: 'stop', scope: 'tree', expectedLegacyOwnerId: ownerId, clientRequestId: `stop-${ownerId}` }),
    signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error(errorMessage(await response.json()));
}

async function fingerprint(value: unknown): Promise<string> {
  // Paired phones on the home network run on plain HTTP, without SubtleCrypto.
  return sha256Hex(new TextEncoder().encode(JSON.stringify(value)));
}

function errorMessage(body: any): string {
  return typeof body?.error === 'string' ? body.error : body?.error?.message || 'The conversation could not accept this command.';
}

function pendingCommand(inputKey: string): { fingerprint: string; id: string } | undefined {
  const current = pending.get(inputKey);
  if (current) return current;
  try { return JSON.parse(sessionStorage.getItem(`minnow.managedCommand.${inputKey}`) || 'null') ?? undefined; } catch {}
}

/** Admission is the receipt; execution and observation continue independently. */
export async function sendManagedChatAction(chatId: string, action: RemoteChatAction, data: Omit<Partial<RemoteChatCommand>, 'scope'> & {
  scope?: 'turn' | 'agents' | 'tree'; recoverLeadSteer?: boolean;
} = {}): Promise<ManagedChatReceipt | undefined> {
  const chat = findChatById(chatId);
  if (!chat) throw new Error('This conversation is no longer available.');
  if ((action === 'send' || action === 'steer') && chatReadOnlyReason(chat)) throw new Error(chatReadOnlyReason(chat)!);
  let endpoint = `/api/chats/${encodeURIComponent(chatId)}/commands`;
  let method = 'POST';
  let scope = {};
  const payload: Record<string, unknown> = { action };
  const previousPin = chat.pinnedSkill;
  let skillGoal: { id: string; condition: string } | undefined;
  let directSkill: ReturnType<typeof resolveTurnSkill> | undefined;
  if (action === 'send' || action === 'steer') {
    const attachments = data.attachments ?? [];
    payload.text = buildHistoryUserContent(data.text ?? '', attachments);
    const images = persistableUserImages(attachments);
    if (images.length !== attachments.filter(attachment => Boolean(attachmentImageDataUrl(attachment))).length) {
      throw new Error('Attached images exceed this conversation\'s saved image limit. Remove an image and retry.');
    }
    if (images.length) payload.images = images;
    // Fluid clips: the server appends each `[recording: …]` placeholder itself.
    if (data.fluid?.length) payload.fluid = data.fluid.map(({ clipId, storyboard }) => ({ clipId, storyboard }));
    // A lost acknowledgement can outlive the execution. Retry the identical
    // steer under its original key rather than admitting a second, idle send.
    if (action === 'send' && chat.lead && data.recoverLeadSteer && !data.mode) {
      const previous = pendingCommand(`${chatId}:steer:`);
      if (previous && previous.fingerprint === await fingerprint({ ...payload, action: 'steer' })) {
        action = 'steer';
        payload.action = action;
        data = { ...data, id: previous.id };
      }
    }
    if (action === 'send') {
      if (usesCliReasoningFavorite(chat.providerId)) await waitForModelReasoningDefaultsSave();
      let selectedIntent = data.intent;
      if (!selectedIntent) {
        const slash = await parseSkillInvocation(data.text ?? '');
        if (slash.skillId && !isSkillEnabled(slash.skillId)) throw new Error(`Skill "${slash.skillId}" is disabled in Settings`);
        directSkill = resolveTurnSkill({ slashSkillId: slash.skillId, userText: slash.userText, pinned: chat.pinnedSkill, isSkillEnabled });
        const userText = normalizeCavemanUserText(directSkill.skillId, slash.skillId, slash.userText);
        const intensity = directSkill.skillId === CAVEMAN_SKILL_ID ? directSkill.nextPinned?.intensity : undefined;
        selectedIntent = { version: 1, skill: directSkill.skillId ? { id: directSkill.skillId, source: directSkill.fromPin ? 'pinned' : 'slash', input: userText,
          ...(isCavemanIntensity(intensity) ? { intensity } : {}) } : null };
        payload.text = buildHistoryUserContent(directSkill.skillId ? formatHistoryWithSkillTag(userText, directSkill.skillId) : userText, attachments);
      }
      if (selectedIntent.skill?.source === 'slash' && canArmSkillGoal(chat)) {
        const skillId = selectedIntent.skill.id;
        const condition = getSkillCatalog().find(skill => skill.id === skillId)?.goal;
        if (condition) skillGoal = { id: skillId, condition };
      }
      const intent = validateChatSendIntent({ ...selectedIntent, version: 1, ...(skillGoal ? { goalDriven: true } : {}),
        ...(attachments.length ? { attachments: attachments.map(({ id, name, kind, size, mimeType, workspacePath, chatId, lineStart, lineEnd }) =>
          ({ id, name, kind, size, mimeType, workspacePath, chatId, lineStart, lineEnd })) } : {}) });
      if (!intent.ok) throw new Error(intent.error.message);
      // Preparation reads the saved achievement, not the renderer's debounced copy.
      if (chat.activeGoal?.achieved && !intent.value.goalDriven && !intent.value.suppressUserEcho) {
        if (!await persistSessionsBeforeDeliveryAck(chatId)) throw new Error('Could not save the completed goal before sending. Your draft is kept.');
        if (findChatById(chatId) !== chat) throw new Error('The conversation changed while preparing to send. Retry from its current view.');
      }
      payload.intent = intent.value;
      if (data.mode) payload.mode = data.mode;
    }
  } else if (action === 'configure') {
    endpoint = `/api/chats/${encodeURIComponent(chatId)}/configuration`;
    method = 'PATCH';
    const patch = data.patch ?? {};
    if (typeof patch.archived === 'boolean' && Object.keys(patch).length === 1 && getViewWorkspacePath()) {
      scope = (await import('../ui/workspace-deck')).archiveRequestScope(chat);
    }
    if (patch.modelSelection) {
      payload.selection = patch.modelSelection;
    } else if (patch.modelSelectValue) {
      const selected = decodeModelSelectKey(patch.modelSelectValue);
      if (!selected) throw new Error('Select a model with its provider.');
      payload.selection = { ...selected, options: {} };
    }
    for (const field of ['modeId', 'name', 'expectedName', 'pinned', 'archived'] as const) if (patch[field] !== undefined) payload[field] = patch[field];
    payload.expectedProfileVersion = chat.profileReference?.profileVersion ?? 0;
  } else if (action === 'cancel-steer') {
    throw new Error('Remove an individual pending correction from the queue.');
  } else if (action === 'stop') {
    payload.scope = data.scope ?? 'tree';
    if (data.scope === undefined && chat.agentExecution && !['completed', 'failed', 'stopped', 'recovery_required'].includes(chat.agentExecution.status)) {
      payload.executionId = chat.agentExecution.executionId;
    }
    if (data.executionId) payload.executionId = data.executionId;
  } else {
    const item = chat.pendingMessageQueue?.find(row => row.id === data.itemId);
    if (!item || item.commandRevision === undefined) throw new Error('This queued message has changed. Refresh the conversation and retry.');
    payload.itemId = item.id;
    payload.expectedRevision = item.commandRevision;
    if (action === 'edit') payload.text = data.text ?? '';
  }
  const inputKey = `${chatId}:${action}:${data.itemId ?? ''}`;
  const storageKey = `minnow.managedCommand.${inputKey}`;
  const digest = await fingerprint(payload);
  const prior = pendingCommand(inputKey);
  const id = data.id ?? (prior?.fingerprint === digest ? prior.id : undefined) ?? randomUUID();
  pending.set(inputKey, { fingerprint: digest, id });
  if (pending.size > 256) pending.delete(pending.keys().next().value!);
  try { sessionStorage.setItem(storageKey, JSON.stringify({ fingerprint: digest, id })); } catch {}
  const clearReceipt = () => {
    if (pending.get(inputKey)?.id === id) pending.delete(inputKey);
    try {
      if (JSON.parse(sessionStorage.getItem(storageKey) || 'null')?.id === id) sessionStorage.removeItem(storageKey);
    } catch {}
  };
  let response: Response | undefined;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      response = await fetch(endpoint, { ...scope, method, headers: CHAT_WRITE_HEADERS,
        body: JSON.stringify({ ...payload, clientRequestId: id }), signal: AbortSignal.timeout(10_000) });
      break;
    } catch (error) { if (attempt) throw error; }
  }
  const body = await response!.json();
  if (!response!.ok) {
    // A definite rejection permits a new request; a lost receipt retains the
    // same key and exact input for the next retry, including image bytes.
    if (response!.status < 500) {
      clearReceipt();
    }
    throw new Error(errorMessage(body));
  }
  if ((action === 'send' || action === 'steer') && (body.receipt?.chatId !== chatId ||
      !/^[A-Za-z0-9_-]{1,160}$/.test(body.receipt?.commandId ?? '') || !Number.isSafeInteger(body.receipt?.revision) ||
      !['accepted', 'queued', 'waiting_for_host', 'running', 'settled', 'failed', 'cancelled'].includes(body.receipt?.state))) {
    throw new Error('The admission acknowledgement is incomplete. Your draft is kept; retry to recover its original receipt.');
  }
  clearReceipt();
  // The first send of a new root made it a server chat; the configuration frame follows.
  if (action === 'send' && chat.chatCommandVersion !== 1) {
    applySharedChatFrame(chatId, { chatCommandVersion: 1 });
    adoptManagedChatPresentation(chatId, body.frame?.fields);
  }
  // A rejected send must not leave a goal that can start unrelated work.
  if (skillGoal && canArmSkillGoal(chat) && !['failed', 'cancelled'].includes(body.receipt.state)) {
    setActiveGoal(chat, skillGoal.condition, skillGoal.id);
    const execution = chat.agentExecution;
    if (execution && execution.commandId === body.receipt.commandId) {
      // The host may have published the running or completed frame before admission returned.
      const snapshot = { executionId: execution.executionId, status: execution.status };
      void import('./goal/evaluate').then(({ noteManagedGoalExecution, maybeContinueGoalAfterTurn }) => {
        if (snapshot.status === 'completed') return maybeContinueGoalAfterTurn(chat);
        noteManagedGoalExecution(chat, snapshot);
      }).catch(() => {});
    }
  }
  if (action === 'send') acceptFirstMessageSubmission(chat, data.composerSubmissionId, body.receipt.commandId, body.receipt.state);
  if (directSkill && chat.pinnedSkill === previousPin && directSkill.nextPinned !== (previousPin ?? null)) {
    chat.pinnedSkill = directSkill.nextPinned;
    touchChat(chat);
    scheduleSaveSessions();
    syncComposerPinnedSkillFromActiveChat();
  }
  if (action === 'configure') {
    const patch = data.patch ?? {};
    adoptManagedChatConfiguration(chatId, [
      ...(patch.name !== undefined ? ['name' as const] : []),
      ...(patch.pinned !== undefined ? ['pinnedAt' as const] : []),
      ...(patch.archived !== undefined ? ['archivedAt' as const] : []),
    ], body.frame?.fields);
  }
  const detail = action === 'configure'
    ? { chatId, fields: body.frame?.fields, receipt: body.receipt }
    : { chatId, ...body };
  window.dispatchEvent(new window.CustomEvent('minnow:managed-chat-change', { detail }));
  return body.receipt;
}

/** A conversation a caller waited on was stopped (by the user or a scope stop), not failed. */
export class ConversationStoppedError extends Error {
  readonly code = 'stopped';
  constructor(message = 'The conversation was stopped.') {
    super(message);
    this.name = 'ConversationStoppedError';
  }
}

/** True for a {@link ConversationStoppedError}, including one re-thrown across modules. */
export function isConversationStoppedError(error: unknown): boolean {
  return error instanceof ConversationStoppedError || (error as { code?: unknown } | null)?.code === 'stopped';
}

/** Programmatic callers that need completion wait on their own immutable receipt. */
export async function waitForManagedCommand(receipt: ManagedChatReceipt, signal?: AbortSignal): Promise<ManagedChatReceipt> {
  let current = receipt;
  const read = async (allowAbort = true) => {
    const deadline = AbortSignal.timeout(10_000);
    const response = await fetch(`/api/chat-commands/${encodeURIComponent(receipt.commandId)}`, { cache: 'no-store', signal: allowAbort && signal ? AbortSignal.any([signal, deadline]) : deadline });
    const body = await response.json();
    if (!response.ok || !body.receipt) throw new Error(errorMessage(body));
    return body.receipt as ManagedChatReceipt;
  };
  try {
    while (!['settled', 'failed', 'cancelled'].includes(current.state)) {
      signal?.throwIfAborted();
      if (current.held) throw new Error('This message is preserved in the queue after Stop. Resume it to continue.');
      await new Promise<void>((resolve, reject) => {
        const abort = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); reject(signal?.reason); };
        const timer = setTimeout(() => { signal?.removeEventListener('abort', abort); resolve(); }, 300);
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
      });
      current = await read();
    }
    if (current.state === 'cancelled') throw new ConversationStoppedError(current.error?.message || undefined);
    if (current.state !== 'settled') throw new Error(current.error?.message || 'The conversation failed.');
    return current;
  } catch (error) {
    if (signal?.aborted) {
      try {
        current = await read(false);
        if (!['settled', 'failed', 'cancelled'].includes(current.state)) {
          const control = current.executionId && current.state === 'running'
            ? { action: 'stop', scope: 'tree', executionId: current.executionId }
            : { action: 'remove', itemId: current.commandId, expectedRevision: current.revision };
          await fetch(`/api/chats/${encodeURIComponent(current.chatId)}/commands`, { method: 'POST', headers: CHAT_WRITE_HEADERS,
            body: JSON.stringify({ ...control, clientRequestId: randomUUID() }), signal: AbortSignal.timeout(5000) });
        }
      } catch { /* A lost cancellation receipt cannot justify stopping another execution. */ }
    }
    throw error;
  }
}
