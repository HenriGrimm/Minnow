import { getSharedChatHost } from '../ui/shared-chat-host-state';
import { expertsPageOpen, streamingChatIds } from '../app-state';
import { getActiveChat } from '../state/sessions';
import { isChatAppForeground } from '../ui/chat-mount';
import { isMainColumnOverlaySuppressingChatDom } from '../ui/main-column-overlay';
import { isCodeMapChatOpenForChat } from '../ui/code-map/chat-state';
import { reportBackgroundError } from '../boot/report-background-error';
import { isChatRunningRemotely } from './remote-turn-state';
import { getForegroundAppId } from '../os/instances';
import { isRenderIdle } from '../boot/render-idle';

type ChatStreamEndListener = (chatId: string) => void;
const streamEndListeners = new Set<ChatStreamEndListener>();

/** Register for parent stream end (e.g. sub-agent completion flush). */
export function subscribeChatStreamEnd(listener: ChatStreamEndListener): () => void {
  streamEndListeners.add(listener);
  return () => {
    streamEndListeners.delete(listener);
  };
}

/** Pending activity chat ids coalesced into one listener pass per animation frame. */
const pendingStreamActivityChatIds = new Set<string>();
let streamActivityFlushHandle: number | null = null;

function dispatchStreamActivity(chatId: string): void {
  for (const fn of streamActivityListeners) {
    try {
      fn(chatId);
    } catch (err) {
      reportBackgroundError('stream-activity-listener', err);
    }
  }
}

function runStreamActivityFlush(): void {
  streamActivityFlushHandle = null;
  const chatIds = [...pendingStreamActivityChatIds];
  pendingStreamActivityChatIds.clear();
  for (const id of chatIds) {
    dispatchStreamActivity(id);
  }
}

function scheduleStreamActivityFlush(): void {
  if (streamActivityFlushHandle != null) return;
  if (typeof requestAnimationFrame === 'function') {
    streamActivityFlushHandle = requestAnimationFrame(runStreamActivityFlush);
    return;
  }
  streamActivityFlushHandle = -1;
  queueMicrotask(() => {
    streamActivityFlushHandle = null;
    runStreamActivityFlush();
  });
}

/** Flush coalesced activity immediately (must run before stream-end notifications). */
function flushPendingStreamActivity(): void {
  if (streamActivityFlushHandle != null) {
    if (streamActivityFlushHandle >= 0 && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(streamActivityFlushHandle);
    }
    streamActivityFlushHandle = null;
  }
  if (pendingStreamActivityChatIds.size === 0) return;
  runStreamActivityFlush();
}

/** Notify subscribers that a chat finished streaming (call before clearing streaming flags). */
export function notifyChatStreamEnded(chatId: string): void {
  if (!chatId) return;
  flushPendingStreamActivity();
  for (const fn of streamEndListeners) {
    try {
      fn(chatId);
    } catch (err) {
      reportBackgroundError('stream-end-listener', err);
    }
  }
  streamTextReaders.delete(chatId);
}

/** What a live turn has streamed so far in its current round. */
export interface ChatStreamText {
  lastDelta: string;
  lastThinking: string;
  toolCallCount: number;
  reasoningFormat?: 'summary';
  phase?: string;
  currentTool?: string | null;
  toolProgress?: { stage: 'preparing' | 'pending' | 'running'; argumentChars?: number; fileName?: string;
    /** Set while running: the call being executed and when the server dispatched it. */
    toolCallId?: string; startedAt?: number };
  /** Set while phase is `waiting_for_capacity`: every slot of a CLI provider is busy. */
  capacity?: { cli: string; limit: number | null; ahead: number };
  /** How far a llama.cpp server has read this round's prompt; absent once output starts. */
  promptProgress?: import('../types').LlamaPromptProgress;
  contextUsage?: import('../../server/runner/run-turn.js').RoundContextUsage;
  epoch?: string;
  completedModelRounds?: number;
}

const streamTextReaders = new Map<string, () => ChatStreamText | null>();

/** Expose a live turn's text to activity listeners; cleared when the chat's stream ends. */
export function registerChatStreamText(chatId: string, read: () => ChatStreamText | null): () => void {
  if (chatId) streamTextReaders.set(chatId, read);
  return () => {
    if (streamTextReaders.get(chatId) === read) streamTextReaders.delete(chatId);
  };
}

/** The live turn's text for a chat, or null when nothing is streaming there. */
export function readChatStreamText(chatId: string): ChatStreamText | null {
  return streamTextReaders.get(chatId)?.() ?? null;
}

type ChatStreamActivityListener = (chatId: string) => void;
const streamActivityListeners = new Set<ChatStreamActivityListener>();

/** Register for streaming deltas (prose, reasoning, tools) on any chat. */
export function subscribeChatStreamActivity(
  listener: ChatStreamActivityListener,
): () => void {
  streamActivityListeners.add(listener);
  return () => {
    streamActivityListeners.delete(listener);
  };
}

/** Notify subscribers that a chat received stream/progress activity. */
export function notifyChatStreamActivity(chatId: string): void {
  if (!chatId) return;
  if (streamActivityListeners.size === 0) return;
  pendingStreamActivityChatIds.add(chatId);
  scheduleStreamActivityFlush();
}

/** Reset coalescing state between unit tests. */
export function resetStreamActivityCoalesceForTests(): void {
  if (streamActivityFlushHandle != null && streamActivityFlushHandle >= 0) {
    if (typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(streamActivityFlushHandle);
    }
  }
  streamActivityFlushHandle = null;
  pendingStreamActivityChatIds.clear();
}

export function getStreamingChatId(): string | null {
  const active = getActiveChat();
  if (streamingChatIds.has(active.id)) return active.id;
  if (streamingChatIds.size === 1) return [...streamingChatIds][0]!;
  return null;
}

/** True when the given chat has an in-flight assistant turn. */
export function isChatStreaming(chatId: string): boolean {
  return streamingChatIds.has(chatId) || isChatRunningRemotely(chatId);
}

/** True when the active sidebar chat is the one currently streaming. */
export function isActiveChatStreaming(): boolean {
  return isChatStreaming(getActiveChat().id);
}

/** Concurrent streams are allowed — board cap handles orchestrate task limits. */
export function isBackgroundStreamBlockingSend(): boolean {
  return false;
}

/** Whether stream/tool DOM for this chat should mount in the active transcript (Code or Chat app). */
export function isStreamDomVisible(chatId: string): boolean {
  const active = getActiveChat();
  if (active.id !== chatId) return false;
  if (isRenderIdle()) return false;
  const shared = getSharedChatHost(chatId);
  if (shared) {
    const layer = shared.transcript.closest('[data-os-app]');
    return shared.transcript.isConnected && (!layer || layer.classList.contains('is-active'));
  }
  const foreground = getForegroundAppId();
  if (foreground != null && foreground !== 'code') return false;
  if (isCodeMapChatOpenForChat(chatId)) return true;
  if (isMainColumnOverlaySuppressingChatDom()) return false;
  if (active.kind === 'expert-lab' && expertsPageOpen) return false;
  if (isChatAppForeground()) return true;
  return true;
}
