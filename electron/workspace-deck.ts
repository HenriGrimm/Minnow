export type WorkspaceAction = {
  kind: 'list' | 'open' | 'activate' | 'close' | 'move' | 'detach' | 'restore' | 'ready' | 'cancel-chat';
  path?: string;
  before?: string;
  app?: string;
  task?: 'lead' | 'chat' | 'folder';
  restore?: boolean;
};
export interface WorkspaceSnapshot { paths: string[]; active: string; restore: boolean }

/** Selection is an identity, not an index. Only the containing window owns these views. */
export class WorkspaceDeck<T extends { path: string }> {
  readonly views: T[] = [];
  active?: T;
  restore = true;
  private selection = 0;
  private readonly closing = new Map<T, Promise<boolean>>();

  constructor(private readonly key: (path: string) => string) {}

  /** Reserve focus at request time, not when a slow page finishes loading. */
  requestSelection(): () => boolean {
    const ticket = ++this.selection;
    return () => ticket === this.selection;
  }

  /** Share the whole operation, including prompts and last-view replacement. */
  closeOnce(view: T, close: () => Promise<boolean>): Promise<boolean> {
    const pending = this.closing.get(view);
    if (pending) return pending;
    const result = Promise.resolve().then(close).finally(() => this.closing.delete(view));
    this.closing.set(view, result);
    return result;
  }

  isClosing(view: T): boolean {
    return this.closing.has(view);
  }

  find(path: string): T | undefined {
    const key = this.key(path);
    return this.views.find(view => this.key(view.path) === key);
  }

  add(view: T): void {
    if (!view.path || this.find(view.path)) throw new Error('Workspace is already open');
    this.views.push(view);
    this.active ??= view;
  }

  remove(view: T): void {
    const index = this.views.indexOf(view);
    if (index < 0) return;
    this.views.splice(index, 1);
    if (this.active === view) this.active = this.views[index] ?? this.views[index - 1];
  }

  move(view: T, before?: T): void {
    const index = this.views.indexOf(view);
    if (index < 0 || view === before || (before && !this.views.includes(before))) return;
    this.views.splice(index, 1);
    this.views.splice(before ? this.views.indexOf(before) : this.views.length, 0, view);
  }

  snapshot(): WorkspaceSnapshot {
    return { paths: this.views.map(view => view.path), active: this.active?.path ?? '', restore: this.restore };
  }
}
