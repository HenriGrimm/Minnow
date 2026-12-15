/**
 * Uploads that must not lose data and must not block capture.
 *
 * `UploadQueue` runs independent PUTs (frames, assets) two at a time with
 * retries. `VideoUploader` appends WebM chunks strictly in order at the byte
 * offset the server reports, so a lost response never duplicates a chunk.
 */

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export interface RetryOptions {
  /** Attempts in total, the first included. */
  attempts?: number;
  /** Delay before each retry, in order; the last repeats. */
  backoffMs?: number[];
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_BACKOFF = [250, 1000, 3000];

function defaultSleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** A status worth retrying: the server or the network hiccuped. */
export function isRetryableStatus(status: number): boolean {
  return status === 0 || status === 408 || status === 425 || status === 429 || status >= 500;
}

export class UploadError extends Error {
  readonly status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'UploadError';
    this.status = status;
  }
}

/** Runs `task` until it succeeds, it fails with a non-retryable status, or attempts run out. */
export async function withRetry<T>(task: () => Promise<T>, options: RetryOptions = {}): Promise<T> {
  const attempts = Math.max(1, options.attempts ?? 4);
  const backoff = options.backoffMs ?? DEFAULT_BACKOFF;
  const sleep = options.sleep ?? defaultSleep;
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return await task();
    } catch (error) {
      lastError = error;
      const status = error instanceof UploadError ? error.status : 0;
      if (!isRetryableStatus(status) || attempt === attempts - 1) break;
      await sleep(backoff[Math.min(attempt, backoff.length - 1)] ?? 1000);
    }
  }
  throw lastError;
}

export interface QueueTask {
  /** Stable key: a task with a key already done or queued is skipped. */
  key: string;
  run: () => Promise<void>;
}

export class UploadQueue {
  private readonly concurrency: number;
  private readonly retry: RetryOptions;
  private readonly pending: QueueTask[] = [];
  private readonly known = new Set<string>();
  private readonly done = new Set<string>();
  private running = 0;
  private idleWaiters: (() => void)[] = [];
  readonly failures: { key: string; error: unknown }[] = [];
  private closed = false;

  constructor(options: { concurrency?: number; retry?: RetryOptions } = {}) {
    this.concurrency = Math.max(1, options.concurrency ?? 2);
    this.retry = options.retry ?? {};
  }

  /** False when the key was already queued or uploaded. */
  add(task: QueueTask): boolean {
    if (this.closed || this.known.has(task.key)) return false;
    this.known.add(task.key);
    this.pending.push(task);
    this.pump();
    return true;
  }

  isDone(key: string): boolean {
    return this.done.has(key);
  }

  get size(): number {
    return this.pending.length + this.running;
  }

  /** Resolves when nothing is queued or running. */
  idle(): Promise<void> {
    if (!this.pending.length && this.running === 0) return Promise.resolve();
    return new Promise(resolve => this.idleWaiters.push(resolve));
  }

  /** Drops queued work; running uploads finish. */
  close(): void {
    this.closed = true;
    this.pending.length = 0;
    this.settleIdle();
  }

  private pump(): void {
    while (this.running < this.concurrency && this.pending.length) {
      const task = this.pending.shift()!;
      this.running += 1;
      void withRetry(task.run, this.retry)
        .then(() => {
          this.done.add(task.key);
        })
        .catch((error: unknown) => {
          this.failures.push({ key: task.key, error });
          // A failed key may be offered again later (freeze retries assets).
          this.known.delete(task.key);
        })
        .finally(() => {
          this.running -= 1;
          this.pump();
          this.settleIdle();
        });
    }
  }

  private settleIdle(): void {
    if (this.pending.length || this.running) return;
    const waiters = this.idleWaiters;
    this.idleWaiters = [];
    for (const resolve of waiters) resolve();
  }
}

export interface VideoUploaderOptions {
  fetch: FetchLike;
  /** `/api/fluid/clips/<id>/video` */
  url: string;
  retry?: RetryOptions;
}

/**
 * Appends chunks in order. On 409 the server says how many bytes it holds:
 * equal to the offset after this chunk means the chunk landed and only the
 * answer was lost; equal to this chunk's offset means retry; anything else
 * means the file diverged and the upload stops (the clip keeps no video).
 */
export class VideoUploader {
  private readonly options: VideoUploaderOptions;
  private offset = 0;
  private chain: Promise<void> = Promise.resolve();
  private failedReason: string | null = null;
  private chunks = 0;

  constructor(options: VideoUploaderOptions) {
    this.options = options;
  }

  get failed(): string | null {
    return this.failedReason;
  }

  get bytes(): number {
    return this.offset;
  }

  get uploadedChunks(): number {
    return this.chunks;
  }

  append(chunk: Blob): void {
    if (!chunk.size) return;
    this.chain = this.chain.then(() => (this.failedReason ? undefined : this.send(chunk)));
  }

  /** Resolves when every appended chunk is uploaded or the upload has failed. */
  drain(): Promise<void> {
    return this.chain;
  }

  private async send(chunk: Blob): Promise<void> {
    const start = this.offset;
    const end = start + chunk.size;
    try {
      await withRetry(async () => {
        const separator = this.options.url.includes('?') ? '&' : '?';
        let response: Response;
        try {
          response = await this.options.fetch(`${this.options.url}${separator}offset=${start}`, {
            method: 'PUT',
            headers: { 'Content-Type': 'video/webm' },
            body: chunk,
          });
        } catch (error) {
          throw new UploadError(error instanceof Error ? error.message : String(error), 0);
        }
        if (response.ok) return;
        if (response.status === 409) {
          const body = (await response.json().catch(() => null)) as { size?: unknown } | null;
          const size = typeof body?.size === 'number' ? body.size : -1;
          if (size === end) return;
          if (size === start) throw new UploadError('Video chunk not stored yet', 503);
          throw new UploadError(`Video upload diverged at ${start} (server has ${size})`, 409);
        }
        throw new UploadError(`Video upload failed (HTTP ${response.status})`, response.status);
      }, this.options.retry);
      this.offset = end;
      this.chunks += 1;
    } catch (error) {
      this.failedReason = error instanceof Error ? error.message : String(error);
    }
  }
}
