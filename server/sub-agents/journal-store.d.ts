/** Path-safe segment for a namespace or entry id. Throws on `..` / odd characters. */
export function safeSegment(value: string, kind?: string): string;

/**
 * Directory for one journaled entry: `~/.minnow/<namespace>/<id>/`.
 */
export function entryDir(namespace: string, id: string, idKind?: string): string;
export function journalFile(namespace: string, id: string, idKind?: string): string;

export interface JournalStoreOptions {
  namespace: string;
  /** Noun in `invalid <idKind> id` errors. */
  idKind?: string;
  fold: (events: Record<string, unknown>[]) => unknown;
  validate?: (event: unknown) => { ok: true } | { ok: false; error: string };
}

export interface JournalStore {
  readonly namespace: string;
  entryDir(id: string): string;
  journalPath(id: string): string;
  readEvents(id: string): Promise<Record<string, unknown>[]>;
  readHighestSeq(id: string): Promise<number>;
  appendEvent(
    id: string,
    event: Record<string, unknown>,
    options?: { now?: () => number; idempotencyKey?: string },
  ): Promise<Record<string, unknown>>;
  appendEvents(
    id: string,
    events: Record<string, unknown>[],
    options?: { now?: () => number },
  ): Promise<Record<string, unknown>[]>;
  loadState(id: string): Promise<unknown>;
  createEntry(id: string): Promise<void>;
  entryExists(id: string): Promise<boolean>;
  deleteEntry(id: string): Promise<boolean>;
  listEntries(): Promise<string[]>;
  resetCache(): void;
}

export function createJournalStore(options: JournalStoreOptions): JournalStore;
