/** Reconciles journaled sub-agent runs with live attempts. */
import { emitError } from './live-events.js';

// ── Clock ────────────────────────────────────────────────────────────────────

/** How often the safety-net tick fires. */
export const DEFAULT_TICK_MS = 5_000;

/** Clock used by the engine. Tests can replace it. */
export const systemClock = {
  now: () => Date.now(),
  /**
   * @param {() => void} fn
   * @param {number} ms
   * @returns {unknown}
   */
  setTimer: (fn, ms) => setTimeout(fn, ms),
  /** @param {unknown} handle */
  clearTimer: (handle) => clearTimeout(/** @type {NodeJS.Timeout} */ (handle)),
};

/**
 * True when two attempts share the same task and role.
 * @param {{ taskId: string | null, role: string }} a
 * @param {{ taskId: string | null, role: string }} b
 * @returns {boolean}
 */
function sameWork(a, b) {
  return a.role === b.role && (a.taskId ?? null) === (b.taskId ?? null);
}

// ── Engine ───────────────────────────────────────────────────────────────────

/**
 * Create the engine for one journaled run.
 * @param {{
 *   boardId: string,
 *   effector: import('./engine').Effector,
 *   graph: import('./engine').Graph,
 *   clock?: typeof systemClock,
 *   tickMs?: number,
 *   journal: import('./engine').EngineJournal,
 * }} options
 */
