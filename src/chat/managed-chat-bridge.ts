import { StreamEventSource } from '../api/stream-event-source';
import { getWorkspacePath, isCurrentWindowWorkspace, subscribeWorkspace } from '../state/workspace';
import { applySharedChatAttention, applySharedChatFrame, findChatById, getActiveChat, refreshSessionsFromServer, sessionState } from '../state/sessions';
import { hasUnsettledAgentWork } from '../state/chat-relationships';
import { setRemoteChatRunning, setRemoteChatTurns } from './remote-turn-state';
import { getEmbeddedManagedChatViews, getManagedChatView, notifyManagedChatMetadata, subscribeEmbeddedManagedChatView, subscribeManagedChatView } from './managed-chat-view';
import type { SharedChatFrame } from './shared-chat-protocol';

type PresentationSource = Pick<StreamEventSource, 'onopen' | 'onmessage' | 'close' | 'pauseUntil'>;

/** Project summaries plus full live output for mounted transcripts. */
export function startManagedChatBridge(observer: { receive(frame: SharedChatFrame, current?: () => boolean): Promise<void>; reconnect(chatId?: string): void; releaseManaged?(id: string): void }, onChange: (activeChanged: boolean) => void,
  options: { createSource?: (url: string) => PresentationSource } = {}): () => void {
  let source: PresentationSource | undefined, watched = '', disposed = false;
  let reconciliation: AbortController | undefined;
  let connection = new AbortController();
  let connectionVersion = 0;
  const awaitingBaseline = new Set<string>();
  const pending = new Map<string, Promise<void>>();
  const embedded = new Map<string, { source: PresentationSource; version: number }>();
  // The socket tunnel pulls on demand. Bound decoded work while hydration is
  // slow, leaving unrelated subscriptions and command receipts free to run.
  function channelBudget(channel: PresentationSource) {
    let count = 0, bytes = 0;
    const outstanding = new Set<Promise<void>>();
    return (chatId: string, characters: number) => {
      const work = pending.get(chatId);
      if (!work) return;
      const size = characters * 2;
      count++;
      bytes += size;
      outstanding.add(work);
      void work.then(() => { count--; bytes -= size; outstanding.delete(work); });
      if (count >= 128 || bytes >= 2 * 1024 * 1024) {
        channel.pauseUntil = Promise.all(outstanding).then(() => {});
      }
    };
  }
  // Managed token frames contain cumulative text. Only adjacent snapshots of
  // the same phase may replace a waiting snapshot. Metadata is always ordered.
  const queued = new Map<string, { frame: SharedChatFrame; current: () => boolean }>();
  function metadataChanged(chatId: string, baseline?: boolean): void {
    notifyManagedChatMetadata(chatId, { baseline });
    const chat = findChatById(chatId);
    if (chat?.agentTitleCandidate && chat.agentExecution?.status === 'completed') {
      void import('./titles/schedule').then(module => { if (!disposed) module.scheduleManagedChatTitleGeneration(chatId); }).catch(() => {});
    }
    if (chat?.agentExecution) {
      const execution = { executionId: chat.agentExecution.executionId, status: chat.agentExecution.status };
      void import('./managed-turn-effects').then(module => { if (!disposed) module.noteManagedTurnExecution(chat, execution); }).catch(() => {});
    }
    if (chat?.activeGoal && chat.agentExecution) {
      // Capture now: a later frame may change the execution before the import resolves.
      const execution = { executionId: chat.agentExecution.executionId, status: chat.agentExecution.status };
      void import('./goal/evaluate').then(module => { if (!disposed) module.noteManagedGoalExecution(chat, execution); }).catch(() => {});
    }
  }
  function canonicalFields(chatId: string, fields?: Record<string, unknown>): Record<string, unknown> | null | undefined {
    if (!fields || findChatById(chatId)?.chatCommandVersion !== 1 || !Object.hasOwn(fields, 'chatCommandVersion') || fields.chatCommandVersion === 1) return fields;
    // An old raw notice/receipt can arrive after local promotion. Ownership is
    // monotonic; rollback must never turn this view back into a transcript writer.
    return null;
  }
  const observeFrame = (frame: SharedChatFrame, baseline: boolean | undefined, isCurrent: () => boolean) => observer.receive(frame, isCurrent).then(() => { if (isCurrent() && frame.fields) metadataChanged(frame.chatId, baseline); }).catch(async () => {
    if (!isCurrent()) return;
    const signal = connection.signal;
    try {
      const response = await fetch(`/api/chats/${encodeURIComponent(frame.chatId)}`, { cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) });
      if (response.ok) {
        const raw = (await response.json()).frame;
        if (!isCurrent() || signal.aborted) return;
        const fields = raw && canonicalFields(raw.chatId, raw.fields);
        if (fields === null) return;
        const restored = raw && { ...raw, fields };
        await observer.receive(restored, isCurrent);
        if (isCurrent() && restored?.fields) metadataChanged(restored.chatId, true);
      }
    } catch { /* Reconnection hydrates the authoritative prefix. */ }
  });
  async function notice(message: any, baseline = false, isCurrent = () => !disposed): Promise<void> {
    if (!message.chatId) return;
    if (!findChatById(message.chatId) && message.fields?.chatCommandVersion !== 1) await refreshSessionsFromServer();
    if (!isCurrent()) return;
    const fields = canonicalFields(message.chatId, message.fields);
    if (fields === null) return;
    if (message.fields) {
      const attentionOnly = Object.keys(message.fields).every(key => key === 'agentRequestSummary');
      if (attentionOnly) applySharedChatAttention(message.chatId, message.fields);
      else {
        const isNewShell = !findChatById(message.chatId);
        // A notice can discover an empty rewritten chat. An already-loaded view
        // learns its new rewrite version only alongside authoritative history.
        const { historyRewriteRevision, ...summary } = fields ?? {};
        const chat = applySharedChatFrame(message.chatId, isNewShell ? { ...summary, historyRewriteRevision } : summary);
        if (chat && isNewShell) chat.historyLoaded = false;
      }
    }
    if (message.fields && Object.hasOwn(message.fields, 'agentExecution')) {
      setRemoteChatRunning(message.chatId, ['running', 'loading_model'].includes(message.fields.agentExecution?.status), 'managed');
    }
    if (message.fields) metadataChanged(message.chatId, baseline);
    onChange(getActiveChat()?.id === message.chatId);
  }
  // A full frame can be hydrating history when the chat becomes a background summary.
  function receive(message: { chatId?: string; fields?: Record<string, unknown>; frame?: SharedChatFrame; baseline?: boolean }, isCurrent = () => !disposed): void {
    const { frame, baseline } = message;
    const chatId = frame?.chatId ?? message.chatId;
    if (!chatId) return;
    if (Object.hasOwn(frame?.fields ?? message.fields ?? {}, 'agentExecution')) awaitingBaseline.delete(chatId);
    const replaceable = frame?.running && frame.live && !frame.fields && !frame.history && !frame.liveAppend && !baseline;
    const prior = queued.get(chatId);
    if (replaceable && prior?.current() && prior.frame.epoch === frame.epoch &&
        prior.frame.sequence < frame.sequence && prior.frame.live?.phase === frame.live?.phase &&
        prior.frame.live?.currentTool === frame.live?.currentTool && prior.frame.live?.toolCallCount === frame.live?.toolCallCount &&
        prior.frame.live?.toolProgress?.stage === frame.live?.toolProgress?.stage &&
        prior.frame.completedModelRounds === frame.completedModelRounds) {
      prior.frame = frame;
      return;
    }
    const slot = replaceable ? { frame, current: isCurrent } : undefined;
    if (slot) queued.set(chatId, slot);
    else queued.delete(chatId);
    const apply = async () => {
      if (queued.get(chatId) === slot) queued.delete(chatId);
      if (!isCurrent()) return;
      const frame = slot?.frame ?? message.frame;
      const fields = canonicalFields(chatId, frame?.fields ?? message.fields);
      if (fields === null) return;
      if (frame) await observeFrame({ ...frame, fields }, baseline, isCurrent);
      else await notice(message, baseline, isCurrent);
      // Admission or a project notice can promote the already-mounted chat.
      // Subscribe to its full output once the canonical shell has arrived.
      if (isCurrent()) connect();
    };
    const previous = pending.get(chatId);
    const work = (previous ? previous.then(apply) : apply()).catch(() => {});
    pending.set(chatId, work);
    void work.then(() => { if (pending.get(chatId) === work) pending.delete(chatId); });
  }
  // The project stream replays active chats. Reconcile children that may have finished offline.
  async function reconcileBackground(signal: AbortSignal): Promise<void> {
    for (const chatId of awaitingBaseline) {
      if (signal.aborted) return;
      try {
        const response = await fetch(`/api/chats/${encodeURIComponent(chatId)}?view=activity`, {
          cache: 'no-store', signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]),
        });
        if (response.ok) {
          const snapshot = await response.json();
          if (!signal.aborted && awaitingBaseline.delete(chatId)) receive({ ...snapshot, baseline: true }, () => !signal.aborted);
        }
      } catch { /* The next project connection retries any missed completion. */ }
    }
  }
  function connect(force = false): void {
    if (disposed) return;
    const mounted = getManagedChatView() || getActiveChat()?.id || '';
    // A new renderer chat may not exist on the server yet. Watching its id
    // would permanently close EventSource on 404 before its first send.
    // Project summaries and admission receipts upgrade this subscription.
    const candidate = findChatById(mounted)?.chatCommandVersion === 1 ? mounted : '';
    connectEmbedded(candidate, force);
    if (!force && source && watched === candidate) return;
    if (watched && watched !== candidate && !embedded.has(watched)) observer.releaseManaged?.(watched);
    watched = candidate; source?.close(); reconciliation?.abort(); connection.abort(); connection = new AbortController();
    const url = `/api/chats/events${watched ? `?chatId=${encodeURIComponent(watched)}` : ''}`;
    source = options.createSource?.(url) ?? new StreamEventSource(url);
    const connected = source;
    const account = channelBudget(connected);
    source.onopen = () => {
      if (disposed || source !== connected) return;
      connectionVersion++; connection.abort(); connection = new AbortController();
      reconciliation?.abort(); reconciliation = new AbortController();
      awaitingBaseline.clear();
      for (const chat of sessionState?.chats ?? []) {
        if (chat.id !== watched && chat.chatCommandVersion === 1 && isCurrentWindowWorkspace(chat.workspacePath ?? '') && hasUnsettledAgentWork(chat)) awaitingBaseline.add(chat.id);
      }
      observer.reconnect(watched);
      window.dispatchEvent(new window.CustomEvent('minnow:managed-chat-reconnected'));
    };
    source.onmessage = event => {
      if (disposed || source !== connected) return;
      try {
        const message = JSON.parse(event.data);
        if (message.kind === 'baseline-end' && reconciliation) void reconcileBackground(reconciliation.signal);
        else if (message.kind === 'frame' || message.kind === 'chat-changed') {
          const version = connectionVersion;
          receive(message, () => !disposed && source === connected && version === connectionVersion);
          account(message.frame?.chatId ?? message.chatId, event.data.length);
        }
      } catch { /* A complete snapshot follows reconnect. */ }
    };
  }
  // Secondary surfaces (the Agents panel, side chats) watch their own chats
  // while the main thread stays mounted: one frames-only stream per claim.
  function connectEmbedded(primary: string, force = false): void {
    const wanted = new Set(getEmbeddedManagedChatViews().filter(id => id !== primary && findChatById(id)?.chatCommandVersion === 1));
    for (const [id, entry] of embedded) {
      if (!force && wanted.has(id)) continue;
      entry.source.close();
      embedded.delete(id);
      if (!wanted.has(id) && id !== primary) observer.releaseManaged?.(id);
    }
    for (const id of wanted) if (!embedded.has(id)) openEmbedded(id);
  }
  function openEmbedded(chatId: string): void {
    const url = `/api/chats/events?chatId=${encodeURIComponent(chatId)}&framesOnly=1`;
    const connected = options.createSource?.(url) ?? new StreamEventSource(url);
    const entry = { source: connected, version: 0 };
    embedded.set(chatId, entry);
    const account = channelBudget(connected);
    const live = () => !disposed && embedded.get(chatId) === entry;
    connected.onopen = () => {
      if (!live()) return;
      entry.version++;
      observer.reconnect(chatId);
    };
    connected.onmessage = event => {
      if (!live()) return;
      try {
        const message = JSON.parse(event.data);
        if (message.kind === 'frame' && message.frame?.chatId === chatId) {
          const version = entry.version;
          receive(message, () => live() && version === entry.version);
          account(chatId, event.data.length);
        }
      } catch { /* The next snapshot restores the transcript. */ }
    };
  }
  const accepted = (event: Event) => {
    const detail = (event as CustomEvent).detail;
    if (detail) receive(detail);
  };
  const stopRemote = (event: Event) => {
    const detail = (event as CustomEvent).detail;
    if (detail?.chatId) setRemoteChatRunning(detail.chatId, false, 'managed');
  };
  const unwatch = subscribeManagedChatView(() => connect());
  const unwatchEmbedded = subscribeEmbeddedManagedChatView(() => connect());
  let project = getWorkspacePath();
  const unworkspace = subscribeWorkspace(() => {
    // The stream covers one project, so nothing would ever clear a run left from
    // the last one, and the summary poll skips running chats. The new baseline
    // replays whatever is running here.
    if (getWorkspacePath() !== project) setRemoteChatTurns([], 'managed');
    project = getWorkspacePath();
    connect(true);
  });
  const reconnect = () => connect(true);
  window.addEventListener('minnow-host-reconnected', reconnect);
  window.addEventListener('minnow:managed-chat-change', accepted);
  window.addEventListener('minnow:managed-chat-deleted', stopRemote);
  connect();
  return () => {
    disposed = true; reconciliation?.abort(); connection.abort(); source?.close();
    for (const entry of embedded.values()) entry.source.close();
    embedded.clear(); unwatch(); unwatchEmbedded(); unworkspace();
    window.removeEventListener('minnow-host-reconnected', reconnect);
    window.removeEventListener('minnow:managed-chat-change', accepted);
    window.removeEventListener('minnow:managed-chat-deleted', stopRemote);
  };
}
