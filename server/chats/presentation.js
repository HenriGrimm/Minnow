import { validateModelSelection } from './contracts.js';
import { withFactoryActivity } from './factory-activity.js';

const active = new Set(['running', 'loading_model']);
const terminal = new Set(['completed', 'failed', 'stopped', 'settled', 'cancelled', 'recovery_required']);
const fields = ['name', 'groupId', 'pinnedAt', 'archivedAt', 'composerDraft', 'workspacePath', 'worktreeRoot', 'worktreeEnabled', 'providerId', 'modelId', 'modeId',
  'updatedAt', 'lastMessageAt', 'sidebarActivityAt', 'messageCount', 'lastStats', 'modelInfo', 'reasoningEffort',
  'agentConversation', 'agentTypeId', 'chatCommandVersion', 'explicitOrdinaryRoot', 'profileReference', 'todos', 'todosUpdatedAt',
  'gitBranch', 'chatWorktreeManaged', 'worktreeSetupRequired', 'workspacePreparation', 'lead', 'startedByLead', 'leadElsewhere', 'movedTo', 'linked'];
const summaryFields = ['name', 'workspacePath', 'worktreeRoot', 'modelId', 'providerId', 'modeId', 'messageCount',
  'lastMessageAt', 'sidebarActivityAt', 'updatedAt', 'agentConversation', 'agentTypeId', 'chatCommandVersion', 'explicitOrdinaryRoot', 'agentExecution',
  'agentPendingCommand', 'agentRequestSummary', 'agentActivityCursor', 'agentPresentationRevision', 'agentTitleCandidate', 'unread', 'turnError',
  'worktreeEnabled', 'workspacePreparation', 'worktreeSetupRequired', 'gitBranch', 'chatWorktreeManaged', 'lead', 'startedByLead', 'leadElsewhere', 'movedTo', 'linked'];

/** Which app a chat also lives in. How the two are kept in step stays on the server. */
const readField = (chat, name) => name === 'linked' ? chat.linked && !chat.lead ? { source: chat.linked.source, name: chat.linked.name } : null : chat[name] ?? null;

