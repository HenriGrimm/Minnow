import { setTimeout as delay } from 'node:timers/promises';

/** A steer shortens the poll, not the execution. Recheck authority and the
 * child's state before reporting interruption; a real Stop still throws. */
export async function pauseChatWait(ms, signal, steer) {
  const wake = steer && signal ? AbortSignal.any([signal, steer]) : signal ?? steer;
  try { await delay(ms, undefined, { signal: wake }); }
  catch (error) {
    signal?.throwIfAborted();
    if (!steer?.aborted || error.name !== 'AbortError') throw error;
  }
}
