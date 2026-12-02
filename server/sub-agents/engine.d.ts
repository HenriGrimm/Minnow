import type { AgentsState, Desired } from './types';

export const DEFAULT_TICK_MS: number;
export const systemClock: {
  now: () => number;
  setTimer: (fn: () => void, ms: number) => unknown;
  clearTimer: (handle: unknown) => void;
};

export interface Effector {
  /** Reattach verified suspended attempts to their existing journaled identities. */
  reattach?(state: AgentsState): Promise<Array<{ handle: AttemptHandle; desired: Desired }>>;
  inspect(): Array<{ taskId: string | null; role: string; attemptId: string; handle?: unknown }>;
  start(desired: Desired, options?: { signal?: AbortSignal }): Promise<{ deferred: true; reason?: string } | AttemptHandle>;
  /** Release a prepared execution only after attempt.started is durable. */
  onStarted?(handle: AttemptHandle, desired: Desired): void | Promise<void>;
  stop(attemptId: string): Promise<void>;
  onEnd?(handler: (end: AttemptEnd) => Promise<void> | void): void;
  preflight?(options?: { signal?: AbortSignal }): Promise<void>;
}

export interface AttemptHandle {
  attemptId: string;
  deferred?: false;
  executionId?: string;
  commandId?: string;
  model?: { providerId: string; id: string };
}

export interface AttemptEnd {
  executionId?: string;
  resultMessageId?: string;
  resolvedModel?: { providerId: string; id: string };
  attemptId: string;
  taskId: string | null;
  role: string;
  outcome: string;
  summary?: string;
  evidence?: Record<string, unknown>;
  usage?: Record<string, number>;
}

/**
 * Fold + scheduler + the predicates a tick calls.
 */
export interface Graph {
  foldInto(state: AgentsState, events: Iterable<unknown>): AgentsState;
  plan(state: AgentsState): Desired[];
  impliedEvents?(state: AgentsState): Record<string, unknown>[];
  isAgentRole?(role: string): boolean;
  isAlreadyEnded?(state: AgentsState, attemptId: string): boolean;
  reapVanished?(state: AgentsState, live: Set<string>, buffered: Set<string>, now?: number): Record<string, unknown>[];
  eventsForStart(want: Desired, handle: AttemptHandle): Record<string, unknown>[];
  eventsForAttemptEnd(
    end: AttemptEnd,
    ctx: { id: string; state: AgentsState; now?: number },
  ): Promise<Record<string, unknown>[]> | Record<string, unknown>[];
  defaultConcurrency?: number;
}

export interface EngineJournal {
  loadState(id: string): Promise<AgentsState>;
  readHighestSeq(id: string): Promise<number>;
  appendEvent(id: string, event: Record<string, unknown>, options?: { now?: () => number; idempotencyKey?: string }): Promise<Record<string, unknown>>;
  appendEvents(id: string, events: Record<string, unknown>[], options?: { now?: () => number }): Promise<Record<string, unknown>[]>;
}

export interface CreateEngineOptions {
  boardId: string;
  effector: Effector;
  graph: Graph;
  clock?: typeof systemClock;
  tickMs?: number;
  journal: EngineJournal;
}

export interface Engine {
  load(): Promise<void>;
  getState(): AgentsState;
  getHighestSeq(): number;
  append(events: Record<string, unknown>[], options?: { idempotencyKey?: string }): Promise<Record<string, unknown>[]>;
  preflight(): Promise<void>;
  getStartFailures(): Array<{
    role: string;
    taskId: string | null;
    consecutive: number;
    message: string;
  }>;
  tick(): Promise<void>;
  subscribe(handler: (event: Record<string, unknown>) => void): () => void;
  dispose(): void;
}

export function createEngine(options: CreateEngineOptions): Engine;

export function getEngine(
  boardId: string,
  makeEffector: () => Effector,
  options: Omit<CreateEngineOptions, 'boardId' | 'effector'> & { namespace?: string },
): Promise<Engine>;

export function peekEngine(boardId: string, namespace?: string): Engine | undefined;

export function disposeEngines(boardId?: string, namespace?: string): void;