export function createEngine(options) {
  const { boardId, effector, graph, journal } = options;
  const clock = options.clock ?? systemClock;
  const tickMs = options.tickMs ?? DEFAULT_TICK_MS;

  /** @type {any} */
  let state = null;
  let highestSeq = 0;
  /** @type {unknown} */
  let timer = null;
  let ticking = false;
  let dirty = false;
  let disposed = false;

  /** @type {Set<(event: Record<string, unknown>) => void>} */
  const subscribers = new Set();

  /** @type {Set<string>} */
  const journaledStarts = new Set();

  /** @type {Map<string, import('./engine').AttemptEnd>} */
  const bufferedEnds = new Map();

  /** @type {Map<string, { consecutive: number, message: string }>} */
  const startFailures = new Map();
  let checkingPreflight = 0;
  const startControllers = new Map();
  let setupOperation = null;
  let setupFailure = null;

  /** One owned preflight at a time. */
  function runPreflight() {
    if (setupFailure) return Promise.reject(setupFailure);
    if (setupOperation) return setupOperation.promise;
    const controller = new AbortController();
    const operation = { controller, promise: null };
    setupOperation = operation;
    checkingPreflight++;
    // Defer entry until the operation's promise is available to Stop/subscribers.
    operation.promise = Promise.resolve().then(async () => {
      controller.signal.throwIfAborted();
      const result = await effector.preflight?.({ signal: controller.signal });
      controller.signal.throwIfAborted();
      return result;
    }).catch((error) => {
      if (error?.code === 'recovery_required') setupFailure = error;
      if (controller.signal.aborted && !setupFailure) throw controller.signal.reason;
      throw error;
    }).finally(() => {
      checkingPreflight--;
      if (setupOperation === operation) {
        setupOperation = null;
      }
    });
    return operation.promise;
  }

  /**
   * @param {Record<string, unknown>[]} events
   * @returns {Promise<Record<string, unknown>[]>}
   */
  async function append(events, options = {}) {
    if (disposed || events.length === 0) return [];
    if (options.idempotencyKey && events.length !== 1) throw new Error('An idempotent journal append requires exactly one event');
    let stamped;
    try {
      stamped = events.length === 1
        ? [await journal.appendEvent(boardId, events[0], { now: clock.now, ...(options.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}) })]
        : await journal.appendEvents(boardId, events, { now: clock.now });
    } catch (error) {
      // A failed batch may have persisted a valid prefix. Reconcile that prefix
      // before another decision, rather than continuing from stale memory.
      state = await journal.loadState(boardId);
      highestSeq = await journal.readHighestSeq(boardId);
      throw error;
    }
    graph.foldInto(state, stamped);
    highestSeq = Math.max(highestSeq, Number(stamped[stamped.length - 1].seq) || 0);
    for (const event of stamped) {
      for (const subscriber of subscribers) {
        try {
          subscriber(event);
        } catch {
        }
      }
    }
    if (wantsTicking()) startTimer();
    return stamped;
  }

  /**
   * Journal decisions the current state already implies.
   * @returns {Promise<boolean>}
   */
  async function journalImpliedDecisions() {
    const implied = graph.impliedEvents;
    if (!implied) return false;
    let wroteAnything = false;
    for (let round = 0; round < 1000; round += 1) {
      const decisions = implied(state) ?? [];
      if (decisions.length === 0) return wroteAnything;
      await append(decisions);
      wroteAnything = true;
    }
    return wroteAnything;
  }

  /** @returns {Promise<void>} */
  async function runOnce() {
    if (disposed || !state) return;
    if (checkingPreflight || setupFailure) return;
    if (state.status === 'running') await journalImpliedDecisions();

    if (await reapVanished(effector.inspect())) {
      dirty = true;
      return;
    }

    const desired = graph.plan(state);
    const actual = effector.inspect();

    for (const running of actual) {
      if (!desired.some((d) => sameWork(d, running))) {
        await effector.stop(running.attemptId);
      }
    }

    for (const want of desired) {
      if (disposed) return;
      if (!graph.plan(state).some((current) => sameWork(current, want))) continue;
      if (actual.some((r) => sameWork(want, r))) continue;
      await startAttempt(want);
    }
  }

  /**
   * Journal crashed for attempts the journal still has open but inspect() no longer sees.
   * @param {Array<{ attemptId: string }>} actual
   * @returns {Promise<boolean>}
   */
  async function reapVanished(actual) {
    if (!state || !graph.reapVanished) return false;
    const live = new Set(actual.map((r) => r.attemptId));
    const ended = graph.reapVanished(state, live, new Set(bufferedEnds.keys()), clock.now());
    if (!ended || ended.length === 0) return false;
    for (const event of ended) {
      const attemptId = typeof event.attemptId === 'string' ? event.attemptId : '';
      if (attemptId) journaledStarts.delete(attemptId);
    }
    await append(ended);
    return true;
  }

  /**
   * @param {string} attemptId
   * @returns {boolean}
   */
  function isAlreadyEnded(attemptId) {
    if (!state) return false;
    if (graph.isAlreadyEnded) return graph.isAlreadyEnded(state, attemptId);
    return false;
  }

  /** @param {import('./types').Desired} want */
  async function startAttempt(want) {
    const key = `${want.role}:${want.taskId ?? ''}`;
    const startController = new AbortController();
    startControllers.set(key, startController);
    let handle;
    try {
      handle = await effector.start(want, { signal: startController.signal });
    } catch (err) {
      if (err?.code === 'recovery_required') setupFailure = err;
      if (disposed || startController.signal.aborted) return;
      const message = /** @type {Error} */ (err)?.message ?? String(err);
      const consecutive = (startFailures.get(key)?.consecutive ?? 0) + 1;
      startFailures.set(key, { consecutive, message });
      emitError({ boardId, taskId: want.taskId ?? null, role: want.role, message, consecutive });
      if (consecutive === 1) {
        console.warn(
          `[orchestrator] ${boardId}: could not start ${want.role} for ${want.taskId}:`,
          message,
        );
      }
      return;
    } finally {
      if (startControllers.get(key) === startController) startControllers.delete(key);
    }
    if (handle?.deferred === true) { startFailures.delete(key); return; }
    startFailures.delete(key);

    if (disposed) {
      await effector.stop(handle.attemptId);
      return;
    }

    const events = graph.eventsForStart(want, handle);
    try {
      if (events.length > 0) await append(events);
      journaledStarts.add(handle.attemptId);
      if (typeof effector.onStarted === 'function') await effector.onStarted(handle, want);
    } catch (error) {
      // A prepared owner has not started its provider yet. Failed journal
      // commits must dispose that reservation rather than launch invisible work.
      await effector.stop(handle.attemptId);
      throw error;
    }

    const early = bufferedEnds.get(handle.attemptId);
    if (early) {
      bufferedEnds.delete(handle.attemptId);
      await handleAttemptEnd(early);
    }
  }

  /**
   * @param {import('./engine').AttemptEnd} end
   * @returns {Promise<void>}
   */
  async function handleAttemptEnd(end) {
    if (disposed || !state) return;
    if (!journaledStarts.has(end.attemptId)) {
      if (isAlreadyEnded(end.attemptId)) {
        console.warn(
          `[orchestrator] ${boardId}: ${end.role} ${end.attemptId} reported "${end.outcome}" ` +
            'after the engine had already recorded it as crashed. The effector dropped it from ' +
            'inspect() before delivering onEnd, which the Effector contract does not allow.',
        );
        return;
      }
      bufferedEnds.set(end.attemptId, end);
      return;
    }
    journaledStarts.delete(end.attemptId);
    const events = await graph.eventsForAttemptEnd(end, { id: boardId, state, now: clock.now() });
    if (disposed) return;
    if (events.length > 0) await append(events);

    await tick();
  }

  /** @returns {Promise<void>} */
  async function tick() {
    if (disposed) return;
    if (ticking) {
      dirty = true;
      return;
    }
    ticking = true;
    try {
      do {
        dirty = false;
        await runOnce();
      } while (dirty && !disposed);
    } finally {
      ticking = false;
    }
  }

  /** @returns {boolean} */
  function wantsTicking() {
    if (!state) return false;
    return state.status === 'running' || graph.plan(state).length > 0;
  }

  function startTimer() {
    if (timer !== null || disposed) return;
    const arm = () => {
      timer = clock.setTimer(() => {
        timer = null;
        return tick().catch((err) => {
          console.warn(`[orchestrator] ${boardId}: tick failed; retrying:`, err);
        }).finally(() => {
          if (wantsTicking()) startTimer();
        });
      }, tickMs);
    };
    arm();
  }

  function stopTimer() {
    if (timer === null) return;
    clock.clearTimer(timer);
    timer = null;
  }

  return {
    /** @returns {Promise<void>} */
    async load() {
      state = await journal.loadState(boardId);
      if (disposed) return;
      highestSeq = await journal.readHighestSeq(boardId);
      if (disposed) return;
      effector.onEnd?.((end) => handleAttemptEnd(end));
      // Reattach a verified suspended boundary to its existing journaled start.
      // The effector reserves ownership first; activation follows registration.
      for (const recovered of await effector.reattach?.(state) ?? []) {
        journaledStarts.add(recovered.handle.attemptId);
        await effector.onStarted?.(recovered.handle, recovered.desired);
        const early = bufferedEnds.get(recovered.handle.attemptId);
        if (early) { bufferedEnds.delete(recovered.handle.attemptId); await handleAttemptEnd(early); }
      }
      if (state.status === 'running') startTimer();
    },

    /** @returns {import('./types').AgentsState} */
    getState() {
      if (!state) throw new Error('engine not loaded');
      return state;
    },

    /** @returns {number} */
    getHighestSeq() {
      return highestSeq;
    },

    /**
     * @param {Record<string, unknown>[]} events
     * @returns {Promise<Record<string, unknown>[]>}
     */
    append(events, options) {
      return append(events, options);
    },

    /** @returns {Promise<void>} */
    async preflight() {
      await runPreflight();
    },

    /**
     * @returns {Array<{ role: string, taskId: string | null, consecutive: number, message: string }>}
     */
    getStartFailures() {
      return [...startFailures.entries()].map(([key, failure]) => {
        const cut = key.indexOf(':');
        const taskId = key.slice(cut + 1);
        return {
          role: key.slice(0, cut),
          taskId: taskId || null,
          consecutive: failure.consecutive,
          message: failure.message,
        };
      });
    },

    tick,

    /**
     * @param {(event: Record<string, unknown>) => void} handler
     * @returns {() => void}
     */
    subscribe(handler) {
      subscribers.add(handler);
      return () => subscribers.delete(handler);
    },

    /** @returns {void} */
    dispose() {
      if (disposed) return;
      disposed = true;
      setupOperation?.controller.abort();
      for (const controller of startControllers.values()) controller.abort();
      stopTimer();
      subscribers.clear();
      for (const attempt of effector.inspect()) {
        void effector.stop(attempt.attemptId).catch((err) => {
          console.warn(`[sub-agents] ${boardId}: attempt cancellation failed:`, err);
        });
      }
    },
  };
}

