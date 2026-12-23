import { copyFile, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { getMinnowHome } from '../../config/home.js';
import { appendChunk, markComplete, markError, markStreaming, noteGenerationCandidateChosen } from '../store.js';
import { generationTimeoutMessage } from '../timeouts.js';
import { admitAgentCli } from './admission.js';
import { admitAgentCliTurn } from './capacity-status.js';
import { buildAgentCliToolCatalog, createAgentCliBridge } from './bridge.js';
import { createJsonlDecoder } from './jsonl.js';
import { buildAgentCliPrompt } from './prompt.js';
import { createAgentCliTranslator, mapAgentCliUsage, mapClaudeRateLimit } from './translate.js';
import { normalizeClaudeRateLimitUsage } from '../../models/cli-usage-normalize.js';
import { parseAllowanceResetTime } from '../quota-error.js';
import { classifyAgentCliFailure, isAgentCliSignedOutMessage, safeAgentCliDiagnostic } from './errors.js';
import { prepareAgentCliInvocation } from './invocation.js';
import { spawnAgentCli } from './spawn.js';
import { beginAgentCliOutput, appendAgentCliOutput, endAgentCliOutput, updateAgentCliSessionOutput } from './output.js';
import { agentCliToolWaitMs } from './tool-wait.js';
import { registerCliDisposal, reserveCliProcess, retainCliSession, noteCliCapability, createCliSessionPool, lockCliChat } from './lifecycle.js';
import { cliHash, cliHistoryPrefixMatches, cliScreenshotPrefixHash, cliCacheDir, readCliCheckpoint, queueCliCheckpoint, checkpointMatches, removeCliCache } from './checkpoints.js';
import { canonicalCliMessages, cliContinuation, cliRebuildReason, withCliTurnContext } from './conversation.js';
import { agentCliIdentity, snapshotClaudeSession, verifyClaudeSnapshot, verifyClaudeContinuation, removeOwnedClaudeTranscript } from './claude-state.js';
import { openCursorAcp } from './cursor-acp.js';
import { openAntigravityAcp } from './antigravity-acp.js';
import { openClaudeInteractive } from './claude-interactive.js';
import { isToolImageFollowUpMessage } from '../../runner/tool-image-follow-up.js';
import { assertMinnowToolMode } from '../../models/agent-cli-native.js';
import { CLI_TOOL_TRANSPORT_VERSION } from './read-batch.js';

const closing = new Set();
const sessions = createCliSessionPool('stream-json', closing, closeSession);
const HANDOFF_QUIET_MS = 200;
const MCP_DISPATCH_STALL_SECONDS = 30;
const MAX_OUTPUT_BYTES = 16 * 1024 * 1024;
const UNCONFIRMED_EXIT_POLL_MS = 2000;
// A failed Cursor ACP preflight costs a full CLI start (~5 s) before replay
// begins. Remember it per provider model instead of repeating it every turn.
const ACP_RETRY_MS = 30 * 60_000;
const acpUnavailable = new Map();
let prepareInvocation = prepareAgentCliInvocation;
let spawn = spawnAgentCli;
let openInteractive = openClaudeInteractive;
export function agentCliSessionIsMocked() { return prepareInvocation !== prepareAgentCliInvocation || spawn !== spawnAgentCli || openInteractive !== openClaudeInteractive; }

export function __setAgentCliSessionMocksForTests(mocks = {}) {
  prepareInvocation = mocks.prepareInvocation ?? prepareAgentCliInvocation;
  spawn = mocks.spawn ?? spawnAgentCli;
  openInteractive = mocks.openInteractive ?? openClaudeInteractive;
}
export async function __resetAgentCliSessionMocksForTests() {
  prepareInvocation = prepareAgentCliInvocation;
  spawn = spawnAgentCli;
  openInteractive = openClaudeInteractive;
  acpUnavailable.clear();
  await Promise.all([...sessions.values()].map(closeSession));
}

function sessionKey(state, candidate) { return `${candidate.providerId}\0${state.chatId || randomUUID()}`; }
function append(state, payload) { appendChunk(state, Buffer.from(`data: ${JSON.stringify(payload)}\n\n`, 'utf8')); }
function signature(body, identity) {
  return cliHash({ transportVersion: CLI_TOOL_TRANSPORT_VERSION, identity, systems: canonicalCliMessages(body.messages).filter(row => ['system', 'developer'].includes(row.role)), model: body.model, tools: body.tools, tool_choice: body.tool_choice,
    reasoning_effort: body.reasoning_effort, response_format: body.response_format,
    max_budget_usd: body.max_budget_usd,
    fastMode: identity.settings?.kind === 'claude' && body.minnow_cli_fast_mode === true ? true : undefined });
}
function roundUsage(round, fallback, kind) {
  if (kind !== 'claude' || !round.rawUsage.length) return fallback;
  const total = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
  let cached = 0;
  let uncached = 0, created = 0, reasoning = 0, hasReasoning = false;
  const available = new Set();
  let measured = false;
  for (const raw of round.rawUsage) {
    const usage = mapAgentCliUsage(raw, kind);
    if (!usage) continue;
    measured = true;
    total.prompt_tokens += usage.prompt_tokens;
    total.completion_tokens += usage.completion_tokens;
    total.total_tokens += usage.total_tokens;
    cached += usage.prompt_tokens_details?.cached_tokens ?? 0;
    uncached += usage.prompt_tokens_details?.uncached_tokens ?? 0;
    created += usage.prompt_tokens_details?.cache_creation_tokens ?? 0;
    if (usage.completion_tokens_details?.reasoning_tokens != null) {
      reasoning += usage.completion_tokens_details.reasoning_tokens;
      hasReasoning = true;
    }
    for (const name of Object.keys(usage.prompt_tokens_details ?? {})) available.add(name);
  }
  if (!measured) return fallback;
  total.prompt_tokens_details = { ...(available.has('cached_tokens') ? { cached_tokens: cached } : {}),
    ...(available.has('uncached_tokens') ? { uncached_tokens: uncached } : {}),
    ...(available.has('cache_creation_tokens') ? { cache_creation_tokens: created } : {}) };
  if (hasReasoning) total.completion_tokens_details = { reasoning_tokens: reasoning };
  total.last_request_usage = mapAgentCliUsage(round.rawUsage.at(-1), kind) ?? null;
  return total;
}
function mergeUsage(target, source) {
  for (const [key, value] of Object.entries(source ?? {})) {
    if (typeof value === 'number' && Number.isFinite(value)) target[key] = Math.max(target[key] ?? 0, value);
    else if (key === 'output_tokens_details' && value && typeof value === 'object') {
      target[key] ??= {};
      mergeUsage(target[key], value);
    }
  }
}
function canResume(session, body) {
  if (session.closed) return false;
  const before = session.messages;
  const after = canonicalCliMessages(body.messages);
  if (!session.waiting) return session.invocation.keepStdinOpen && Boolean(cliContinuation(before, after));
  if (!Array.isArray(after) || after.length < before.length + 2) return false;
  if (!cliHistoryPrefixMatches(before, after)) return false;
  const appended = after.slice(before.length);
  const assistant = appended[0];
  if (assistant?.role !== 'assistant' || !Array.isArray(assistant.tool_calls)
    || (assistant.content ?? '') !== (session.handoffContent ?? '').trim()
    || assistant.tool_calls.length !== session.calls.length
    || !session.calls.every((call, index) => {
      const next = assistant.tool_calls[index];
      return next?.id === call.id && next?.function?.name === call.function.name
        && next?.function?.arguments === call.function.arguments;
    })) return false;
  const results = new Map();
  const original = body.messages.slice(before.length);
  for (let i = 1; i < appended.length; i++) {
    const row = appended[i];
    if (row.role !== 'tool' || typeof row.content !== 'string' || results.has(row.tool_call_id)) return false;
    results.set(row.tool_call_id, row.content);
    if (['claude', 'antigravity'].includes(session.kind) && isToolImageFollowUpMessage(original[i + 1] ?? {})) {
      // Deliver screenshot pixels in the pending MCP result, retaining the
      // native history instead of replaying it as a fresh user prompt.
      buildAgentCliPrompt({ messages: [original[++i]] }, 'claude');
    }
  }
  return results.size === session.calls.length && session.calls.every(call => results.has(call.id));
}

async function receiveToolCall(session, call) {
  if (session.closed) return;
  const round = session.active;
  if (!round || round.finished) {
    // Pausing stdout cannot pause native MCP dispatch. A later tool block can
    // arrive while Minnow executes the previous handoff between generations.
    session.queuedCalls.push(call);
    return;
  }
  if (round.controller.signal.aborted) return;
  const index = round.calls.push(call) - 1;
  round.choose();
  if (round.body.stream !== false) append(round.state, { choices: [{ index: 0, delta: { tool_calls: [{ index, ...call }] } }] });
  if (session.transport === 'claude-interactive') {
    round.pendingNativeHandoffs++;
    round.scheduleHandoff();
    try {
      const native = session.bridge.nativeCalls([call])[0];
      let check = round.nativeHandoffChecks.get(native.id);
      if (!check) {
        check = session.processRun.beforeHandoff(native);
        round.nativeHandoffChecks.set(native.id, check);
      }
      if (!await check) round.deferredNativeHandoff = true;
    }
    catch (error) { round.failure = error; void closeSession(session); return; }
    finally { round.pendingNativeHandoffs--; }
    if (round.finished || round.controller.signal.aborted) return;
  }
  round.scheduleHandoff();
}

/** Checkpoint adapter of a native ACP session; Cursor's name predates Antigravity. */
const acpAdapter = kind => kind === 'antigravity' ? 'antigravity-acp-v1' : 'cursor-acp-v1';

async function createSession({ key, state, runtime, candidate, body, settings, controller, identity, fingerprint, method }) {
  await Promise.all([...closing].filter(row => row.key === key).map(row => row.closePromise?.catch(() => {})));
  const kind = settings.kind === 'cursor-agent' ? 'cursor' : settings.kind;
  const interactive = kind === 'claude' && settings.interactive !== false && process.env.MINNOW_CLAUDE_LEGACY_PRINT !== '1' && process.env.MINNOW_AGENT_CLI_REPLAY !== '1'
    && (!agentCliSessionIsMocked() || settings.interactive === true);
  const session = { key, messages: canonicalCliMessages(body.messages), signature: fingerprint, identity, calls: [], queuedCalls: [], waiting: false,
    kind,
    closed: false, active: null, outputBytes: 0, release: null, tempDir: null, bridge: null,
    invocation: null, processRun: null, timer: null, decoder: null, exit: null, capture: null, originalTools: body.tools ?? [],
    chatId: state.chatId, providerId: candidate.providerId, modelId: candidate.modelId,
    workspace: identity.workspace, contextWindowTokens: settings.contextWindowTokens,
    nativeId: randomUUID(), lastCost: 0, method: method || 'new', clean: false, seenMessages: new Set(), seenResults: new Set(),
    secretValues: Object.values(runtime.secrets ?? {}).filter(value => typeof value === 'string') };
  let finishPreparation;
  try {
    session.release = await admitAgentCliTurn({ providerId: candidate.providerId, limit: settings.maxConcurrent, signal: controller.signal, state, body, kind });
    const allocation = await admitAgentCli(`cli-allocation:${candidate.providerId}`, 1, controller.signal);
    try {
      controller.signal.throwIfAborted();
      await reserveCliProcess(sessions, closing, candidate.providerId, settings.maxConcurrent, closeSession);
      controller.signal.throwIfAborted();
      if ([...closing].some(row => row.key === key && row.terminationUnconfirmed)) throw new Error('Previous CLI process has not exited; retry after it closes.');
      // Count preparation against the process ceiling before releasing the
      // allocation lock. The per-chat lock keeps this reservation out of eviction.
      sessions.set(key, session);
    } finally { allocation(); }
    session.preparation = new Promise(resolve => { finishPreparation = resolve; });
    const replay = buildAgentCliPrompt(body, kind);
    session.cacheDir = cliCacheDir(candidate.providerId, state.chatId);
    const acpKey = `${candidate.providerId}\0${candidate.modelId}`;
    const acpFailure = acpUnavailable.get(acpKey);
    if (acpFailure && Date.now() - acpFailure.at >= ACP_RETRY_MS) acpUnavailable.delete(acpKey);
    const skipAcp = kind === 'cursor' && acpUnavailable.has(acpKey);
    // Antigravity has no replay transport: ACP is its only way in, for every turn.
    const persistent = Boolean(state.chatId) && (['claude', 'cursor'].includes(kind) && process.env.MINNOW_AGENT_CLI_REPLAY !== '1' && !skipAcp
      || kind === 'antigravity');
    // A mocked invocation decides its own transport; only the real one must
    // never start native ACP beside a mocked spawn.
    const acp = (kind === 'cursor' && persistent || kind === 'antigravity')
      && (prepareInvocation !== prepareAgentCliInvocation || !agentCliSessionIsMocked());
    let saved = persistent ? await readCliCheckpoint(candidate.providerId, state.chatId) : null;
    if (saved?.nativeEnded) throw new Error('Claude ended this conversation. Start a new chat to continue.');
    if (kind === 'claude' && saved?.recovery) saved = { ...saved.recovery, dir: saved.dir };
    // Older Claude checkpoints hashed the screenshot content without its routing tags.
    const matchesCheckpoint = saved && (checkpointMatches(saved, fingerprint, session.messages)
      || kind === 'claude' && !saved.acceptedScreenshotHash
        && checkpointMatches(saved, fingerprint, canonicalCliMessages(body.messages, { preserveToolImages: false })));
    if (matchesCheckpoint
      && (kind === 'claude' ? ['claude-stream-json-v1', 'claude-interactive-v1'].includes(saved.adapter) && await verifyClaudeSnapshot(saved) : saved.adapter === acpAdapter(kind))) {
      // Claude reports cumulative spend for this process, even on disk resume.
      // Restored conversation spend must not be subtracted from a fresh run.
      session.resume = saved; session.nativeId = saved.nativeId; session.method = 'resumed';
      if (kind === 'claude' && saved.nativeBytes) session.nativeVerifiedPrefix = { bytes: saved.nativeBytes, digest: saved.nativeDigest };
      for (const id of (saved.seenMessages ?? []).slice(-256)) session.seenMessages.add(id);
      for (const id of (saved.seenResults ?? []).slice(-32)) session.seenResults.add(id);
    } else if (saved) { session.method = 'rebuilt'; session.reason = 'Saved conversation did not match current history or configuration.'; }
    else if (session.messages.some(row => row.role === 'assistant' || row.role === 'tool')) {
      session.method = 'rebuilt'; session.reason = 'Saved native conversation unavailable.';
    }
    if (skipAcp) session.reason = `Cursor ACP unavailable: ${acpFailure.reason} Using isolated replay.`;
    let workDir = 'work';
    if (persistent && !session.resume) {
      try { await removeCliCache(session.cacheDir); }
      catch (error) {
        if (!['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(error?.code)) throw error;
        // Windows can hold an exiting CLI's folder for a while after the
        // process is gone. Drop the stale checkpoint and start beside it
        // rather than failing the turn; the old folder goes at its next close.
        await rm(join(session.cacheDir, 'checkpoint.json'), { force: true });
        workDir = `work-${randomUUID().slice(0, 8)}`;
      }
    }
    if (persistent) {
      session.tempDir = join(session.cacheDir, workDir);
      await mkdir(session.tempDir, { recursive: true, mode: 0o700 });
    } else {
      const root = join(getMinnowHome(), 'tmp', 'agent-cli');
      await mkdir(root, { recursive: true, mode: 0o700 });
      session.tempDir = await mkdtemp(join(root, 'session-'));
    }
    // Native CLIs derive their project key from process.cwd(), which resolves
    // macOS /var and other directory aliases before creating transcript paths.
    session.tempDir = await realpath(session.tempDir);
    session.persistent = persistent;
    session.bridge = await createAgentCliBridge({
      tools: buildAgentCliToolCatalog(body), tempDir: session.tempDir, interactive,
      readBatch: kind === 'claude', toolChoice: body.tool_choice,
      onCall: call => receiveToolCall(session, call),
    });
    session.secretValues.push(session.bridge.config.env.MINNOW_CLI_BRIDGE_TOKEN);
    const newMessages = session.resume ? session.messages.slice(saved.acceptedCount) : session.messages;
    const newPrompt = session.resume ? buildAgentCliPrompt({ ...body, messages: saved.pendingCalls?.length
      ? [session.messages[saved.acceptedCount - 1], ...newMessages] : newMessages }, kind) : replay;
    if (session.resume && kind === 'claude') {
      // Claude may append to its resume file. Keep the verified snapshot
      // immutable while inference runs so a crash cannot corrupt recovery.
      session.resumePath = join(session.tempDir, `${session.nativeId}.jsonl`);
      await copyFile(join(session.cacheDir, `${session.nativeId}.jsonl`), session.resumePath);
      session.cleanRecord = saved;
      if (saved.pendingCalls?.length) newPrompt.prompt = 'The following Minnow tool calls have already completed. Use their recorded results; do not repeat the calls. This resolves the interrupted tool handoff in the native history.\n\n' + newPrompt.prompt;
    }
    session.invocation = await prepareInvocation({
      kind: settings.kind, profile: settings, body: { ...body, agentCliImages: newPrompt.images },
      tempDir: session.tempDir,
      prompt: session.resume ? newPrompt.prompt : replay.prompt,
      systemPrompt: replay.systemPrompt,
      // Interactive hooks and transcript accounting need a native ID even for
      // one-shot helpers. Only chat-bound sessions receive durable checkpoints.
      ...((persistent || interactive) && kind === 'claude' ? { sessionId: session.nativeId } : {}),
      acp,
      // Outside the work folder, which each close clears: session/load needs it.
      ...(kind === 'antigravity' && persistent ? { agentHome: join(session.cacheDir, 'antigravity-home') } : {}),
      interactive,
      ...(session.resume && kind === 'claude' ? { resumeId: session.resumePath } : {}),
      bridgeConfig: session.bridge.config, secrets: runtime.secrets,
    });
    session.transport = session.invocation.transport ?? 'stream-json';
    session.secretValues.push(...(session.invocation.redactionSecrets ?? []));
    if (session.transport === 'acp') {
      try {
        const openAcp = kind === 'antigravity' ? openAntigravityAcp : openCursorAcp;
        session.processRun = await openAcp(session.invocation, { tools: buildAgentCliToolCatalog(body), saved: session.resume,
          signal: controller.signal, onNativeData: chunk => appendAgentCliOutput(session.capture, chunk) });
        session.nativeId = session.processRun.nativeId;
        session.method = session.processRun.method === 'new' && session.method === 'rebuilt' ? 'rebuilt' : session.processRun.method;
        if (session.method !== 'resumed') session.resume = null;
      } catch (error) {
        if (error.cliTerminationUnconfirmed) { session.processRun = error.cliProcessRun; throw error; }
        if (controller.signal.aborted) throw error;
        // A refused login fails replay too. Report it now, and keep ACP for the
        // next turn: it is the login that is broken, not Cursor's session support.
        if (isAgentCliSignedOutMessage(error.message)) throw error;
        // Antigravity has no isolated print adapter to fall back to.
        if (kind === 'antigravity') throw error;
        // Any other sign-in step failure still falls back for this turn, but does
        // not mark ACP unavailable for the next half hour.
        const contractFailure = !error.acpAuthenticateFailed;
        // No prompt has been sent. The isolated print adapter remains the
        // compatibility path when ACP's preflight contract is unavailable.
        session.persistent = false; session.resume = null; session.method = 'rebuilt';
        const reason = safeAgentCliDiagnostic(error.message, session.secretValues);
        if (contractFailure) acpUnavailable.set(acpKey, { at: Date.now(), reason });
        while (acpUnavailable.size > 64) acpUnavailable.delete(acpUnavailable.keys().next().value);
        session.reason = `Cursor ACP unavailable: ${reason} Using isolated replay.`;
        await session.invocation.cleanup?.();
        session.invocation = await prepareInvocation({ kind: settings.kind, profile: settings, body,
          tempDir: session.tempDir, prompt: replay.prompt, systemPrompt: replay.systemPrompt,
          bridgeConfig: session.bridge.config, secrets: runtime.secrets });
        session.transport = 'replay';
      }
    }
    for (const [name, value] of Object.entries(session.invocation.env ?? {})) {
      if (/(?:token|api_?key|password|authorization)/i.test(name) && typeof value === 'string') session.secretValues.push(value);
    }
    noteCliCapability(session.providerId, { transport: session.transport, restartResumeSupported: session.persistent, fallbackReason: session.reason });
    session.decoder = createJsonlDecoder({ onEvent: event => {
      const round = session.active;
      if (kind === 'claude' && event.type === 'rate_limit_event') {
        const rateLimit = mapClaudeRateLimit(event.rate_limit_info);
        if (rateLimit) {
          if (round && !round.finished) {
            round.rateLimit = rateLimit;
            round.reportUsage?.(normalizeClaudeRateLimitUsage(rateLimit));
          }
          session.rateLimit = { ...rateLimit, observed_at: Date.now() };
          updateAgentCliSessionOutput(session.capture, { rateLimit: session.rateLimit });
          // Persist the native observation even when this request later fails.
          if (round && !round.finished && round.body.stream !== false) append(round.state, { choices: [], minnow_cli: { rate_limit: session.rateLimit } });
        }
        return;
      }
      if (!round || round.finished) return;
      if (kind === 'claude' && event.type === 'assistant' && event.message?.content?.some(block => block.type === 'tool_use' && block.name === 'EndConversation')) {
        session.clean = false; session.cleanRecord = null;
        if (session.persistent) void queueCliCheckpoint(session, { providerId: session.providerId, chatId: session.chatId,
          fingerprint: session.signature, nativeId: session.nativeId, clean: false, nativeEnded: true }).catch(() => {});
        round.failure = new Error('Claude ended this conversation. Start a new chat to continue.');
        void closeSession(session); return;
      }
      if (event.type === 'system' && event.subtype === 'init' && /^[a-f0-9-]{36}$/i.test(event.session_id ?? '')) session.nativeId = event.session_id;
      if (event.type === 'system' && event.subtype === 'compact_boundary') {
        round.failure = new Error('Context length exceeded: native compaction is disabled. Minnow must compact its recorded context and retry.');
        void closeSession(session); return;
      }
      const part = event.type === 'stream_event' ? event.event : null;
      if (kind === 'claude') {
        const nativeModel = part?.message?.model ?? event.message?.model;
        if (typeof nativeModel === 'string' && nativeModel && nativeModel !== '<synthetic>') session.resolvedModel = nativeModel;
        if (event.type === 'result' && event.uuid) {
          if (session.seenResults.has(event.uuid)) return;
          session.seenResults.add(event.uuid);
          while (session.seenResults.size > 1024) session.seenResults.delete(session.seenResults.values().next().value);
        }
        if (part?.type === 'message_start') {
          round.ignoreNativeMessage = Boolean(part.message?.id && session.seenMessages.has(part.message.id));
          if (round.ignoreNativeMessage) return;
          round.nativeMessageId = part.message?.id;
          round.nativeStreaming = true;
          session.latestNativeMessageId = part.message?.id;
          if (part.message?.id) session.seenMessages.add(part.message.id);
          while (session.seenMessages.size > 4096) session.seenMessages.delete(session.seenMessages.values().next().value);
          round.rawUsage.push({ ...part.message?.usage });
        }
        if (part && round.ignoreNativeMessage) return;
        if (event.type === 'assistant' && event.message?.id && event.message.id !== round.nativeMessageId && session.seenMessages.has(event.message.id)) return;
        if (event.type === 'assistant' && event.message?.id) round.completedNativeMessageId = event.message.id;
        if (event.type === 'assistant') {
          for (const block of event.message?.content ?? []) {
            if (block.type === 'tool_use' && block.name?.startsWith('mcp__minnow__')) round.nativeToolUses.add(block.id);
          }
        }
        if (part?.type === 'message_delta' && round.rawUsage.length) mergeUsage(round.rawUsage.at(-1), part.usage);
        if (event.type === 'assistant' && event.message?.usage && round.rawUsage.length) mergeUsage(round.rawUsage.at(-1), event.message.usage);
        if (part?.type === 'message_stop') {
          round.nativeStreaming = false;
          if (round.calls.length) round.scheduleHandoff();
        }
        // Native heartbeats can keep the model idle timer alive forever even
        // though Claude never delivered its announced MCP request. An actual
        // Minnow tool has a bridge call and leaves this generation at handoff.
        if (event.type === 'tool_progress' && !round.nativeStreaming && !round.calls.length
          && !round.pendingNativeHandoffs && event.elapsed_time_seconds >= MCP_DISPATCH_STALL_SECONDS
          && round.nativeToolUses.has(event.parent_tool_use_id ?? event.tool_use_id)) {
          round.failure = new Error(`Claude MCP dispatch stalled: ${event.tool_name} has waited ${Math.round(event.elapsed_time_seconds)} seconds without reaching Minnow. No tool execution started.`);
          void closeSession(session);
          return;
        }
      }
      // Claude's terminal usage totals the entire CLI run; count streaming
      // requests by round. Codex and Cursor report their run once at the end.
      round.translator.consume(kind === 'claude' && event.type === 'result' ? { ...event, usage: undefined } : event);
      if (event.type === 'result' && session.invocation.keepStdinOpen) void round.finish('result');
    } });
    finishPreparation();
    if (session.closed || controller.signal.aborted) throw new Error('Agent CLI request cancelled.');
    return session;
  } catch (error) {
    finishPreparation?.();
    await closeSession(session);
    throw error;
  }
}

async function closeSession(session, { forget = false } = {}) {
  if (!session) return;
  if (session.closePromise) return session.closePromise;
  session.closed = true;
  session.queuedCalls.length = 0;
  closing.add(session);
  clearTimeout(session.timer);
  if (sessions.get(session.key) === session) sessions.delete(session.key);
  session.closePromise = (async () => {
    // Disposal can arrive while a reserved session is still creating its
    // bridge or native process. Let preparation publish those resources first.
    await session.preparation;
    await session.processRun?.stop({ graceful: true }).catch(() => {});
    const child = session.processRun?.child;
    if (child?.pid && child.exitCode == null && child.signalCode == null && !session.exitConfirmed) {
      // Preserve both the private files and process reservation until exit is
      // confirmed. A replacement must never race a still-running native CLI.
      session.terminationUnconfirmed = true; session.clean = false; session.cleanRecord = null;
      if (session.persistent) await queueCliCheckpoint(session, { providerId: session.providerId, chatId: session.chatId,
        fingerprint: session.signature, nativeId: session.nativeId, clean: false }).catch(() => {});
      if (session.active) session.active.failure = new Error('CLI process did not exit after termination.');
      session.active?.finish('exit');
      await session.bridge?.close().catch(() => {});
      session.release?.(); session.release = null;
      updateAgentCliSessionOutput(session.capture, { sessionState: 'closed', reason: 'CLI process termination could not be confirmed.' });
      // The exit event is the usual confirmation. When it never arrives the
      // process table decides, or this chat could never start a CLI again.
      const confirmed = () => {
        clearInterval(watch);
        if (!session.terminationUnconfirmed) return;
        session.terminationUnconfirmed = false; session.exitConfirmed = true; session.closePromise = null;
        void closeSession(session, { forget }).catch(() => {});
      };
      const watch = setInterval(() => { if (!pidAlive(child.pid)) confirmed(); }, UNCONFIRMED_EXIT_POLL_MS);
      watch.unref?.();
      void session.processRun.done.then(confirmed, confirmed);
      return;
    }
    try {
      session.active?.finish('exit');
      endAgentCliOutput(session.capture, session.exit?.code);
      await session.bridge?.close().catch(() => {});
      await session.invocation?.cleanup?.().catch(() => {});
      await session.checkpointWrite?.catch(() => {});
      if (session.clean && session.cleanRecord && !session.cleanRecord.pendingCalls && session.kind === 'claude' && !forget) {
        const nativeDigest = await snapshotClaudeSession(session, { allowClosed: true }).catch(() => null);
        await queueCliCheckpoint(session, { ...session.cleanRecord, nativeDigest,
          nativeBytes: session.nativeVerifiedPrefix?.bytes, clean: Boolean(nativeDigest) }).catch(() => {});
      }
      if (session.kind === 'claude' && (session.persistent || session.transport === 'claude-interactive')) await removeOwnedClaudeTranscript(session).catch(() => {});
      if (forget && session.cacheDir) await removeCliCache(session.cacheDir).catch(() => {});
      if (session.tempDir) await rm(session.tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
    } finally {
      // A failed cleanup step must never keep the admission slot or the
      // process reservation: either one leaked stalls every later CLI turn.
      session.release?.(); session.release = null;
      closing.delete(session);
    }
  })();
  return session.closePromise;
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

async function startProcess(session, signal) {
  if (session.transport === 'claude-interactive' && session.identity.configRoot) {
    session.nativeSource = join(session.identity.configRoot, 'projects', session.tempDir.replace(/[^a-zA-Z0-9]/g, '-'), `${session.nativeId}.jsonl`);
  }
  session.capture = beginAgentCliOutput(session.chatId, session.providerId, session.modelId, session.secretValues);
  updateAgentCliSessionOutput(session.capture, { sessionState: 'active', transport: session.transport, restartResumeSupported: session.persistent,
    continuation: session.method, reason: session.reason });
  session.processRun ??= session.transport === 'claude-interactive'
    ? await openInteractive(session.invocation, { bridge: session.bridge, nativeId: session.nativeId, configRoot: session.identity.configRoot,
      resumePath: session.resumePath, signal, onSecret: value => session.secretValues.push(value) })
    : spawn(session.invocation);
  if (session.kind === 'claude') {
    try { session.lastNativeInput = JSON.parse(session.invocation.stdin).message.content; } catch { /* Test adapters may use a plain prompt. */ }
  }
  session.started = true;
  session.processRun.child.stdout.on('data', chunk => {
    if (session.transport !== 'acp') appendAgentCliOutput(session.capture, chunk);
    const round = session.active;
    try {
      if (round && !round.finished) {
        session.outputBytes += chunk.length;
        if (session.outputBytes > MAX_OUTPUT_BYTES) throw new Error('Agent CLI output exceeded 16 MB.');
        round.rearmIdle();
      }
      session.decoder.write(chunk);
    } catch (error) {
      if (round && !round.finished) round.failure = error;
      void closeSession(session);
    }
  });
  session.processRun.child.stderr?.on('data', chunk => appendAgentCliOutput(session.capture, chunk, 'stderr'));
  session.processRun.done.then(exit => {
    session.exit = exit;
    if (session.terminationUnconfirmed) { session.terminationUnconfirmed = false; session.closePromise = null; }
    endAgentCliOutput(session.capture, exit.code);
    try { session.decoder.end(); } catch (error) { if (session.active) session.active.failure = error; }
    session.active?.finish('exit');
    if (!session.active) void closeSession(session);
  }, error => {
    if (session.active) { session.active.failure = error; session.active.finish('exit'); }
    else void closeSession(session);
  });
}

/** Keep one native CLI process across Minnow tool rounds. */
export async function pumpAgentCliSession({ state, runtime, candidate, index, idleMs, maxMs, canFailover, reportUsage }) {
  const settings = runtime.profile.agentCli ?? {};
  const controller = new AbortController();
  state.upstreamController = controller;
  let session;
  let round;
  let unlock;
  let maxTimer, maxExpired = false;
  if (maxMs > 0) maxTimer = setTimeout(() => { maxExpired = true; if (round) round.timeoutKind = 'max'; controller.abort(); }, maxMs);
  try {
    const body = JSON.parse(state.requestBody.toString('utf8'));
    if (state.providerId !== candidate.providerId || body.model !== candidate.modelId) delete body.minnow_cli_fast_mode;
    assertMinnowToolMode(settings);
    body.model = candidate.modelId;
    if (body.n != null && body.n !== 1) throw new Error('Agent CLI supports one response per request.');
    const key = sessionKey(state, candidate);
    unlock = lockCliChat(key);
    const identity = agentCliSessionIsMocked() ? { workspace: '', settings, account: cliHash(runtime.secrets ?? {}), configRoot: process.env.CLAUDE_CONFIG_DIR }
      : await agentCliIdentity(settings, runtime.secrets);
    const fingerprint = signature(body, identity);
    session = sessions.get(key);
    if (session?.active) throw new Error('Agent CLI session is already running for this chat.');
    const waiting = session?.waiting;
    const budget = Number(settings.maxBudgetUsd) > 0 || Number(body.max_budget_usd) > 0;
    const nativeMatches = !session || waiting || (session.kind === 'claude' && session.clean
      ? await verifyClaudeContinuation(session)
      : !['cursor', 'antigravity'].includes(session.kind) || !session.clean || session.processRun.digest() === session.cleanRecord?.nativeDigest);
    let rebuildReason;
    if (session && (!nativeMatches || session.signature !== fingerprint || !canResume(session, body) || budget && !waiting)) {
      if (!nativeMatches) rebuildReason = 'Saved native history failed verification.';
      else if (session.signature !== fingerprint || !canResume(session, body)) rebuildReason = cliRebuildReason(session, body, identity);
      await closeSession(session); session = null;
    }
    if (!session) {
      session = await createSession({ key, state, runtime, candidate, body, settings, controller, identity, fingerprint });
      if (rebuildReason) { session.method = 'rebuilt'; session.reason = rebuildReason; }
    } else { session.method = 'reused'; updateAgentCliSessionOutput(session.capture, { sessionState: 'active', continuation: 'reused' }); }
    clearTimeout(session.timer);
    if (!session.release) session.release = await admitAgentCliTurn({ providerId: candidate.providerId, limit: settings.maxConcurrent, signal: controller.signal, state, body, kind: session.kind });
    // A steer can arrive during warm-session verification, before the
    // round's abort listener exists. Never send the superseded prompt.
    controller.signal.throwIfAborted();
    let resolveRound;
    const complete = new Promise(resolve => { resolveRound = resolve; });
    round = {
      reportUsage,
      state, body, controller, calls: [], nativeToolUses: new Set(), nativeHandoffChecks: new Map(), pendingNativeHandoffs: 0, finished: false, failure: null, idleTimer: null,
      maxTimer: null, handoffTimer: null, timeoutKind: null, emitted: false, content: '', reasoning: '', rawUsage: [],
      choose() {
        if (this.emitted) return;
        this.emitted = true;
        noteGenerationCandidateChosen(state, { providerId: candidate.providerId, modelId: candidate.modelId, index });
      },
      rearmIdle() {
        clearTimeout(this.idleTimer);
        if (idleMs > 0) this.idleTimer = setTimeout(() => { this.timeoutKind = 'idle'; controller.abort(); }, idleMs);
      },
      scheduleHandoff() {
        clearTimeout(this.handoffTimer);
        // Claude can dispatch a completed tool block before the rest of its
        // response finishes. Keep collecting text and final usage until the
        // message stops; otherwise the next round loses the remainder.
        if (session.kind === 'claude' && (this.nativeStreaming || this.pendingNativeHandoffs)) return;
        this.handoffTimer = setTimeout(() => this.finish('handoff'), HANDOFF_QUIET_MS);
      },
      async finish(kind) {
        if (this.finished) return;
        this.finished = true;
        if (kind === 'handoff') session.processRun?.pauseOutput?.();
        clearTimeout(this.idleTimer); clearTimeout(this.maxTimer); clearTimeout(this.handoffTimer);
        const snapshot = this.translator.snapshot();
        const usage = roundUsage(this, snapshot.usage, session.kind);
        // A result can price several requests spanning earlier tool handoffs.
        // Do not attribute that whole turn's cost to this final generation.
        const reportedCost = snapshot.cost != null ? Math.max(0, snapshot.cost - session.lastCost) : undefined;
        const metadata = { ...(usage ? { usage } : {}),
          minnow_cli: { continuation: session.method, transport: session.transport,
            ...(session.resolvedModel ? { model: session.resolvedModel } : {}),
            ...(session.rateLimit ? { rate_limit: session.rateLimit } : {}),
            ...(session.reason ? { reason: session.reason } : {}),
            ...(reportedCost != null ? { [session.unallocatedCost ? 'native_turn_cost_usd' : 'cost_usd']: reportedCost } : {}) } };
        if (kind === 'handoff' && snapshot.cost == null) session.unallocatedCost = true;
        if (kind === 'result' && snapshot.cost != null) session.unallocatedCost = false;
        if (snapshot.cost != null) session.lastCost = snapshot.cost;
        updateAgentCliSessionOutput(session.capture, { usage, resolvedModel: session.resolvedModel, costUsd: metadata.minnow_cli.cost_usd, nativeTurnCostUsd: metadata.minnow_cli.native_turn_cost_usd });
        let outcome;
        let completeGeneration;
        if (state.status === 'cancelled') outcome = { outcome: 'complete' };
        else {
          const error = this.timeoutKind ? new Error(generationTimeoutMessage({ idleMs, maxMs }, this.timeoutKind))
            : controller.signal.aborted ? new Error('Agent CLI request cancelled.') : this.failure;
          const classified = ['exit', 'result'].includes(kind) && this.calls.length === 0 && !error
            ? classifyAgentCliFailure({ terminal: snapshot.terminal, exitCode: session.exit?.code,
              stderr: safeAgentCliDiagnostic(session.exit?.stderr ?? '', session.secretValues) }) : error ? classifyAgentCliFailure({ error }) : null;
          const interruptedHandoff = kind === 'exit' && this.calls.length > 0
            ? 'Agent CLI exited before Minnow could return the tool result.' : null;
          const requiredMissing = ['exit', 'result'].includes(kind) && this.calls.length === 0
            && (body.tool_choice === 'required' || body.tool_choice?.function?.name)
            ? 'Agent CLI completed without calling the required tool.' : null;
          // An auth refusal reads as one whatever adapter raised it, so the card offers Sign in.
          const message = (classified?.auth ? classified.message : error?.message) ?? classified?.message ?? interruptedHandoff ?? requiredMissing;
          if (message) {
            const safe = safeAgentCliDiagnostic(message, session.secretValues);
            const rejected = this.rateLimit?.status === 'rejected' ? this.rateLimit : null;
            const reset = rejected?.resets_at ?? rejected?.windows?.[rejected.window]?.resets_at;
            const resetAt = Number.isFinite(reset) ? (reset < 1e12 ? reset * 1000 : reset)
              : rejected && parseAllowanceResetTime(safe);
            const quota = classified?.quotaExceeded === true || Boolean(classified && resetAt);
            const failure = quota ? { ...classified.failure, kind: 'quota',
              scope: ['seven_day_opus', 'seven_day_sonnet'].includes(rejected?.window) ? 'family' : 'provider',
              ...(resetAt ? { resetAt } : {}),
            } : classified?.failure;
            if (!this.emitted && !session.inferenceStarted && canFailover) outcome = { outcome: 'retry', message: safe, retrySameCandidate: false, hostSuspect: false };
            else { markError(state, safe, { quotaExceeded: quota, failure }); outcome = { outcome: 'fatal', message: safe, hostSuspect: false, quotaExceeded: quota, failure }; }
          } else {
            this.choose();
            const reason = kind === 'handoff' ? 'tool_calls' : snapshot.terminal?.finishReason ?? 'stop';
            completeGeneration = () => {
            if (body.stream !== false) {
              append(state, { choices: [{ index: 0, delta: {}, finish_reason: reason }], ...metadata });
              appendChunk(state, Buffer.from('data: [DONE]\n\n'));
            } else {
              appendChunk(state, Buffer.from(JSON.stringify({ id: state.id, object: 'chat.completion', model: candidate.modelId,
                choices: [{ index: 0, message: { role: 'assistant', content: this.content || null,
                  ...(this.reasoning ? { reasoning: this.reasoning,
                    ...(session.kind === 'codex' ? { reasoning_format: 'summary' } : {}) } : {}),
                  ...(this.calls.length ? { tool_calls: this.calls } : {}) }, finish_reason: reason }], ...metadata })));
            }
            markComplete(state);
            };
            outcome = { outcome: 'complete' };
          }
        }
        session.active = null;
        if (kind === 'handoff' && completeGeneration && !controller.signal.aborted && state.chatId) {
          session.waiting = true;
          session.messages = canonicalCliMessages(body.messages);
          session.calls = this.calls;
          session.handoffContent = this.content;
          if (session.persistent && session.kind === 'claude' && !this.deferredNativeHandoff) {
            session.pendingSnapshotCalls = session.bridge.nativeCalls(this.calls);
            session.completedNativeMessageId = this.nativeMessageId ?? this.completedNativeMessageId ?? session.latestNativeMessageId;
            const snapshotAt = performance.now();
            const nativeDigest = await snapshotClaudeSession(session).catch(() => null);
            metadata.minnow_cli.timings = { claude_snapshot_ms: performance.now() - snapshotAt };
            session.pendingSnapshotCalls = null;
            if (nativeDigest && !session.closed && !controller.signal.aborted) {
              const accepted = canonicalCliMessages([...session.messages, { role: 'assistant', content: this.content, tool_calls: this.calls }]);
              session.cleanRecord = { providerId: session.providerId, chatId: session.chatId, workspace: session.workspace,
                adapter: session.transport === 'claude-interactive' ? 'claude-interactive-v1' : 'claude-stream-json-v1', fingerprint: session.signature, clean: true,
                acceptedCount: accepted.length, acceptedHash: cliHash(accepted),
                acceptedScreenshotHash: cliScreenshotPrefixHash(accepted), nativeId: session.nativeId,
                nativeDigest, nativeBytes: session.nativeVerifiedPrefix?.bytes, pendingCalls: this.calls.map(call => call.id) };
              await queueCliCheckpoint(session, session.cleanRecord).catch(() => {
                session.reason = 'Native handoff checkpoint could not be saved; restart may rebuild.';
              });
            }
          }
          updateAgentCliSessionOutput(session.capture, { sessionState: 'awaiting-tools' });
          retainCliSession(session, sessions, closeSession, agentCliToolWaitMs(this.calls));
          session.release?.();
          session.release = null;
        } else if (kind === 'result' && completeGeneration && !controller.signal.aborted && session.invocation.keepStdinOpen && state.chatId && !session.closed) {
          session.messages = [...canonicalCliMessages(body.messages), { role: 'assistant', content: this.content.trim() }];
          session.calls = []; session.waiting = false;
          try {
            session.completedText = session.transport === 'claude-interactive' ? session.processRun.completedText ?? this.content : this.content;
            session.completedNativeMessageId = this.nativeMessageId ?? this.completedNativeMessageId;
            const snapshotAt = performance.now();
            const nativeDigest = session.kind === 'claude' ? await snapshotClaudeSession(session) : session.processRun.digest();
            if (session.kind === 'claude') metadata.minnow_cli.timings = { claude_snapshot_ms: performance.now() - snapshotAt };
            if (session.closed || controller.signal.aborted) {
              if (!controller.signal.aborted && state.status !== 'cancelled') completeGeneration();
              resolveRound({ outcome: 'complete' }); return;
            }
            session.clean = Boolean(nativeDigest);
            session.cleanRecord = { providerId: session.providerId, chatId: session.chatId, workspace: session.workspace,
              adapter: session.kind === 'claude' ? (session.transport === 'claude-interactive' ? 'claude-interactive-v1' : 'claude-stream-json-v1') : acpAdapter(session.kind), fingerprint: session.signature, clean: session.clean,
              acceptedCount: session.messages.length, acceptedHash: cliHash(session.messages),
              acceptedScreenshotHash: session.clean ? cliScreenshotPrefixHash(session.messages) : undefined, nativeId: session.nativeId,
              nativeDigest, costBaseline: session.lastCost };
            session.cleanRecord.nativeBytes = session.nativeVerifiedPrefix?.bytes;
            session.cleanRecord.seenMessages = [...session.seenMessages].slice(-256);
            session.cleanRecord.seenResults = [...session.seenResults].slice(-32);
            await queueCliCheckpoint(session, session.cleanRecord);
          } catch { session.clean = false; session.reason = 'Native session snapshot unavailable; restart will rebuild.'; }
          session.release?.(); session.release = null;
          updateAgentCliSessionOutput(session.capture, { sessionState: 'idle', restartResumeSupported: session.clean, reason: session.reason });
          retainCliSession(session, sessions, closeSession);
        } else void closeSession(session);
        if (!controller.signal.aborted && state.status !== 'cancelled') completeGeneration?.();
        resolveRound(outcome);
      },
    };
    round.translator = createAgentCliTranslator(session.kind, delta => {
      if (round.finished || controller.signal.aborted) return;
      if (delta.forbiddenTool) { round.failure = new Error(`Agent CLI attempted a native tool (${delta.forbiddenTool}).`); void closeSession(session); return; }
      if (round.calls.length && session.kind !== 'claude') return;
      if (delta.content) round.content += delta.content;
      if (delta.reasoning) round.reasoning += delta.reasoning;
      if (body.stream !== false) {
        round.choose();
        append(state, delta.activity ? { choices: [{ index: 0, delta: {} }], minnow_agent_cli: delta.activity }
          : { choices: [{ index: 0, delta }] });
      }
    }, { tools: buildAgentCliToolCatalog(body) });
    session.active = round;
    session.outputBytes = 0;
    session.waiting = false;
    controller.signal.addEventListener('abort', () => {
      session.clean = false;
      if (session.kind !== 'claude') session.cleanRecord = null;
      if (session.persistent) void queueCliCheckpoint(session, { providerId: session.providerId, chatId: session.chatId,
        fingerprint: session.signature, nativeId: session.nativeId, clean: false,
        ...(session.kind === 'claude' && session.cleanRecord ? { recovery: session.cleanRecord } : {}) }).catch(() => {});
      void closeSession(session);
      // store.cancel() marks the generation cancelled immediately after abort().
      queueMicrotask(() => round.finish('exit'));
    }, { once: true });
    round.maxTimer = maxTimer;
    round.rearmIdle();
    markStreaming(state);
    session.clean = false;
    if (session.kind !== 'claude') session.cleanRecord = null;
    if (session.persistent) await queueCliCheckpoint(session, { providerId: session.providerId, chatId: session.chatId,
      workspace: session.workspace, fingerprint: session.signature, clean: false, nativeId: session.nativeId,
      ...(session.kind === 'claude' && session.cleanRecord ? { recovery: session.cleanRecord } : {}) });
    session.processRun?.resumeOutput?.();
    if (round.finished) return await complete;
    if (!session.started) {
      session.inferenceStarted = true;
      await startProcess(session, controller.signal);
      if (session.closed || controller.signal.aborted) { await session.processRun.stop(); throw new Error('Agent CLI request cancelled.'); }
      if (session.transport === 'claude-interactive') await session.processRun.send(session.lastNativeInput, controller.signal);
      if (session.transport === 'acp') {
        const appended = session.resume ? canonicalCliMessages(body.messages).slice(session.resume.acceptedCount) : null;
        const replay = buildAgentCliPrompt(body, session.kind);
        const next = appended ? buildAgentCliPrompt({ ...body, messages: appended }, session.kind) : replay;
        const text = appended ? next.prompt : `${replay.systemPrompt}\n\n${replay.prompt}`;
        await session.processRun.send(next.images.length ? [{ type: 'text', text }, ...next.images] : text, controller.signal);
      }
    }
    else if (waiting) {
      session.inferenceStarted = true;
      const appended = body.messages.slice(session.messages.length);
      const results = new Map();
      for (let i = 1; i < appended.length; i++) {
        const row = appended[i];
        const followUp = ['claude', 'antigravity'].includes(session.kind) && isToolImageFollowUpMessage(appended[i + 1] ?? {}) ? appended[++i] : null;
        results.set(row.tool_call_id, { content: row.content,
          images: followUp ? buildAgentCliPrompt({ messages: [followUp] }, 'claude').images : [] });
      }
      session.bridge.resetBatch();
      for (const call of session.calls) {
        const result = results.get(call.id);
        if (!session.bridge.resolveCall(call.id, result.content, result.images)) throw new Error('Agent CLI tool handoff was lost.');
      }
    } else {
      session.inferenceStarted = true;
      const appended = canonicalCliMessages(body.messages).slice(session.messages.length);
      const replay = buildAgentCliPrompt({ ...body, messages: appended }, session.kind);
      const text = withCliTurnContext(appended.map(row => Array.isArray(row.content) ? row.content.filter(part => part.type === 'text').map(part => part.text).join('\n') : row.content).join('\n\n'), body.minnow_cli_turn_context);
      const content = replay.images?.length ? [{ type: 'text', text }, ...replay.images] : text;
      session.lastNativeInput = content;
      if (['acp', 'claude-interactive'].includes(session.transport)) await session.processRun.send(content, controller.signal);
      else await new Promise((resolve, reject) => session.processRun.child.stdin.write(`${JSON.stringify({ type: 'user', message: { role: 'user', content } })}\n`, error => error ? reject(error) : resolve()));
    }
    for (const call of session.queuedCalls.splice(0)) void receiveToolCall(session, call);
    return await complete;
  } catch (error) {
    // Preserve a send/startup failure before process cleanup reports a normal
    // exit. The exit handler can finish the round while closeSession awaits it.
    if (round && !round.finished) round.failure ??= error;
    if (session?.capture && !round?.finished) appendAgentCliOutput(session.capture, `${safeAgentCliDiagnostic(error.message, session.secretValues)}\n`, 'stderr');
    if (session && (!session.active || session.active === round)) await closeSession(session);
    if (round?.finished) return state.status === 'error'
      ? { outcome: 'fatal', message: state.errorMessage, hostSuspect: false } : { outcome: 'complete' };
    if (state.status === 'cancelled') return { outcome: 'complete' };
    const message = safeAgentCliDiagnostic(maxExpired ? generationTimeoutMessage({ idleMs, maxMs }, 'max') : error.message, session?.secretValues ?? Object.values(runtime.secrets ?? {}));
    if (!error.cliPolicyRejected && !round?.emitted && !session?.inferenceStarted && canFailover) return { outcome: 'retry', message, retrySameCandidate: false, hostSuspect: false };
    const failure = error.failure ?? classifyAgentCliFailure({ error })?.failure;
    markError(state, message, failure ? { failure } : undefined);
    return { outcome: 'fatal', message, hostSuspect: false, ...(failure ? { failure } : {}) };
  } finally {
    clearTimeout(maxTimer);
    if (session && !session.waiting && (!state.chatId || !session.invocation?.keepStdinOpen || session.closed || state.status !== 'complete')) await closeSession(session);
    unlock?.();
    if (state.upstreamController === controller) state.upstreamController = null;
  }
}

registerCliDisposal('stream-json', async (filter, options) => {
  await Promise.all([...sessions.values(), ...closing].filter(filter).map(session => closeSession(session, options)));
});
