/**
 * Encoded frames of one clip: kept in memory for the card and asset renders,
 * uploaded as they arrive so the server has every frame for rewatch.
 *
 * Memory is bounded: past the budget, frames already uploaded are dropped
 * from memory (low-res oldest first, then the least-changed candidates) and
 * fetched back from the server on demand.
 */

import { MEMORY_BUDGET_BYTES } from './constants';
import type { FluidClipApi } from './api';
import type { UploadQueue } from './upload-queue';

export type FrameKind = 'frame' | 'lowres';

interface Entry {
  kind: FrameKind;
  t: number;
  blob: Blob | null;
  /** Higher survives eviction longer. */
  keep: number;
}

function key(kind: FrameKind, t: number): string {
  return `${kind}:${t}`;
}

export class FrameStore {
  private readonly entries = new Map<string, Entry>();
  private bytes = 0;
  private readonly objectUrls = new Map<string, string>();

  constructor(
    private readonly clipId: string,
    private readonly api: FluidClipApi,
    private readonly queue: UploadQueue,
    private readonly budget = MEMORY_BUDGET_BYTES,
  ) {}

  /** A frame time not yet used for this kind (frames sharing a millisecond shift by one). */
  freeTime(kind: FrameKind, t: number): number {
    let at = Math.max(0, Math.round(t));
    while (this.entries.has(key(kind, at))) at += 1;
    return at;
  }

  add(kind: FrameKind, t: number, blob: Blob, keep = 0): void {
    const id = key(kind, t);
    if (this.entries.has(id)) return;
    this.entries.set(id, { kind, t, blob, keep });
    this.bytes += blob.size;
    this.queue.add({ key: `upload:${id}`, run: () => this.api.putFrame(this.clipId, kind, t, blob) });
    this.evict();
  }

  has(kind: FrameKind, t: number): boolean {
    return this.entries.has(key(kind, t));
  }

  /** The bytes, from memory or the server. */
  async blob(kind: FrameKind, t: number): Promise<Blob> {
    const entry = this.entries.get(key(kind, t));
    if (entry?.blob) return entry.blob;
    return this.api.getFrame(this.clipId, kind, t);
  }

  /** In-memory frames get an object URL; the rest a server URL from `fallback`. */
  url(kind: FrameKind, t: number, fallback: (kind: FrameKind, t: number) => string): string {
    const id = key(kind, t);
    const existing = this.objectUrls.get(id);
    if (existing) return existing;
    const blob = this.entries.get(id)?.blob;
    if (!blob) return fallback(kind, t);
    const url = URL.createObjectURL(blob);
    this.objectUrls.set(id, url);
    return url;
  }

  get memoryBytes(): number {
    return this.bytes;
  }

  /** Revokes object URLs and drops every in-memory copy. */
  release(): void {
    for (const url of this.objectUrls.values()) URL.revokeObjectURL(url);
    this.objectUrls.clear();
    for (const entry of this.entries.values()) entry.blob = null;
    this.bytes = 0;
  }

  private evict(): void {
    if (this.bytes <= this.budget) return;
    const order = [...this.entries.entries()]
      .filter(([id, entry]) => entry.blob && this.queue.isDone(`upload:${id}`) && !this.objectUrls.has(id))
      .sort(([, a], [, b]) => (a.kind === b.kind ? (a.keep - b.keep) || (a.t - b.t) : a.kind === 'lowres' ? -1 : 1));
    for (const [, entry] of order) {
      if (this.bytes <= this.budget * 0.85) break;
      this.bytes -= entry.blob?.size ?? 0;
      entry.blob = null;
    }
  }
}
