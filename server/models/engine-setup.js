/**
 * Download what a model's engine is missing, and nothing a person did not agree to.
 *
 * The caller names the parts it showed. When they are in place the model is
 * resolved again, because a runtime can answer a question only once it is
 * installed. If that turns up something new, it comes back as the next thing to
 * ask about, instead of being downloaded on the strength of the first yes.
 */

import { ensureLlamaServer } from './llama-runtime.js';
import { resolveEngine } from './engine-resolver.js';
import { installServer } from '../servers/manager.js';
import { ensureAssistant } from './splash/assistants.js';
import { installSplash } from './splash/runtime.js';

/** @typedef {{ id: string, phase: 'running' | 'completed' | 'failed', message: string, receivedBytes: number, totalBytes: number, error: string | null, result: any }} SetupJob */

/** @type {Map<string, { job: SetupJob, promise: Promise<any>, controller: AbortController }>} */
const jobs = new Map();
/** @type {Set<(job: SetupJob) => void>} */
const listeners = new Set();
const EMIT_MS = 200;

export function subscribeEngineSetup(listener) {
  for (const { job } of jobs.values()) listener(job);
  listeners.add(listener);
  return () => listeners.delete(listener);
}
const publish = (job) => { for (const listener of [...listeners]) { try { listener(job); } catch { /* closed stream */ } } };

const defaults = { resolve: resolveEngine, installSplash, ensureAssistant, ensureLlama: ensureLlamaServer, installMlx: () => installServer('mlx-lm') };

/**
 * @param {{ modelPath: string, libraryId?: string, engine?: string }} input
 * @param {Array<'splash' | 'llama-cpp' | 'mlx-lm' | 'assistant'>} approved Parts the person agreed to.
 */
export function setUpEngine(input, approved, explicitDeps = {}) {
  const deps = { ...defaults, ...explicitDeps };
  const id = input.libraryId || input.modelPath;
  const running = jobs.get(id);
  if (running?.job.phase === 'running') return running.promise;

  const controller = new AbortController();
  /** @type {SetupJob} */
  const job = { id, phase: 'running', message: 'Preparing', receivedBytes: 0, totalBytes: 0, error: null, result: null };
  let emittedAt = 0;
  const update = (patch, force = true) => {
    Object.assign(job, patch);
    if (!force && Date.now() - emittedAt < EMIT_MS) return;
    emittedAt = Date.now();
    publish({ ...job });
  };
  const allowed = new Set(approved);

  const run = async () => {
    let resolution = await deps.resolve(input);
    const initial = [...resolution.missing, ...(resolution.offer?.missing ?? [])]
      .find((part) => part.kind === 'assistant');
    // Each pass installs one part. There are at most two: a runtime, then an assistant.
    for (let step = 0; step < 4; step += 1) {
      controller.signal.throwIfAborted();
      const wanted = [...(resolution.ready ? [] : resolution.missing), ...(resolution.offer?.missing ?? [])];
      const part = wanted.find((entry) => allowed.has(entry.kind === 'assistant' ? 'assistant' : entry.engine));
      if (!part) break;
      // A header hint may disagree with the newly installed runtime. Ask again
      // before downloading a different assistant or exceeding the quoted size.
      if (part.kind === 'assistant' && initial && (part.repo !== initial.repo || part.bytes !== initial.bytes)) break;
      const known = wanted.filter((entry) => allowed.has(entry.kind === 'assistant' ? 'assistant' : entry.engine))
        .reduce((sum, entry) => sum + (entry.bytes ?? 0), 0);
      update({ message: `Downloading the ${part.label}`, receivedBytes: 0, totalBytes: part.bytes ?? known });
      const onProgress = (receivedBytes, totalBytes) => update({ receivedBytes, totalBytes }, false);
      if (part.kind === 'assistant') await deps.ensureAssistant(part.repo, { signal: controller.signal, onProgress });
      else if (part.engine === 'splash') await deps.installSplash({ signal: controller.signal, onProgress });
      else if (part.engine === 'llama-cpp') await deps.ensureLlama({ reinstall: true });
      else await deps.installMlx();
      controller.signal.throwIfAborted();
      allowed.delete(part.kind === 'assistant' ? 'assistant' : part.engine);
      update({ message: 'Checking the model' });
      resolution = await deps.resolve(input);
    }
    return resolution;
  };

  const promise = run().then((result) => {
    update({ phase: 'completed', message: 'Ready', result });
    return result;
  }, (err) => {
    const cancelled = controller.signal.aborted;
    const error = cancelled ? 'Setup was cancelled. What was downloaded is kept, so it can continue later.' : err instanceof Error ? err.message : String(err);
    update({ phase: 'failed', message: error, error });
    throw cancelled ? new Error(error) : err;
  }).finally(() => { jobs.delete(id); });
  jobs.set(id, { job, promise, controller });
  publish({ ...job });
  return promise;
}

export function cancelEngineSetup(id) {
  const entry = jobs.get(id);
  entry?.controller.abort(new Error('cancelled'));
  return Boolean(entry);
}