/** Bounded view state only. SQLite remains the transcript and command authority. */
export function createChatPresentation({ repository, needsManualRecovery, now = Date.now, flushMs = 40 } = {}) {
  const live = new Map(), viewers = new Set(), timers = new Map(), externalRequests = new Map();
  let sequence = 0;
  function activity(chatId) {
    const projection = repository.getActivity(chatId);
    const execution = projection.agentExecution;
    if (execution?.status === 'recovery_required' && needsManualRecovery?.(chatId, execution.executionId)) {
      return { ...projection, agentExecution: { ...execution, needsManualRecovery: true } };
    }
    return projection;
  }
  function notice(chatId) {
    const chat = repository.getChat(chatId), execution = chat.agentExecution, requests = chat.agentRequestSummary;
    if (execution?.status === 'recovery_required' && needsManualRecovery?.(chatId, execution.executionId)) execution.needsManualRecovery = true;
    return { kind: 'chat-changed', chatId, sequence: ++sequence, at: now(),
      execution: execution ? { executionId: execution.executionId, status: execution.status } : null, requests,
      fields: { ...Object.fromEntries(summaryFields.map(name => [name, readField(chat, name)])), agentTaskAttention: repository.getTaskAttention(chatId),
        ...(chat.historyRewrite ? { historyRewriteRevision: chat.historyRewrite.revision } : {}) },
    };
  }
  function frame(chatId, { history = true, metadata = true } = {}) {
    const projection = activity(chatId), execution = projection.agentExecution;
    const state = live.get(chatId);
    const running = active.has(execution?.status);
    const result = { chatId, hostId: 'minnow-server', sequence: ++sequence, epoch: execution?.executionId ?? 'idle',
      running, live: running && state?.executionId === execution?.executionId && state.roundOpen ? {
        lastDelta: state.text, lastThinking: state.thinking, toolCallCount: state.toolCount,
        phase: state.phase, currentTool: state.tool,
        ...(state.contextUsage && { contextUsage: state.contextUsage }),
        ...(state.promptProgress && !state.text && !state.thinking && !state.tool && { promptProgress: state.promptProgress }),
        ...(state.toolProgress && { toolProgress: state.toolProgress }),
        ...(state.phase === 'waiting_for_capacity' && state.capacity && { capacity: state.capacity }),
      } : null };
    if (running && state?.executionId === execution?.executionId && state.completedModelRounds) {
      result.completedModelRounds = state.completedModelRounds;
    }
    if (!metadata) return result;
    const chat = repository.getChat(chatId);
    const output = Object.fromEntries(fields.map(name => [name, readField(chat, name)]));
    const profile = repository.getLatestProfile(chatId)?.snapshot;
    const selection = validateModelSelection(profile?.modelSelection);
    output.agentModelSelection = selection.ok ? selection.value : null;
    if (selection.ok) {
      output.reasoningEffort = selection.value.options?.reasoningEffort ?? null;
      output.thinkingMode = selection.value.options?.thinkingMode ?? null;
    }
    const ceiling = profile?.policy;
    output.agentAuthority = ceiling ? {
      modeId: ceiling.modeId, filesystemAccess: ceiling.filesystemAccess, fileWriteScope: ceiling.fileWriteScope,
      shellSandboxMode: ceiling.shellSandboxMode, toolPermissions: { ...ceiling.toolPermissions },
    } : null;
    const pending = repository.listCommands({ chatId, states: ['accepted', 'queued', 'waiting_for_host'], limit: 1000 })
      .filter(row => row.effectiveCommand.kind === 'send' || row.effectiveCommand.kind === 'steer');
    output.pendingMessageQueue = pending.map((row, index) => ({ id: row.commandId, text: row.effectiveCommand.message,
      createdAt: row.createdAt, commandRevision: row.revision, modelSelection: row.effectiveCommand.modelSelection,
      kind: row.effectiveCommand.kind, held: row.held, provenance: row.effectiveCommand.provenance,
      // Only the leading input can be presented as a sending transcript row.
      ...(index === 0 || row.effectiveCommand.kind === 'steer' ? {
        ...(row.effectiveCommand.images?.length ? { images: row.effectiveCommand.images } : {}),
        ...(row.effectiveCommand.fluid?.length ? { fluid: row.effectiveCommand.fluid } : {}),
        ...(row.effectiveCommand.intent?.issue ? { issue: row.effectiveCommand.intent.issue } : {}),
        ...(row.effectiveCommand.intent?.codeMap ? { codeMap: row.effectiveCommand.intent.codeMap } : {}),
        ...(row.effectiveCommand.intent?.suppressUserEcho ? { hiddenFromTranscript: true } : {}),
      } : {}),
    }));
    output.pendingSteerMessage = null;
    Object.assign(output, projection);
    output.agentRequests = repository.listRequestPresentation(chatId, { limit: 32, recentLimit: 0 }).requests;
    output.agentTaskAttention = repository.getTaskAttention(chatId);
    result.fields = output;
    if (history) {
      output.historyDigest = chat.historyDigest;
      output.historyLocked = repository.isHistoryLocked(chatId) || null;
      output.historyRewriteRevision = chat.historyRewrite?.revision ?? 0;
      const tail = repository.readTranscriptTail(chatId, 20);
      const length = chat.messageCount;
      result.history = { start: length - tail.length, length, messages: withFactoryActivity(repository.getDatabase(), chatId, tail) };
    }
    return result;
  }
  function publish(chatId, withHistory = true) {
    const projectId = repository.getChatProjectId(chatId);
    if (!projectId) return;
    const audiences = [...viewers].filter(viewer => viewer.projectId === projectId && (viewer.chatId === chatId || withHistory && !viewer.framesOnly));
    if (!audiences.length) return;
    const summary = withHistory ? notice(chatId) : null;
    let snapshot;
    for (const viewer of audiences) {
      try {
        if (viewer.chatId === chatId) { snapshot ??= frame(chatId, { history: withHistory, metadata: withHistory }); viewer.send({ kind: 'frame', frame: snapshot }); }
        else viewer.send(summary);
      } catch { viewers.delete(viewer); }
    }
  }
  function changed(chatId, withHistory = true) {
    const prior = timers.get(chatId);
    if (prior) { prior.history ||= withHistory; return; }
    const state = { history: withHistory };
    state.timer = setTimeout(() => { timers.delete(chatId); try { publish(chatId, state.history); } catch { /* Deletion is reconciled by session sync. */ } }, flushMs);
    state.timer.unref?.(); timers.set(chatId, state);
  }
  function externalRequestNotice(chatId) {
    const requests = repository.listRequests(chatId, 'pending').map(row => ({ requestId: row.requestId, kind: row.kind }));
    return { kind: 'chat-changed', chatId, sequence: ++sequence, at: now(), requests,
      fields: { agentRequestSummary: requests } };
  }
  return {
    frame, activity,
    changed,
    externalRequestChanged({ chatId, projectId }) {
      // A live renderer owns its history. An approval must not promote that
      // chat or send a server snapshot over the renderer's unfinished turn.
      if (repository.getChatProjectId(chatId)) { changed(chatId); return; }
      const message = externalRequestNotice(chatId);
      if (message.requests.length) externalRequests.set(chatId, projectId);
      else externalRequests.delete(chatId);
      for (const viewer of [...viewers]) if (viewer.projectId === projectId && !viewer.framesOnly) {
        try { viewer.send(message); } catch { viewers.delete(viewer); }
      }
    },
    onEvent({ chatId, executionId, event }) {
      // Payload-free diagnostics do not change the rendered conversation. A
      // timing span must not manufacture frames or trigger activity reads.
      if (event.type === 'runner_timing') return;
      let state = live.get(chatId);
      if (!state || state.executionId !== executionId) {
        if (activity(chatId)?.agentExecution?.executionId !== executionId) return;
        state = { executionId, text: '', thinking: '', phase: 'generating', tool: null, toolCount: 0,
          activeTools: new Map(), roundOpen: false, completedModelRounds: 0 };
        live.set(chatId, state);
      }
      if (event.type === 'round_start' || event.type === 'response_restart') {
        state.activeTools.clear();
        state.contextUsage = null;
        state.promptProgress = null;
        Object.assign(state, { text: '', thinking: '', phase: 'generating', tool: null, toolProgress: null, toolCount: 0, roundOpen: true });
      } else if (event.type === 'stream_meta' && (event.contextUsage || event.runtime?.prompt_progress)) {
        if (event.contextUsage) state.contextUsage = event.contextUsage;
        state.promptProgress = event.runtime?.prompt_progress ?? state.promptProgress;
      } else if (event.type === 'delta') state.text = event.text;
      else if (event.type === 'thinking') state.thinking = event.text;
      else if (event.type === 'phase') { state.phase = event.phase; state.capacity = event.phase === 'waiting_for_capacity' ? event.capacity ?? null : null; }
      else if (event.type === 'loading_model') state.phase = 'loading_model';
      else if (event.type === 'tool_call') {
        state.tool = event.name;
        state.toolCount++;
        state.toolProgress = { stage: 'pending' };
        state.activeTools.set(event.id, { name: event.name, progress: state.toolProgress });
      } else if (event.type === 'tool_streaming') {
        state.tool = event.name;
        state.toolProgress = { stage: 'preparing', argumentChars: event.argumentChars, fileName: event.fileName };
      } else if (event.type === 'tool_dispatch') {
        // Tools run only after the round's message is in the transcript. Live
        // prose or thinking kept past here repaints that message a second time.
        Object.assign(state, { text: '', thinking: '', phase: 'tools' });
        state.tool = event.name;
        state.toolProgress = { stage: 'running', startedAt: now(), ...(event.id ? { toolCallId: event.id } : {}) };
        state.activeTools.set(event.id, { name: event.name, progress: state.toolProgress });
      } else if (event.type === 'tool_result') {
        state.activeTools.delete(event.id);
        const remaining = [...state.activeTools.values()];
        const active = remaining.find(tool => tool.progress.stage === 'running') ?? remaining.at(-1);
        state.tool = active?.name ?? null;
        state.toolProgress = active?.progress ?? null;
      } else if (event.type === 'round_end') {
        state.activeTools.clear();
        // Short native rounds can open and close within one presentation frame.
        if (state.roundOpen && (event.text || event.reasoning || event.toolCallCount > 0)) state.completedModelRounds++;
        state.roundOpen = false;
        state.tool = null;
      }
      // Dispatch drops the live prose because the round's message is saved: send that
      // message with it, or viewers see neither until the tools finish. Results land
      // in the transcript one by one, so their rows can settle as they arrive.
      changed(chatId, ['round_end', 'round_start', 'tool_dispatch', 'tool_result', 'context_compaction'].includes(event.type));
    },
    onServiceEvent(event) {
      // Configuration changes placement/model controls, never transcript content.
      // Send a notice even to the mounted viewer so background receipts cannot
      // trigger a full transcript hydration in the shared frame observer.
      if (event.type === 'configuration') {
        const projectId = repository.getChatProjectId(event.chatId);
        const audiences = [...viewers].filter(viewer => viewer.projectId === projectId && !viewer.framesOnly);
        if (!audiences.length) return;
        const snapshot = frame(event.chatId, { history: false });
        const message = { kind: 'chat-changed', chatId: event.chatId, sequence: snapshot.sequence, fields: snapshot.fields };
        for (const viewer of audiences) {
          try { viewer.send(message); } catch { viewers.delete(viewer); }
        }
        return;
      }
      if (terminal.has(event.status) && event.executionId && live.get(event.chatId)?.executionId === event.executionId) live.delete(event.chatId);
      changed(event.chatId);
    },
    subscribe({ projectId, chatId, send, framesOnly = false }) {
      const viewer = { projectId, chatId, send, framesOnly }; viewers.add(viewer);
      try {
        if (chatId && repository.getChatProjectId(chatId) === projectId) send({ kind: 'frame', baseline: true, frame: frame(chatId) });
        if (framesOnly) return () => viewers.delete(viewer);
        for (const id of repository.listActiveChatIds({ projectId, limit: 100 })) {
          if (id !== chatId) send({ ...notice(id), baseline: true });
        }
        for (const [id, scopedProject] of externalRequests) if (scopedProject === projectId) send({ ...externalRequestNotice(id), baseline: true });
      } catch (error) { viewers.delete(viewer); throw error; }
      return () => viewers.delete(viewer);
    },
    dispose() { for (const state of timers.values()) clearTimeout(state.timer); timers.clear(); live.clear(); externalRequests.clear(); viewers.clear(); },
  };
}
