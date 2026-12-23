import type { RunnerDeps } from './adapters';
import type { TranscriptMessage, TranscriptStore } from './transcript-store';

export interface RoundContextUsage {
  used: number;
  limit: number | null;
  isEstimate: boolean;
  compressAtTokens?: number | null;
  /** Transcript length at the time of the persisted measurement. */
  historyLength?: number;
}

export interface TurnUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  total_tokens?: number;
  [key: string]: number | undefined;
}

export type TurnResult =
  | { outcome: 'pass'; summary: string; evidence: string[]; checks?: Array<{ id: string; outcome: string; evidence: string[] }>; usage?: TurnUsage }
  | { outcome: 'fail'; summary: string; blockers: string[]; usage?: TurnUsage }
  | { outcome: 'blocked'; summary: string; needs: string[]; prerequisites?: Array<Record<string, unknown>>; usage?: TurnUsage }
  | { outcome: 'no_report'; usage?: TurnUsage }
  | { outcome: 'crashed'; error: string; providerUnreachable?: true; failure?: Record<string, unknown>; quotaExceeded?: boolean; usage?: TurnUsage }
  | { outcome: 'timeout'; usage?: TurnUsage };

export type AttemptResult = TurnResult;

export type TurnPhase = 'generating' | 'thinking' | 'tools' | 'waiting_for_capacity';
/** A CLI provider whose every slot is busy; the round waits for one. */
export interface TurnCapacityWait { cli: string; limit: number | null; ahead: number }

  export type TurnEvent =
    | { type: 'runner_timing'; startedAt: number; at: number; stage: string; durationMs: number; clockId?: string; startOffsetMs?: number; endOffsetMs?: number; correlationId?: string; category?: string; name?: string; id?: string; index?: number; count?: number }
  | ({ type: 'context_usage' } & RoundContextUsage)
  | { type: 'response_restart'; warning: string }
  | { type: 'loading_model' }
  | { type: 'model_selected'; providerId: string; modelId: string; routerId?: string; reasoning?: string; reasoningStatus?: string }
  | { type: 'delta'; text: string }
  | { type: 'thinking'; text: string; reasoningFormat?: 'summary' }
  | { type: 'tool_streaming'; name: string; argumentChars?: number; fileName?: string }
  | { type: 'tool_call'; name: string; id?: string; arguments?: unknown }
  | {
      type: 'tool_result';
      name: string;
      id?: string;
      content: string;
      attachments?: unknown[];
      codeChange?: unknown;
      isError?: boolean;
    }
  | { type: 'phase'; phase: TurnPhase; capacity?: TurnCapacityWait }
  | { type: 'reasoning_end' }
  | {
      type: 'stream_meta';
      contextUsage?: RoundContextUsage;
      usage?: Record<string, number>;
      stats?: Record<string, unknown>;
      runtime?: unknown;
      model?: string;
      finishReason?: string;
    }
  | {
      /** A compaction checkpoint was taken (or advanced) before a request. */
      type: 'context_compaction';
      trigger: 'auto' | 'overflow' | 'manual';
      foldThroughRow: number | null;
      elideThroughRow: number | null;
      droppedTurns: number;
      droppedRounds: number;
      elidedRows: number;
      truncated: boolean;
      tokensBefore: number;
      tokensAfter: number;
      summary: string;
    }
  | { type: 'round_start'; index: number }
  | {
      type: 'round_end';
      index: number;
      text: string;
      reasoning: string;
      reasoningFormat?: 'summary';
      reasoningBlocks?: import('../../src/types').AnthropicThinkingBlock[];
      toolCallCount: number;
      usage?: Record<string, unknown>;
      stats?: Record<string, unknown>;
      runtime?: unknown;
      finishReason?: string;
      t0: number;
      tFirst: number | null;
      tEnd: number;
    };

export interface TurnModel {
  providerId: string;
  id: string;
  /** Validated support for persisted user image bytes. Unknown is text-only. */
  vision?: boolean;
  /** Captured per-execution options; live model validation happens at admission. */
  options?: import('../chats/contracts').ModelOptions;
  /** Do not substitute a role fallback for an explicitly named model. */
  exactModel?: boolean;
  sampler?: { preset: Record<string, unknown>; maxTokens: number };
  thinking?: { mode: 'on' | 'off'; budgetTokens?: number | null };
}

export interface TurnLimits {
  /** Build-only evidence-gathering guard; read-only review callers leave this off. */
  progressGuard?: boolean;
  /** Tool calls between confirmed edits before a checkpoint is required (default 48). */
  investigationCalls?: number;
  maxTurns?: number;
  wallClockMs?: number;
  contextBudget?: unknown;
  modelContextLimit?: number | null;
  /** How long to keep retrying while the model server refuses connections. Default 0. */
  providerWaitMs?: number;
  /** End the turn (crashed) once one tool call+result pair repeats this often. Default: warn only. */
  maxRepeatedToolCalls?: number;
}