// ── Registry ─────────────────────────────────────────────────────────────────

const DEFAULT_ENGINE_NAMESPACE = 'agents';

/**
 * @param {string} namespace
 * @param {string} id
 * @returns {string}
 */
function engineKey(namespace, id) {
  return `${namespace}\t${id}`;
}

/**
 * @param {string} key
 * @returns {{ namespace: string, id: string }}
 */
function parseEngineKey(key) {
  const cut = key.indexOf('\t');
  if (cut === -1) return { namespace: DEFAULT_ENGINE_NAMESPACE, id: key };
  return { namespace: key.slice(0, cut), id: key.slice(cut + 1) };
}

/** @type {Map<string, Promise<ReturnType<typeof createEngine>>>} */
const engines = new Map();

/** @type {Map<string, ReturnType<typeof createEngine>>} */
const ready = new Map();

/** Engines must be cancellable even while orphan recovery is still loading. */
const instances = new Map();

/**
 * Live sub-agent engine for a parent chat, created on first use.
 * @param {string} boardId
 * @param {() => import('./engine').Effector} makeEffector
 * @param {{
 *   clock?: typeof systemClock,
 *   tickMs?: number,
 *   namespace?: string,
 *   graph: import('./engine').Graph,
 *   journal: import('./engine').EngineJournal,
 * }} options
 * @returns {Promise<ReturnType<typeof createEngine>>}
 */
