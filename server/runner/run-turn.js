import { sumUsageSegments } from './stats-math.js';
import { createProgressBudget } from './progress-budget.js';
import { createRunnerTiming } from './timing.js';
import { SEARCH_TOOLS_NAME } from './lazy-tools.js';
import { createToolExposure, SEARCH_MCP_TOOLS_NAME, CALL_MCP_TOOL_NAME, CALL_DEFERRED_TOOL_NAME } from './tool-exposure.js';
import { createTurnRunner } from './turn-runner.js';
import { canonicalToolName, resolveRetiredToolCall } from '../tools/tool-aliases.js';
import { buildOpeningTranscript } from './opening-messages.js';
import { projectUserContent } from './user-content.js';
import { STOPPED_TOOL_MSG } from './tool-batch.js';
import { SUB_AGENT_CONTEXT_BUDGET_ERROR } from './sub-agent-outcome.js';
import { isProviderUnreachableError } from './transient-fetch-retry.js';
import {
  RECALL_HISTORY_TOOL_DEFINITION,
  RECALL_HISTORY_TOOL_NAME,
  runRecallHistory,
} from './compaction/recall.js';
import {
  ASK_QUESTION_TIMEOUT_ERROR,
  ASK_QUESTION_TOOL_NAME,
  ASK_QUESTION_UNAVAILABLE_ERROR,
  DEFAULT_ASK_TIMEOUT_MS,
  isAskCapability,
  parseAskQuestionArgs,
  resolveAskTimeoutMs,
  stringifyAskAnswer,
  withAskQuestionTool,
} from './ask-question-tool.js';

export const DEFAULT_REPORT_TOOL_NAME = 'report_outcome';

export {
  ASK_QUESTION_TIMEOUT_ERROR,
  ASK_QUESTION_TOOL_NAME,
  ASK_QUESTION_UNAVAILABLE_ERROR,
  DEFAULT_ASK_TIMEOUT_MS,
};

const AGENT_OUTCOMES = new Set(['pass', 'fail', 'blocked']);

const TURN_TIMEOUT = Symbol('turn-timeout');
const ASK_TIMEOUT = Symbol('ask-timeout');

// ── Parse ────────────────────────────────────────────────────────────────────

/**
 * @param {unknown} value
 * @returns {string[] | null}
 */
function asStringArray(value) {
  if (!Array.isArray(value)) return null;
  if (!value.every((item) => typeof item === 'string')) return null;
  return value;
}

/**
 * @param {unknown} raw
 * @returns {import('./run-turn').ParseReportResult}
 */