export type ParseReportResult =
  | { ok: true; result: TurnResult }
  | { ok: false; error: string };

export type ParseReport = (raw: unknown) => ParseReportResult;

export interface TurnToolDefinition {
  type: 'function';
  function: {
    name: string;
    description?: string;
    parameters?: Record<string, unknown>;
  };
}

export type TurnSeedKind = 'isolated' | 'continue';

export interface MessagesChangeMeta {
  settled: boolean;
  /**
   * Rows removed minus rows inserted by in-place rewrites (context trim, image
   * prune, tool-pair repair, system unshift). Snapshot index `i` is transcript
   * position `i + rowShift`; index-aligned persistence must add it back.
   */
  rowShift?: number;
}

/** Payload of {@link RunTurnOptions.onCompaction}. */
export interface TurnCompactionEvent {
  checkpoint: import('./compaction/index').CompactionCheckpoint;
  droppedTurns: number;
  droppedRounds: number;
  elidedRows: number;
  truncated: boolean;
  tokensBefore: number;
  tokensAfter: number;
}

export interface RunTurnOptions {
  chatId: string;
  seed: string;
  messages?: TranscriptMessage[];
  /** Transcript-store id of each row in `messages` (chat history index in main chat). */
  messageRowIds?: Array<number | null>;
  /**
   * Latest persisted checkpoint. The opening transcript is projected through it
   * and `recall_history` is offered from the first request.
   */
  compaction?: import('./compaction/index').CompactionCheckpoint | null;
  /** A checkpoint was taken mid-turn. Persist it; never rewrite the transcript. */
  onCompaction?: (event: TurnCompactionEvent) => void;
  /**
   * Answer a `recall_history` call. Defaults to the in-memory BM25 over
   * `entries` (the unprojected rows); main chat fuses in the SQLite FTS ranking.
   */
  recallHistory?: (input: {
    args: unknown;
    entries: Array<{ id: number; row: unknown }>;
  }) => string | Promise<string>;
  seedKind?: TurnSeedKind;
  tools: TurnToolDefinition[];
  /** Opt into API search_tools discovery. CLI MCP schemas always use stable discovery/call tools. */
  lazyTools?: boolean;
  /** Schemas to expose immediately when lazy discovery is enabled, if present in the catalog. */
  alwaysLoadedToolNames?: string[];
  model: TurnModel;
  onEvent?: (event: TurnEvent) => void;
  /** Include throttled argument sizes for live presentation subscribers. */
  streamToolProgress?: boolean;
  cwd?: string;
  transcript?: TranscriptStore;
  pauseGate?: import('./pause-gate').PauseGate;
  signal?: AbortSignal;
  limits?: TurnLimits;
  deps: RunnerDeps;
  reportToolName?: string | null;
  injectReportTool?: boolean;
  parseReport?: ParseReport;
  systemPrompt?: string;
  /** Explicit current-turn data for managed CLI conversations. */
  cliTurnContext?: string;
  /**
   * Context for this turn only (retrieved code map, documents, surface data,
   * goal and date notes). Sent ahead of the turn's opening user message on
   * every request of the turn, never persisted, so earlier history and the
   * system prompt stay byte-identical for the provider's prompt cache.
   */
  turnContext?: string;
  ask?: AskCapability | null;
  askTimeoutMs?: number;
  nudgeToolUse?: boolean;
  finalizeStructuredOutcome?: boolean;
  summarySchema?: string;
  /** One-shot human admission notification, renewed by onRoundBoundary. */
  steerSignal?: () => AbortSignal;
  isRunningCommand?: (id: string) => boolean;
  onRoundBoundary?: () => TranscriptMessage[] | { messages: TranscriptMessage[]; rowIds: Array<number | null> } | null;
  refreshRoundConfig?: () => Promise<{ systemPrompt: string; cliTurnContext?: string; tools: TurnToolDefinition[] } | null>;
  execute?: (
    name: string,
    args: unknown,
    ctx: { toolCallId: string; chatId: string; cwd?: string },
  ) => Promise<{ content: string }>;
}

export const DEFAULT_REPORT_TOOL_NAME: 'report_outcome';
export const ASK_QUESTION_TOOL_NAME: 'ask_question';
export const DEFAULT_ASK_TIMEOUT_MS: number;
export const ASK_QUESTION_UNAVAILABLE_ERROR: string;
export const ASK_QUESTION_TIMEOUT_ERROR: string;

export { buildOpeningMessages, buildOpeningTranscript } from './opening-messages';

export function resolveTurnTools(
  tools: TurnToolDefinition[] | undefined,
  options?: {
    reportToolName?: string | null;
    injectReportTool?: boolean;
    ask?: AskCapability | null;
  },
): TurnToolDefinition[];

export interface AskCapability {
  ask(
    question: unknown,
    ctx: { signal: AbortSignal; chatId: string; toolCallId?: string },
  ): Promise<unknown>;
}

export function runTurn(options: RunTurnOptions): Promise<TurnResult>;
