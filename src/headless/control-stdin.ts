/**
 * `--control-stdin`: how Automations talks to a run it started.
 *
 * The prompt arrives as the first stdin line, `{"prompt":"…"}`, because a
 * Windows command line ends at 32,767 characters and a saved prompt may be
 * nearly that long on its own. stdin then stays open for the whole run, and
 * its end means "stop": Windows cannot deliver SIGTERM to a child (Node's
 * kill() there is TerminateProcess), so an ended pipe is the only stop request
 * a runner can see and act on — cancelling its turn in Minnow before it exits.
 */

import type { Readable } from 'node:stream';

/** A prompt is capped well below this when saved; anything larger is not a header. */
const MAX_HEADER_BYTES = 8 * 1024 * 1024;

export type ControlHeader = { ok: true; prompt: string } | { ok: false; message: string };

function parseHeader(text: string): ControlHeader {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { ok: false, message: 'The --control-stdin header is not JSON' };
  }
  const prompt = (parsed as { prompt?: unknown } | null)?.prompt;
  if (typeof prompt !== 'string' || !prompt.trim()) {
    return { ok: false, message: 'The --control-stdin header has no prompt' };
  }
  return { ok: true, prompt: prompt.trim() };
}

/**
 * Read the first line of `input` as the control header. Leaves the stream
 * paused for {@link watchControlClose}.
 */
export function readControlHeader(input: Readable): Promise<ControlHeader> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const finish = (result: ControlHeader): void => {
      input.off('data', onData);
      input.off('end', onEnd);
      input.off('error', onEnd);
      input.pause();
      resolve(result);
    };
    const onData = (chunk: Buffer | string): void => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const newline = buffer.indexOf(10);
      if (newline < 0) {
        chunks.push(buffer);
        size += buffer.length;
        if (size > MAX_HEADER_BYTES) finish({ ok: false, message: 'The --control-stdin header is too large' });
        return;
      }
      chunks.push(buffer.subarray(0, newline));
      finish(parseHeader(Buffer.concat(chunks).toString('utf8')));
    };
    const onEnd = (): void => finish({ ok: false, message: 'stdin closed before the --control-stdin header arrived' });
    input.on('data', onData);
    input.once('end', onEnd);
    input.once('error', onEnd);
  });
}

/**
 * Call `onClose` once when the controller ends stdin (or its pipe breaks).
 * Anything written after the header is drained and ignored.
 * @returns a function that stops watching
 */
export function watchControlClose(input: Readable, onClose: () => void): () => void {
  let fired = false;
  const fire = (): void => {
    if (fired) return;
    fired = true;
    onClose();
  };
  const ignore = (): void => {};
  input.on('data', ignore);
  input.once('end', fire);
  input.once('close', fire);
  input.once('error', fire);
  if (input.readableEnded || input.destroyed) queueMicrotask(fire);
  else input.resume();
  return () => {
    input.off('data', ignore);
    input.off('end', fire);
    input.off('close', fire);
    input.off('error', fire);
  };
}
