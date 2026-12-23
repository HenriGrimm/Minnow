import { BrowserWindow, View, type WebContents, type WebContentsView } from 'electron';
import { EventEmitter } from 'node:events';
import type { WorkspaceAction } from './workspace-deck.js';

const owners = new Map<number, WorkspaceOwner>();

/** Native previews belong to the view, not the containing window. Negative
 * ids keep preview and tray keys disjoint from native BrowserWindow ids. */
export class WorkspaceOwner extends EventEmitter {
  readonly id: number;
  readonly webContents: WebContents;
  ready = false;
  pending?: WorkspaceAction;
  // On Windows a WebContentsView can paint over its native children. Keep
  // previews above the renderer as siblings that move and hide together.
  readonly contentView = new View();
  constructor(public host: BrowserWindow, readonly path: string, private readonly renderer: WebContentsView) {
    super();
    this.contentView.addChildView(renderer);
    this.webContents = renderer.webContents;
    this.id = -this.webContents.id;
    owners.set(this.id, this);
  }
  getBounds() { return this.host.getBounds(); }
  isDestroyed() { return this.host.isDestroyed() || this.webContents.isDestroyed(); }
  isVisible() { return this.host.isVisible() && this.contentView.getVisible(); }
  setVisible(visible: boolean) {
    if (this.contentView.getVisible() === visible && this.renderer.getVisible() === visible) return;
    // Hiding the parent hides its pixels, but Electron on Windows still tests
    // the renderer's drag regions over other workspaces and docked DevTools.
    this.renderer.setVisible(visible);
    this.contentView.setVisible(visible);
  }
  isMinimized() { return this.host.isMinimized(); }
  /** Only a new open may time out to show boot recovery. A close must wait for the draft guard. */
  whenReady(timeoutMs?: number): Promise<boolean> {
    if (this.ready || this.isDestroyed()) return Promise.resolve(this.ready && !this.isDestroyed());
    return new Promise(resolve => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = () => {
        clearTimeout(timer);
        this.off('ready', finish);
        this.off('closed', finish);
        resolve(this.ready);
      };
      this.once('ready', finish);
      this.once('closed', finish);
      if (timeoutMs !== undefined) timer = setTimeout(finish, timeoutMs);
    });
  }
  fit() {
    const [width, height] = this.host.getContentSize();
    const bounds = { x: 0, y: 0, width, height };
    this.contentView.setBounds(bounds);
    this.renderer.setBounds(bounds);
  }
  dispose() {
    if (!owners.delete(this.id)) return;
    if (!this.host.isDestroyed()) this.host.contentView.removeChildView(this.contentView);
    this.emit('closed');
    if (!this.webContents.isDestroyed()) this.webContents.close();
  }
}
export type PreviewOwner = BrowserWindow | WorkspaceOwner;
export function viewById(id: number): PreviewOwner | null {
  return id < 0 ? owners.get(id) ?? null : BrowserWindow.fromId(id);
}
export function workspaceOwner(sender: WebContents) { return owners.get(-sender.id); }
export function viewForSender(sender: WebContents) {
  return workspaceOwner(sender) ?? BrowserWindow.fromWebContents(sender);
}
export function hostForSender(sender: WebContents) {
  return workspaceOwner(sender)?.host ?? BrowserWindow.fromWebContents(sender);
}