function defaultParseReport(raw) {
  let obj = raw;
  if (typeof raw === 'string') {
    try {
      obj = JSON.parse(raw);
    } catch {
      return {
        ok: false,
        error:
          'Error: report_outcome arguments must be a JSON object. The string you sent was not valid JSON. Retry with a single JSON object.',
      };
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    return {
      ok: false,
      error:
        'Error: report_outcome requires a JSON object with "outcome" and "summary". Retry with an object, not an array or primitive.',
    };
  }
  const outcome = obj.outcome;
  if (!AGENT_OUTCOMES.has(outcome)) {
    return {
      ok: false,
      error: `Error: report_outcome requires outcome "pass", "fail", or "blocked". You sent ${JSON.stringify(outcome)}. Retry with one of those three.`,
    };
  }
  if (typeof obj.summary !== 'string') {
    return {
      ok: false,
      error: 'Error: report_outcome requires "summary" as a string. Retry and include summary.',
    };
  }
  if (outcome === 'pass') {
    const evidence = asStringArray(obj.evidence);
    if (!evidence) {
      return {
        ok: false,
        error:
          'Error: report_outcome outcome "pass" requires "evidence", an array of strings (use [] if there are none). Retry with evidence.',
      };
    }
    return { ok: true, result: { outcome: 'pass', summary: obj.summary, evidence } };
  }
  if (outcome === 'fail') {
    const blockers = asStringArray(obj.blockers);
    if (!blockers) {
      return {
        ok: false,
        error:
          'Error: report_outcome outcome "fail" requires "blockers", an array of strings. Retry with blockers.',
      };
    }
    return { ok: true, result: { outcome: 'fail', summary: obj.summary, blockers } };
  }
  const needs = asStringArray(obj.needs);
  if (!needs) {
    return {
      ok: false,
      error:
        'Error: report_outcome outcome "blocked" requires "needs", an array of strings naming what the environment is missing. Retry with needs.',
    };
  }
  return { ok: true, result: { outcome: 'blocked', summary: obj.summary, needs } };
}

/**
 * @param {unknown} toolCall
 * @returns {{ name: string, id?: string, arguments: unknown }}
 */
function inspectToolCall(toolCall) {
  const fn = toolCall && typeof toolCall === 'object' ? toolCall.function : null;
  const name = typeof fn?.name === 'string' ? fn.name : '';
  const id = typeof toolCall?.id === 'string' ? toolCall.id : undefined;
  return { name, id, arguments: fn?.arguments };
}

/**
 * @param {unknown} raw
 * @param {import('./run-turn').ParseReport | undefined} parseReport
 * @returns {import('./run-turn').ParseReportResult}
 */
function runParseReport(raw, parseReport) {
  if (typeof parseReport !== 'function') return defaultParseReport(raw);
  try {
    const out = parseReport(raw);
    if (out && out.ok === true && out.result && AGENT_OUTCOMES.has(out.result.outcome)) {
      return { ok: true, result: out.result };
    }
    if (out && out.ok === false && typeof out.error === 'string' && out.error) {
      return { ok: false, error: out.error };
    }
    return {
      ok: false,
      error:
        'Error: report_outcome rejected the payload. Retry with a valid object matching the tool schema.',
    };
  } catch (err) {
    return {
      ok: false,
      error: `Error: report_outcome could not parse the payload (${errorMessage(err)}). Retry with a valid JSON object.`,
    };
  }
}

// ── Tools ────────────────────────────────────────────────────────────────────

/**
 * @param {string} name
 * @returns {import('./run-turn').TurnToolDefinition}
 */
function defaultReportTool(name) {
  return {
    type: 'function',
    function: {
      name,
      description:
        'Report the outcome of this turn. Call once when finished. Do not put the outcome only in assistant text.',
      parameters: {
        type: 'object',
        properties: {
          outcome: { type: 'string', enum: ['pass', 'fail', 'blocked'] },
          summary: { type: 'string' },
          evidence: { type: 'array', items: { type: 'string' }, description: 'Required for pass. List the checks or observations supporting the result.' },
          blockers: { type: 'array', items: { type: 'string' }, description: 'Required for fail. List the defects or checks that failed.' },
          needs: { type: 'array', items: { type: 'string' }, description: 'Required for blocked. List the missing prerequisites.' },
        },
        required: ['outcome', 'summary'],
      },
    },
  };
}

/**
 * @param {import('./run-turn').TurnToolDefinition[] | undefined} tools
 * @param {string} reportToolName
 */
function withReportTool(tools, reportToolName) {
  const list = Array.isArray(tools) ? tools.slice() : [];
  if (list.some((tool) => tool?.function?.name === reportToolName)) return list;
  list.push(defaultReportTool(reportToolName));
  return list;
}

/**
 * @param {{ reportToolName?: string | null, injectReportTool?: boolean }} [options]
 * @returns {{ inject: boolean, reportToolName: string | null }}
 */
function resolveReportInjection(options = {}) {
  if (options.injectReportTool === false || options.reportToolName === null) {
    return { inject: false, reportToolName: null };
  }
  const reportToolName =
    typeof options.reportToolName === 'string' && options.reportToolName.trim()
      ? options.reportToolName.trim()
      : DEFAULT_REPORT_TOOL_NAME;
  return { inject: true, reportToolName };
}

/**
 * @param {import('./run-turn').TurnToolDefinition[] | undefined} tools
 * @param {{ reportToolName?: string | null, injectReportTool?: boolean, ask?: unknown }} [options]
 * @returns {import('./run-turn').TurnToolDefinition[]}
 */
export function resolveTurnTools(tools, options = {}) {
  const withAsk = withAskQuestionTool(tools, options.ask);
  const injection = resolveReportInjection(options);
  if (!injection.inject || !injection.reportToolName) return withAsk;
  return withReportTool(withAsk, injection.reportToolName);
}

export { buildOpeningMessages, buildOpeningTranscript } from './opening-messages.js';

// ── Abort ────────────────────────────────────────────────────────────────────

/**
 * @param {AbortSignal[]} signals
 * @returns {AbortSignal}
 */
function anySignal(signals) {
  const live = signals.filter(Boolean);
  if (live.length === 0) return new AbortController().signal;
  if (typeof AbortSignal.any === 'function') return AbortSignal.any(live);
  const ctrl = new AbortController();
  for (const signal of live) {
    if (signal.aborted) {
      ctrl.abort(signal.reason);
      return ctrl.signal;
    }
    signal.addEventListener('abort', () => ctrl.abort(signal.reason), { once: true });
  }
  return ctrl.signal;
}

function isAbortError(err) {
  return Boolean(err) && (err.name === 'AbortError' || err.code === 'ABORT_ERR');
}

/**
 * @param {AbortSignal} signal
 * @returns {Promise<never>}
 */
function waitForAbort(signal) {
  return new Promise((_, reject) => {
    const fail = () => {
      const err = new Error('aborted');
      err.name = 'AbortError';
      err.cause = signal.reason;
      reject(err);
    };
    if (signal.aborted) {
      fail();
      return;
    }
    signal.addEventListener('abort', fail, { once: true });
  });
}

// ── Ask ──────────────────────────────────────────────────────────────────────

/**
 * @param {unknown} rawArgs
 * @param {{
 *   ask: unknown,
 *   askTimeoutMs?: number,
 *   signal?: AbortSignal,
 *   turnTimeoutSignal?: AbortSignal,
 *   chatId: string,
 *   toolCallId?: string,
 * }} opts
 * @returns {Promise<string>}
 */
async function runAskCapability(rawArgs, opts) {
  if (!isAskCapability(opts.ask)) {
    return ASK_QUESTION_UNAVAILABLE_ERROR;
  }
  const timeoutMs = resolveAskTimeoutMs(opts.askTimeoutMs);
  const askTimeoutCtrl = new AbortController();
  const timer = setTimeout(() => {
    askTimeoutCtrl.abort(ASK_TIMEOUT);
  }, timeoutMs);
  const combined = anySignal(
    [opts.signal, opts.turnTimeoutSignal, askTimeoutCtrl.signal].filter(Boolean),
  );
  try {
    const askPromise = Promise.resolve().then(() =>
      opts.ask.ask(parseAskQuestionArgs(rawArgs), {
        signal: combined,
        chatId: opts.chatId,
        toolCallId: opts.toolCallId,
      }),
    );
    const abortPromise = waitForAbort(combined);
    try {
      const answer = await Promise.race([askPromise, abortPromise]);
      return stringifyAskAnswer(answer);
    } catch (err) {
      if (opts.turnTimeoutSignal?.aborted) {
        const timeoutErr = new Error('maxTurns or wallClockMs exceeded');
        timeoutErr[TURN_TIMEOUT] = true;
        throw timeoutErr;
      }
      if (opts.signal?.aborted) {
        throw isAbortError(err) ? err : Object.assign(new Error('aborted'), { name: 'AbortError' });
      }
      if (askTimeoutCtrl.signal.aborted) {
        return ASK_QUESTION_TIMEOUT_ERROR;
      }
      if (isAbortError(err)) throw err;
      return `Error: ask_question failed (${errorMessage(err)}).`;
    } finally {
      askPromise.catch(() => {});
      abortPromise.catch(() => {});
    }
  } finally {
    clearTimeout(timer);
  }
}

function errorMessage(err) {
  if (err instanceof Error && err.message) return err.message;
  return String(err ?? 'unknown error');
}

// ── Turn events ──────────────────────────────────────────────────────────────

/**
 * @param {((event: import('./run-turn').TurnEvent) => void) | undefined} onEvent
 * @param {import('./run-turn').TurnEvent} event
 */
function emit(onEvent, event) {
  if (typeof onEvent !== 'function') return;
  try {
    onEvent(event);
  } catch {
  }
}

/**
 * @param {unknown} outcome
 * @returns {import('./run-turn').TurnEvent | null}
 */
function toolResultEventFromOutcome(outcome) {
  const tc = outcome && typeof outcome === 'object' ? outcome.toolCall : null;
  const fn = tc && typeof tc === 'object' ? tc.function : null;
  const name = typeof fn?.name === 'string' ? fn.name : '';
  if (!name) return null;
  const id = typeof tc?.id === 'string' ? tc.id : undefined;
  if (typeof outcome.parseError === 'string' && outcome.parseError) {
    return {
      type: 'tool_result',
      name,
      ...(id ? { id } : {}),
      content: outcome.parseError,
      isError: true,
    };
  }
  const result = outcome.result && typeof outcome.result === 'object' ? outcome.result : {};
  const content = typeof result.content === 'string' ? result.content : '';
  /** @type {import('./run-turn').TurnEvent} */
  const event = { type: 'tool_result', name, content };
  if (id) event.id = id;
  if (Array.isArray(result.attachments) && result.attachments.length > 0) {
    event.attachments = result.attachments;
  }
  if (result.codeChange !== undefined) event.codeChange = result.codeChange;
  if (result.isError === true || content === STOPPED_TOOL_MSG) event.isError = true;
  return event;
}

/**
 * @param {unknown} raw
 * @returns {import('./transcript-store').TranscriptMessage[]}
 */
function normalizeRoundBoundaryRows(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  /** @type {import('./transcript-store').TranscriptMessage[]} */
  const out = [];
  for (const row of raw) {
    if (!row || typeof row !== 'object' || typeof row.role !== 'string') continue;
    /** @type {import('./transcript-store').TranscriptMessage} */
    const next = { role: row.role };
    if ('content' in row) next.content = row.content;
    if (typeof row.tool_call_id === 'string') next.tool_call_id = row.tool_call_id;
    if (Array.isArray(row.tool_calls)) next.tool_calls = row.tool_calls;
    if (Array.isArray(row.images)) next.images = row.images;
    if (Array.isArray(row.fluid)) next.fluid = row.fluid;
    if (typeof row.messageId === 'string') next.messageId = row.messageId;
    if (typeof row.commandId === 'string') next.commandId = row.commandId;
    if (row.provenance && typeof row.provenance === 'object') next.provenance = row.provenance;
    if (typeof row.createdAt === 'number') next.createdAt = row.createdAt;
    out.push(next);
  }
  return out;
}

/** Application routing identity belongs in canonical history, never upstream JSON. */
function stripTranscriptRouting(body, vision) {
  if (!Array.isArray(body.messages)) return body;
  let changed = false;
  const messages = body.messages.map(message => {
    const projected = projectUserContent(message, { vision });
    if (projected !== message) changed = true;
    message = projected;
    if (!message || typeof message !== 'object' ||
        !['messageId', 'commandId', 'provenance', 'createdAt', 'workDurationMs', 'workStatus', 'nativeAction'].some(key => Object.hasOwn(message, key))) return message;
    const { messageId: _id, commandId: _command, provenance: _provenance, createdAt: _createdAt, workDurationMs: _duration, workStatus: _status, nativeAction: _native, ...wire } = message;
    changed = true;
    return wire;
  });
  return changed ? { ...body, messages } : body;
}

/**
 * @param {import('./transcript-store').TranscriptStore} store
 * @param {string} chatId
 * @param {unknown[]} messages
 * @param {{ from?: number, rowShift?: number, onAppended?: (position: number, id: unknown) => void }} [opts]
 */
function persistNewMessages(store, chatId, messages, opts = {}) {
  if (!store || typeof store.append !== 'function') return;
  if (!Array.isArray(messages)) return;
  // `from` / store length are transcript positions. A context trim shrinks the
  // runner array, so snapshot index = position - rowShift; without it the first
  // row appended after a trim (e.g. an ask_question call) was silently skipped.
  const shift = Number.isFinite(opts.rowShift) ? opts.rowShift : 0;
  const position =
    typeof opts.from === 'number' ? opts.from : (store.load(chatId)?.messages?.length ?? 0);
  const aligned = Math.max(0, position - shift);
  if (messages.length <= aligned) return;
  for (let i = aligned; i < messages.length; i += 1) {
    const id = store.append(chatId, messages[i]);
    opts.onAppended?.(i + shift, id);
  }
}

/**
 * @param {import('./run-turn').TurnToolDefinition[]} list
 * @returns {import('./run-turn').TurnToolDefinition[]}
 */
function withRecallTool(list) {
  if (list.some((tool) => tool?.function?.name === RECALL_HISTORY_TOOL_NAME)) return list;
  list.push(/** @type {import('./run-turn').TurnToolDefinition} */ (
    /** @type {unknown} */ (structuredClone(RECALL_HISTORY_TOOL_DEFINITION))
  ));
  return list;
}

// ── Run turn ─────────────────────────────────────────────────────────────────

/**
 * @param {import('./run-turn').RunTurnOptions} options
 * @returns {Promise<import('./run-turn').TurnResult>}
 */
export async function runTurn(options) {
  if (!options || typeof options !== 'object') {
    return { outcome: 'crashed', error: 'runTurn: options object is required' };
  }
  const chatId = String(options.chatId ?? '');
  if (!chatId) {
    return { outcome: 'crashed', error: 'runTurn: chatId is required' };
  }
  const deps = options.deps;
  if (!deps) {
    return { outcome: 'crashed', error: 'runTurn: deps are required' };
  }
  const model = options.model;
  if (!model?.providerId || !model?.id) {
    return { outcome: 'crashed', error: 'runTurn: model.providerId and model.id are required' };
  }

  const injection = resolveReportInjection(options);
  const reportToolName = injection.reportToolName;
  let catalog = resolveTurnTools(options.tools, {
    reportToolName: options.reportToolName,
    injectReportTool: options.injectReportTool,
    ask: options.ask,
  });
  let apiKind;
  try { apiKind = (await deps.resolveProvider(model.providerId))?.apiKind; }
  catch (error) { return { outcome: 'crashed', error: errorMessage(error) }; }
  const exposureOptions = { apiKind, lazyTools: options.lazyTools === true };
  const alwaysLoaded = [...(options.alwaysLoadedToolNames ?? []), ...(reportToolName ? [reportToolName] : [])];
  let { tools, deferredTools, cliMcpTools } = createToolExposure(catalog, { ...exposureOptions, alwaysLoaded });
  const seed = typeof options.seed === 'string' ? options.seed : '';
  const limits = options.limits ?? {};
  const rawTranscript = options.transcript ?? deps.transcriptStore;
  const canonicalPersistence = typeof rawTranscript?.observePersisted === 'function';
  const transcriptAbort = new AbortController();
  let transcriptFailure = null;
  // Presentation callbacks may be best-effort. Canonical writes cannot be:
  // latch failures even if a legacy inner progress callback catches the throw.
  const persist = (work) => {
    if (transcriptFailure) throw transcriptFailure;
    try { return work(); }
    catch (error) {
      transcriptFailure = error instanceof Error ? error : new Error(String(error));
      transcriptAbort.abort(transcriptFailure);
      throw transcriptFailure;
    }
  };
  const transcript = rawTranscript ? {
    ...rawTranscript,
    load: (id) => persist(() => rawTranscript.load(id)),
    append: (id, message) => persist(() => rawTranscript.append(id, message)),
    setMeta: (id, meta) => persist(() => rawTranscript.setMeta(id, meta)),
    ...(typeof rawTranscript.observePersisted === 'function' ? {
      observePersisted: (id, event) => persist(() => rawTranscript.observePersisted(id, event)),
    } : {}),
    ...(typeof rawTranscript.setCompaction === 'function' ? {
      setCompaction: (id, checkpoint) => persist(() => rawTranscript.setCompaction(id, checkpoint)),
    } : {}),
  } : rawTranscript;
  const onEvent = options.onEvent;
  const publish = event => {
    // A queued live-delta microtask may outlive an aborted persistence path.
    if (transcriptFailure) return;
    transcript?.observePersisted?.(chatId, event);
    emit(onEvent, event);
  };
  const timing = createRunnerTiming(event => emit(onEvent, event));
  const turnStarted = timing.start();
  let roundStarted = null;
  let roundEnded = null;
  let requestStarted = null;
  let firstProse = false;
  let firstReasoning = false;
  let transcriptSyncMs = 0;
  const progress = createProgressBudget(limits.progressGuard === true, limits.investigationCalls);
  const cwd = options.cwd;
  /** @type {unknown[] | undefined} */
  let priorMessages;
  let storedCompaction;
  /** @type {Array<number | null> | undefined} */
  let priorRowIds;
  if (Array.isArray(options.messages)) {
    priorMessages = options.messages;
    priorRowIds = Array.isArray(options.messageRowIds) ? options.messageRowIds : undefined;
  } else if (options.seedKind === 'continue') {
    let record;
    try { record = transcript.load(chatId); }
    catch (error) { return { outcome: 'crashed', error: errorMessage(error), failure: { code: 'transcript_persistence_failed' } }; }
    priorMessages = record?.messages ?? [];
    storedCompaction = record?.compaction;
    priorRowIds = Array.isArray(record?.rowIds) ? record.rowIds : priorMessages.map((_, i) => i);
  }
  // Provider sanitizers remove application-only fields before postChatCompletions.
  // Project saved pixels into this invocation's working copy first, preserving
  // canonical string content/images and positional ids in the underlying store.
  const lastPrior = priorMessages?.[priorMessages.length - 1];
  const openingSeed = lastPrior?.role === 'user' && lastPrior.content === seed ? '' : seed;
  if (priorMessages) {
    priorMessages = priorMessages.map(message => projectUserContent(message, { vision: model.vision !== false }));
  }
  const isContinueTurn = priorMessages !== undefined;

  // Row ids of persisted positions, so a checkpoint can name the rows it folds.
  // A store's append may return the row's id (-1 when it keeps no row); stores
  // that return nothing are positional.
  /** @type {Map<number, number | null>} */
  const positionRowIds = new Map();
  const noteAppended = (position, id) => {
    if (typeof id === 'number') positionRowIds.set(position, id >= 0 ? id : null);
    else positionRowIds.set(position, position);
  };
  let recallActive = Boolean(options.compaction);
  /** @type {(() => Array<{ id: number, row: unknown }>) | null} */
  let recallRows = null;
  if (recallActive) tools = withRecallTool(tools);
  const systemPrompt =
    typeof options.systemPrompt === 'string' && options.systemPrompt.trim()
      ? options.systemPrompt
      : injection.inject
        ? 'When you have a result, call the report tool. Do not put the outcome only in assistant text.'
        : 'You are a helpful assistant.';

  const continuePersistFrom =
    priorMessages === undefined
      ? 0
      : buildOpeningTranscript(systemPrompt, openingSeed, priorMessages).persistFrom;
  let persistCursor = continuePersistFrom;

  /** @type {import('./run-turn').TurnResult | null} */
  let captured = null;
  let completionCount = 0;
  const timeoutCtrl = new AbortController();
  let wallTimer = null;
  let remainingMs = limits.wallClockMs ?? 0;
  let timerStarted = Date.now();
  const syncWallTimer = (paused) => {
    if (wallTimer) {
      clearTimeout(wallTimer);
      wallTimer = null;
      remainingMs = Math.max(0, remainingMs - (Date.now() - timerStarted));
    }
    if (!paused && limits.wallClockMs > 0) {
      timerStarted = Date.now();
      wallTimer = setTimeout(() => timeoutCtrl.abort(TURN_TIMEOUT), remainingMs);
    }
  };
  const unsubscribePause = options.pauseGate?.subscribe(syncWallTimer);
  syncWallTimer(options.pauseGate?.paused ?? false);

  const combinedSignal = anySignal(
    [options.signal, timeoutCtrl.signal, transcriptAbort.signal].filter(Boolean),
  );

  // The turn context rides on this turn's opening user message, at the same
  // position on every request of the turn, so only the newest turn differs from
  // the cached prefix. It is never written to the transcript.
  let turnContextAnchor = null;
  const withTurnContext = (body) => {
    const messages = Array.isArray(body?.messages) ? body.messages : null;
    if (!messages) return body;
    const key = message => JSON.stringify(message?.content ?? null);
    let index = turnContextAnchor?.index;
    if (index === undefined || messages[index]?.role !== 'user' || key(messages[index]) !== turnContextAnchor.key) {
      index = messages.findLastIndex(message => message?.role === 'user');
      if (index < 0) return body;
      turnContextAnchor = { index, key: key(messages[index]) };
    }
    const block = `<turn_context>\n${options.turnContext}\n</turn_context>`;
    const target = messages[index];
    const content = typeof target.content === 'string' ? `${block}\n\n${target.content}`
      : Array.isArray(target.content) ? [{ type: 'text', text: block }, ...target.content]
        : block;
    const next = messages.slice();
    next[index] = { ...target, content };
    return { ...body, messages: next };
  };
  const countedPost = async (provider, body, signal, postOptions) => {
    if (transcriptFailure) throw transcriptFailure;
    if (options.pauseGate?.paused) await options.pauseGate.wait(combinedSignal);
    if (typeof limits.maxTurns === 'number' && completionCount >= limits.maxTurns) {
      timeoutCtrl.abort(TURN_TIMEOUT);
      const err = new Error('maxTurns exceeded');
      err[TURN_TIMEOUT] = true;
      throw err;
    }
    completionCount += 1;
    const started = timing.start();
    requestStarted = started;
    firstProse = false;
    firstReasoning = false;
    let upstreamBody = stripTranscriptRouting(body, model.vision === true);
    if (options.turnContext && provider.apiKind !== 'agent-cli-v1') upstreamBody = withTurnContext(upstreamBody);
    if (provider.apiKind === 'agent-cli-v1') {
      if (options.cliTurnContext) upstreamBody = { ...upstreamBody, minnow_cli_turn_context: options.cliTurnContext };
      if (model.options?.fastMode === true) upstreamBody = { ...upstreamBody, minnow_cli_fast_mode: true };
    }
    try { return await deps.postChatCompletions(provider, upstreamBody, signal, {
          ...postOptions,
          ...(Object.hasOwn(model, 'options') ? { agentModelOptions: model.options } : {}),
          ...(model.exactModel === true ? { exactModel: true } : {}),
        }); }
    finally { timing.end('request_headers', started, { index: completionCount - 1 }); }
  };

  const interceptingBatch = async (batchOptions) => {
    if (transcriptFailure) throw transcriptFailure;
    if (options.pauseGate?.paused) await options.pauseGate.wait(combinedSignal);
    const toolCalls = batchOptions?.toolCalls ?? [];
    for (const toolCall of toolCalls) {
      const inspected = inspectToolCall(toolCall);
      if (!inspected.name) continue;
      publish({
        type: 'tool_call',
        name: inspected.name,
        id: inspected.id,
        arguments: inspected.arguments,
      });
    }

    /** @type {Array<{ toolCall: unknown, result: { content: string } }>} */
    const outcomes = [];
    /** @type {unknown[]} */
    const otherCalls = [];
    const callableNames = new Set(tools.map(tool => tool.function.name));
    for (const toolCall of toolCalls) {
      const inspected = inspectToolCall(toolCall);
      // A retired name (read_file_range, search_in_file) is as available as its replacement.
      const reachable = name => callableNames.has(canonicalToolName(name)) || Boolean(deferredTools?.has(canonicalToolName(name)));
      let nativeResult;
      const special = inspected.name === RECALL_HISTORY_TOOL_NAME || inspected.name === ASK_QUESTION_TOOL_NAME || inspected.name === reportToolName;
      if (inspected.name === SEARCH_TOOLS_NAME && deferredTools) {
        // Schemas come back in the result; the advertised list never changes.
        nativeResult = deferredTools.search(inspected.arguments);
      } else if (cliMcpTools) {
        if (inspected.name === SEARCH_MCP_TOOLS_NAME) nativeResult = cliMcpTools.search(inspected.arguments);
        else if (inspected.name.startsWith('mcp__')) {
          nativeResult = 'Error: invoke MCP tools through call_mcp_tool. Use search_mcp_tools to discover their schemas.';
        } else if (!callableNames.has(canonicalToolName(inspected.name)) && !special) {
          nativeResult = deferredTools ? 'Error: tool unavailable directly. Use search_tools and call_deferred_tool for permitted tools.'
            : 'Error: tool is unavailable in this execution.';
        }
      } else if (exposureOptions.lazyTools && !special && !reachable(inspected.name)) {
        // A permitted deferred tool called by its own name simply runs.
        nativeResult = deferredTools ? 'Error: tool is unavailable in this execution. Use search_tools to find permitted tools.'
          : 'Error: tool is unavailable in this execution. Choose an offered capability.';
      }
      if (nativeResult !== undefined) {
        const content = nativeResult;
        publish({ type: 'tool_result', name: inspected.name, id: inspected.id,
          content, ...(content.startsWith('Error:') ? { isError: true } : {}) });
        outcomes.push({ toolCall, result: { content } });
        continue;
      }
      if (inspected.name === RECALL_HISTORY_TOOL_NAME && (recallActive || recallRows)) {
        // Answered from the runner's unprojected rows. Offered once a checkpoint
        // exists, but a call reached through search_tools is answered too.
        let content;
        try {
          const entries = recallRows ? recallRows() : [];
          content = typeof options.recallHistory === 'function'
            ? await options.recallHistory({ args: inspected.arguments, entries })
            : runRecallHistory(entries, inspected.arguments);
        } catch (err) {
          content = `Error: recall_history failed (${errorMessage(err)}).`;
        }
        publish({
          type: 'tool_result',
          name: RECALL_HISTORY_TOOL_NAME,
          id: inspected.id,
          content,
          ...(content.startsWith('Error:') ? { isError: true } : {}),
        });
        outcomes.push({ toolCall, result: { content } });
        continue;
      }
      if (inspected.name === ASK_QUESTION_TOOL_NAME) {
        const askStarted = timing.start();
        const content = await runAskCapability(inspected.arguments, {
          ask: options.ask,
          askTimeoutMs: options.askTimeoutMs,
          signal: options.signal,
          turnTimeoutSignal: timeoutCtrl.signal,
          chatId,
          toolCallId: inspected.id,
        });
        timing.end('ask', askStarted, { id: inspected.id });
        if (!content.startsWith('Error:')) progress.reset();
        publish({
          type: 'tool_result',
          name: ASK_QUESTION_TOOL_NAME,
          id: inspected.id,
          content,
          ...(content.startsWith('Error:') ? { isError: true } : {}),
        });
        outcomes.push({ toolCall, result: { content } });
        continue;
      }
      if (inspected.name !== reportToolName) {
        otherCalls.push(toolCall);
        continue;
      }
      const parsed = runParseReport(inspected.arguments, options.parseReport);
      if (parsed.ok) {
        captured = parsed.result;
        const content = 'Outcome recorded.';
        publish({
          type: 'tool_result',
          name: reportToolName,
          id: inspected.id,
          content,
        });
        outcomes.push({ toolCall, result: { content } });
      } else {
        publish({
          type: 'tool_result',
          name: reportToolName,
          id: inspected.id,
          content: parsed.error,
          isError: true,
        });
        outcomes.push({ toolCall, result: { content: parsed.error } });
      }
    }

    if (captured) {
      for (const toolCall of otherCalls) {
        const { name, id } = inspectToolCall(toolCall);
        const content = 'Skipped because this batch included a final report.';
        publish({ type: 'tool_result', name, id, content });
        outcomes.push({ toolCall, result: { content } });
      }
      return outcomes;
    }

    if (otherCalls.length === 0) return outcomes;
    const execute = async (name, args, ctx) => {
      if (transcriptFailure) throw transcriptFailure;
      const discovery = name === CALL_MCP_TOOL_NAME ? cliMcpTools : name === CALL_DEFERRED_TOOL_NAME ? deferredTools : null;
      if (discovery) {
        const call = discovery.resolveCall(args);
        if (call.error) return { content: call.error };
        name = call.name;
        args = call.arguments;
      }
      // Permission checks and execution see the replacement, never the retired name.
      ({ name, args } = resolveRetiredToolCall(name, args));
      if (typeof options.execute === 'function') {
        // The inner loop's arg adjustments (read budget) apply here because this
        // execute replaces the one the loop passed.
        const execArgs = typeof batchOptions?.prepareArgs === 'function'
          ? batchOptions.prepareArgs(name, args)
          : args;
        const started = timing.start();
        try {
          const result = await options.execute(name, execArgs, { toolCallId: ctx.toolCallId, chatId, cwd });
          const warning = progress.note(name, result, execArgs);
          return warning ? { ...result, content: `${result.content}\n\n${warning}` } : result;
        } finally { timing.end('tool', started, { name, id: ctx.toolCallId }); }
      }
      return { content: '' };
    };

    const seenToolResultIds = new Set();
    const emitOutcome = (outcome) => {
      const event = toolResultEventFromOutcome(outcome);
      if (!event) return;
      const id = event.id;
      if (id) {
        if (seenToolResultIds.has(id)) return;
        seenToolResultIds.add(id);
      }
      publish(event);
    };

    const batchStarted = timing.start();
    let rest;
    try { rest = await deps.runHeadlessToolBatch({
      ...batchOptions,
      toolCalls: otherCalls,
      pauseGate: options.pauseGate,
      execute,
      onToolDone: (outcome) => {
        emitOutcome(outcome);
        if (typeof batchOptions.onToolDone === 'function') batchOptions.onToolDone(outcome);
      },
    }); } finally { timing.end('tool_batch', batchStarted, { count: otherCalls.length }); }
    if (Array.isArray(rest)) {
      for (const outcome of rest) emitOutcome(outcome);
      outcomes.push(...rest);
    }
    return outcomes;
  };

  const effortOption = model.options?.reasoningEffort;
  const thinkingOption = model.options?.thinkingMode === 'on' || model.options?.thinkingMode === 'off'
    ? model.options.thinkingMode
    : effortOption ? (effortOption === 'off' ? 'off' : 'on') : undefined;
  const thinking = thinkingOption === 'on' || thinkingOption === 'off'
    ? { mode: thinkingOption, ...(Object.hasOwn(model.options, 'thinkingBudgetTokens')
      ? { budgetTokens: model.options.thinkingBudgetTokens } : {}) }
    : model.thinking;
  const wrappedDeps = {
    ...deps,
    transcriptStore: transcript,
    postChatCompletions: countedPost,
    runHeadlessToolBatch: interceptingBatch,
    resolveSamplerPreset: (input) =>
      model.sampler ?? deps.resolveSamplerPreset(input),
    resolveThinkingMode: (input) =>
      thinking?.mode
        ? { mode: thinking.mode }
        : deps.resolveThinkingMode(input),
    resolveThinkingBudgetTokens: (input) =>
      thinking && 'budgetTokens' in thinking
        ? { budgetTokens: thinking.budgetTokens ?? null }
        : deps.resolveThinkingBudgetTokens(input),
  };

  let lastDelta = '';
  let lastThinking = '';
  let lastStreamingTool = '';
  let lastToolProgressAt = 0;
  /** @type {string | null} */
  let lastPhase = null;
  let lastSnapshot = null;
  let lastSnapshotShift = 0;

  const runner = createTurnRunner(wrappedDeps);

  /** @type {Array<Record<string, number>>} */
  const usageSegments = [];
  /** @type {Record<string, number> | undefined} */
  let usage;
  /** @type {import('../../src/agents/types').SubAgentRunnerOutput | null} */
  let ran = null;

  /**
   * @param {import('./run-turn').TurnResult} result
   * @returns {import('./run-turn').TurnResult}
   */
  const withUsage = (result) => {
    if (!usage && usageSegments.length > 0) usage = sumUsageSegments(usageSegments);
    return usage ? { ...result, usage } : result;
  };

  try {
    if (transcript && thinking?.mode) {
      transcript.setMeta(chatId, { thinkingMode: thinking.mode });
    }
    if (transcript && Object.hasOwn(model, 'options')) {
      // An explicit empty options snapshot clears a previous turn's override.
      transcript.setMeta(chatId, { reasoningEffort: model.options?.reasoningEffort ?? null });
    }
    ran = await runner.run({
      runId: chatId,
      type: 'turn',
      task: openingSeed,
      systemPrompt,
      tools,
      refreshRoundConfig: async () => {
        const started = timing.start();
        try {
          const updated = await options.refreshRoundConfig?.();
          if (!updated) return null;
          if (Object.hasOwn(updated, 'cliTurnContext')) options.cliTurnContext = updated.cliTurnContext;
          catalog = resolveTurnTools(updated.tools, {
            reportToolName: options.reportToolName,
            injectReportTool: options.injectReportTool,
            ask: options.ask,
          });
          const next = createToolExposure(catalog, { ...exposureOptions, alwaysLoaded });
          // Discovery and permission follow the live catalog. The advertised list
          // is replaced only when its own tools change (a core tool turned off),
          // never because a deferred tool or MCP server appeared: that would
          // invalidate the cached prompt for nothing search_tools can't reach.
          ({ deferredTools, cliMcpTools } = next);
          const names = list => list.map(tool => tool.function.name).filter(name => name !== RECALL_HISTORY_TOOL_NAME).join('\n');
          if (names(next.tools) !== names(tools)) {
            tools = next.tools;
            if (recallActive) tools = withRecallTool(tools);
          }
          return { systemPrompt: updated.systemPrompt, tools };
        } finally { timing.end('refresh_config', started); }
      },
      priorRowIds,
      compaction: Object.hasOwn(options, 'compaction') ? options.compaction : storedCompaction ?? null,
      resolveRowId: (position) => positionRowIds.get(position) ?? undefined,
      bindRecallRows: (read) => {
        recallRows = read;
      },
      onCompaction: (event) => {
        transcript?.setCompaction?.(chatId, event.checkpoint);
        if (!recallActive) {
          recallActive = true;
          // Same array the loop sends as `body.tools`; callable from the next request.
          withRecallTool(tools);
        }
        try {
          options.onCompaction?.(event);
        } catch {
        }
      },
      providerId: model.providerId,
      modelId: model.id,
      parentChatId: chatId,
      contextBudget: limits.contextBudget,
      modelContextLimit: limits.modelContextLimit,
      providerWaitMs: limits.providerWaitMs,
      maxRepeatedToolCalls: limits.maxRepeatedToolCalls,
      // Agent CLIs keep their own transcript; a stub there points at nothing.
      dedupeUnchangedReads: apiKind !== 'agent-cli-v1',
      onNudge: kind => timing.end(`nudge_${kind}`, timing.start(), { category: 'nudge' }),
      signal: combinedSignal,
      toolExecuteContext: { chatId, cwd },
      priorMessages,
      nudgeToolUse: options.nudgeToolUse,
      finalizeStructuredOutcome: options.finalizeStructuredOutcome,
      reportToolName: injection.inject ? reportToolName : null,
      getReportedSummary: () => captured ? ('summary' in captured ? captured.summary : '') : undefined,
      summarySchema: options.summarySchema,
      executeTool: async (name, args, ctx) => {
        if (transcriptFailure) throw transcriptFailure;
        if (typeof options.execute === 'function') {
          return options.execute(name, args, {
            toolCallId: ctx?.toolCallId,
            chatId,
            cwd,
          });
        }
        return { content: '' };
      },
      onMessagesChange: (messages, meta) => {
        const syncStarted = timing.start();
        try {
          const rowShift = Number.isFinite(meta?.rowShift) ? meta.rowShift : 0;
          if (!isContinueTurn && !canonicalPersistence) {
            persistNewMessages(transcript, chatId, messages, { rowShift, onAppended: noteAppended });
          } else if (meta?.settled === true && Array.isArray(messages)) {
            persistNewMessages(transcript, chatId, messages, {
              from: persistCursor,
              rowShift,
              onAppended: noteAppended,
            });
            persistCursor = messages.length + rowShift;
            lastSnapshot = messages;
            lastSnapshotShift = rowShift;
          }
          if (!Array.isArray(messages) || messages.length === 0) return;
          const last = messages[messages.length - 1];
          if (last?.role !== 'assistant') return;
          const text = typeof last.content === 'string' ? last.content : '';
          if (!text || text === lastDelta) return;
          if (!firstProse && requestStarted !== null) {
            firstProse = true;
            timing.end('first_prose_delta', requestStarted, { index: completionCount - 1, category: 'provider_wait' });
          }
          lastDelta = text;
          publish({ type: 'delta', text });
        } catch (error) {
          // Settled snapshots may arrive from the inner runner's microtask.
          // The persistence latch already aborted work; surface it from runTurn,
          // rather than leaking an uncaught exception from that queued callback.
          if (!transcriptFailure) throw error;
        } finally { transcriptSyncMs += timing.start() - syncStarted; }
      },
      onTurnEvent: (event) => {
        if (event.type === 'round_start') {
          lastDelta = ''; lastThinking = ''; lastStreamingTool = ''; lastPhase = '';
          if (roundEnded === null) timing.end('setup', turnStarted);
          if (roundEnded !== null) timing.end('between_rounds', roundEnded, { index: event.index });
          roundStarted = timing.start();
        }
        if (event.type === 'round_end' && roundStarted !== null) {
          if (event.text) timing.end('final_prose', roundStarted, { index: event.index, category: 'milestone' });
          timing.end('transcript_sync', timing.start() - transcriptSyncMs, { index: event.index });
          transcriptSyncMs = 0;
          timing.end('model_round', roundStarted, { index: event.index });
          roundEnded = timing.start();
          roundStarted = null;
        }
        if (event.type === 'response_restart') { lastDelta = ''; lastThinking = ''; lastStreamingTool = ''; }
        publish(event);
      },
      steerSignal: options.steerSignal,
      isRunningCommand: options.isRunningCommand,
      settleCommand: rawTranscript?.settleCommand
        ? (rowId, message) => persist(() => rawTranscript.settleCommand(chatId, rowId, message))
        : undefined,
      onRoundBoundary:
        typeof options.onRoundBoundary === 'function'
          ? () => {
              try {
                const boundary = options.onRoundBoundary();
                const spliced = normalizeRoundBoundaryRows(Array.isArray(boundary) ? boundary : boundary?.messages)
                  .map(message => projectUserContent(message, { vision: model.vision !== false }));
                if (spliced.length === 0) return null;
                if (!Array.isArray(boundary) && Array.isArray(boundary?.rowIds)) {
                  spliced.forEach((_, index) => noteAppended(persistCursor + index, boundary.rowIds[index] ?? -1));
                }
                if (isContinueTurn) persistCursor += spliced.length;
                return spliced;
              } catch (error) {
                if (canonicalPersistence) {
                  return persist(() => { throw error; });
                }
                return null;
              }
            }
          : undefined,
      onUsage: (segment) => {
        if (segment && typeof segment === 'object') usageSegments.push(segment);
      },
      onLiveActivity: (activity) => {
        const phase = activity?.phase;
        if (
          (phase === 'generating' || phase === 'thinking' || phase === 'tools') &&
          phase !== lastPhase
        ) {
          lastPhase = phase;
          publish({ type: 'phase', phase });
        }
        const thinking = activity?.partialReasoning;
        if (typeof thinking === 'string' && thinking && thinking !== lastThinking) {
          if (!firstReasoning && requestStarted !== null) {
            firstReasoning = true;
            timing.end('first_reasoning_delta', requestStarted, { index: completionCount - 1, category: 'provider_wait' });
          }
          lastThinking = thinking;
          publish({ type: 'thinking', text: thinking,
            ...(activity.reasoningFormat === 'summary' ? { reasoningFormat: 'summary' } : {}) });
        }
        const toolName =
          typeof activity?.currentToolName === 'string'
            ? activity.currentToolName.trim()
            : '';
        const args = options.streamToolProgress ? activity?.streamingArguments : undefined;
        const now = performance.now();
        if (toolName && (toolName !== lastStreamingTool ||
            (typeof args === 'string' && now - lastToolProgressAt >= 250))) {
          lastStreamingTool = toolName;
          lastToolProgressAt = now;
          // Never forward partial argument bodies to presentation subscribers.
          const fullChars = activity?.streamingArgumentChars;
          const progress = typeof args === 'string'
            ? { argumentChars: Number.isFinite(fullChars) ? fullChars : args.length } : {};
          if (toolName === 'save_file' && typeof args === 'string') {
            const path = /^\s*\{\s*"path"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(args.slice(0, 512));
            if (path) {
              try { progress.fileName = JSON.parse(path[1]).split(/[\\/]/).pop().replace(/[\x00-\x1f\x7f]/g, '').slice(0, 120); }
              catch { /* Incomplete or invalid JSON still has a useful size. */ }
            }
          }
          publish({ type: 'tool_streaming', name: toolName, ...progress });
        }
      },
    });
    if (transcriptFailure) throw transcriptFailure;
    if (ran?.usage) usage = ran.usage;
  } catch (err) {
    if (transcriptFailure) return withUsage({
      outcome: 'crashed', error: errorMessage(transcriptFailure),
      failure: { code: 'transcript_persistence_failed' },
    });
    if (err?.[TURN_TIMEOUT] || timeoutCtrl.signal.aborted) {
      return withUsage({ outcome: 'timeout' });
    }
    if (options.signal?.aborted && isAbortError(err)) {
      return withUsage({ outcome: 'crashed', error: 'aborted' });
    }
    return withUsage({
      outcome: 'crashed',
      error: errorMessage(err),
      ...(err?.failure || err?.statusCode || err?.code ? { failure: err.failure ?? { status: err.statusCode, code: err.code } } : {}),
      ...(err?.quotaExceeded ? { quotaExceeded: true } : {}),
      // The runner already waited out `limits.providerWaitMs`; callers treat this
      // as an interruption, not the agent's failure.
      ...(isProviderUnreachableError(err) ? { providerUnreachable: true } : {}),
    });
  } finally {
    if (!transcriptFailure && (isContinueTurn || canonicalPersistence) && lastSnapshot) {
      try {
        persistNewMessages(transcript, chatId, lastSnapshot, {
          from: persistCursor,
          rowShift: lastSnapshotShift,
          onAppended: noteAppended,
        });
      } catch (error) {
        if (!transcriptFailure) throw error;
      }
    }
    unsubscribePause?.();
    if (wallTimer) clearTimeout(wallTimer);
    if (roundStarted !== null) timing.end('model_round_incomplete', roundStarted);
    if (transcriptSyncMs > 0) timing.end('transcript_sync', timing.start() - transcriptSyncMs);
    if (canonicalPersistence && !transcriptFailure) timing.end('transcript_durable', turnStarted, { category: 'milestone' });
    timing.end('turn', turnStarted);
    // A final settled append can fail after a report was captured. Durable
    // failure must win over every earlier success/timeout return.
    if (transcriptFailure) return withUsage({ outcome: 'crashed', error: errorMessage(transcriptFailure),
      failure: { code: 'transcript_persistence_failed' } });
  }

  if (captured) return withUsage(captured);
  if (timeoutCtrl.signal.aborted) return withUsage({ outcome: 'timeout' });
  // Compact that cannot shrink used to fall through as a quiet success.
  if (ran?.contextBudgetExhausted) {
    const error =
      typeof ran.summary === 'string' && ran.summary.trim()
        ? ran.summary.trim()
        : SUB_AGENT_CONTEXT_BUDGET_ERROR;
    return withUsage({ outcome: 'crashed', error, ...(ran.contextShortfall ? { failure: ran.contextShortfall } : {}) });
  }
  return withUsage({ outcome: 'no_report' });
}