export function getEngine(boardId, makeEffector, options) {
  const namespace = options.namespace ?? DEFAULT_ENGINE_NAMESPACE;
  const key = engineKey(namespace, boardId);
  const existing = engines.get(key);
  if (existing) return existing;

  const engine = createEngine({
    boardId,
    effector: makeEffector(),
    clock: options.clock,
    tickMs: options.tickMs,
    journal: options.journal,
    graph: options.graph,
  });
  instances.set(key, engine);
  const loading = engine.load().then(() => {
    if (engines.get(key) !== loading) {
      engine.dispose();
      return engine;
    }
    ready.set(key, engine);
    return engine;
  });
  engines.set(key, loading);

  loading.catch(() => {
    if (engines.get(key) === loading) {
      engine.dispose();
      engines.delete(key);
      instances.delete(key);
    }
  });

  return loading;
}

/**
 * Engine for an id if it is already loaded. Never one mid-load.
 * @param {string} boardId
 * @param {string} [namespace]
 * @returns {ReturnType<typeof createEngine> | undefined}
 */
export function peekEngine(boardId, namespace = DEFAULT_ENGINE_NAMESPACE) {
  return ready.get(engineKey(namespace, boardId));
}

/**
 * @param {string} [boardId]
 * @param {string} [namespace]
 * @returns {void}
 */
export function disposeEngines(boardId, namespace) {
  if (boardId === undefined) {
    for (const key of [...engines.keys()]) {
      const parsed = parseEngineKey(key);
      disposeEngines(parsed.id, parsed.namespace);
    }
    engines.clear();
    ready.clear();
    instances.clear();
    return;
  }
  const ns = namespace ?? DEFAULT_ENGINE_NAMESPACE;
  const key = engineKey(ns, boardId);
  instances.get(key)?.dispose();
  const loading = engines.get(key);
  if (loading) {
    void loading.then(
      (engine) => engine.dispose(),
      () => {},
    );
  }
  engines.delete(key);
  ready.delete(key);
  instances.delete(key);
}
