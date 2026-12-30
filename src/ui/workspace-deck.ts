import type { WorkspaceAction, WorkspaceSnapshot } from '../../electron/workspace-deck';
import type { AppId } from '../os/types';
import type { Chat } from '../types';
import { getForegroundAppId } from '../os/instances';
import { getViewWorkspacePath } from '../state/view-workspace';
import { workspaceRequestScope } from '../api/install-fetch-auth';
import { workspaceNameForPath } from '../state/workspace';
import { isHiddenFromMainSidebar } from '../state/sessions';
import { isChatArchived, isSidebarVisibleChat } from '../state/session-workspace-scope';
import { workspacePathsEqual, normalizeWorkspacePath } from '../lib/normalize-workspace-path';
import { fetchWorkspace } from '../config/workspace-api';
import { createIcon, type IconName } from './icon';
import { markPreviewOccluder } from './preview-occlusion';
import { changeWorkspaceIcon, rememberFavicon, workspaceGlyph } from './workspace-icon';
import { leadChildState } from './sidebar-lead';
import { mountProjectFileDrops } from './project-file-drops';

const layoutKey = 'minnow.workspace-layout';
const disclosure = 'minnow.workspace-fold:';
let state: WorkspaceSnapshot = { active: '', paths: [], restore: true };
let strip: HTMLElement | undefined;
let revision = 0;
let lastTabs = '';
const activity = new Map<string,string>();
const preferenceListeners = new Set<() => void>();

export function subscribeWorkspacePreferences(listener: () => void): () => void {
  preferenceListeners.add(listener);
  return () => { preferenceListeners.delete(listener); };
}

export function hasDeck() {
  return Boolean(getViewWorkspacePath() && window.minnow?.window?.workspaceDeck && !window.minnow.viewContext?.appId);
}
export function integrated() { return hasDeck() && localStorage.getItem(layoutKey) !== 'tabs'; }
export function windowPaths() { return state.paths; }

/** Archive and Undo belong to the listed project, never the chat's worktree. */
export function archiveRequestScope(chat: Chat | undefined) {
  const workspace = chat?.workspacePath;
  if (!workspace || !integrated()) return {};
  const owner = state.paths.find(path => workspacePathsEqual(path, workspace));
  return owner ? workspaceRequestScope(owner) : {};
}

/** Other workspaces listed in the sidebar on screen; none while this view is behind another. */
export function otherListedWorkspaces(): string[] {
  const own = getViewWorkspacePath();
  if (!integrated() || !workspacePathsEqual(state.active, own)) return [];
  return state.paths.filter(path => !workspacePathsEqual(path, own));
}

/** Keep unique names short. Prefix duplicates with the shortest distinct parent
 * suffix, so the distinguishing text survives end truncation in narrow tabs. */
export function workspaceDisplayName(path: string): string {
  const name = workspaceNameForPath(path);
  const peers = state.paths.filter(other =>
    !workspacePathsEqual(other, path) && workspaceNameForPath(other) === name);
  if (!peers.length) return name;
  const parts = (value: string) => value.replace(/\\/g, '/').replace(/\/+$/, '').split('/');
  const own = parts(path);
  const parents = peers.map(other => parts(other).slice(0, -1));
  const parent = own.slice(0, -1);
  for (let depth = 1; depth <= parent.length; depth++) {
    const suffix = parent.slice(-depth).join('/');
    if (!parents.some(other => other.slice(-depth).join('/') === suffix)) return suffix + '/' + name;
  }
  // Two sibling folders can also have the same custom display name.
  return own.at(-1) === name ? own.join('/') : own.at(-1) + ' · ' + name;
}

export function inWindow(path: string) { return state.paths.some(p => workspacePathsEqual(p, path)); }
export function deckRestore() { return state.restore; }
export function setRestore(restore: boolean) { send({ kind:'restore', restore }); }
export function setLayout(layout: string) {
  localStorage.setItem(layoutKey, layout);
  refresh();
}
export function currentApp() {
  return integrated() ? getForegroundAppId() ?? 'code' : undefined;
}
export function activate(path: string, task?: WorkspaceAction['task']) {
  // Lead and chat open in Code; adding a folder leaves the app on screen alone.
  send({ kind: 'activate', path, task, app: task && task !== 'folder' ? 'code' : currentApp() });
}

export function cancelPendingChat() {
  send({ kind: 'cancel-chat' });
}

function send(action: WorkspaceAction) {
  void window.minnow?.window?.workspaceDeck?.(action).catch(async error => {
    (await import('./toast')).showToast(String(error), 'error');
  });
}

function refresh() {
  revision++;
  for (const listener of preferenceListeners) listener();
  const path = getViewWorkspacePath();
  const icon = document.querySelector('#btnWorkspace > :first-child');
  if (path && icon) icon.replaceWith(workspaceGlyph(path,workspaceNameForPath(path)));
  paintTabs();
  void import('./sidebar').then(m => m.scheduleRenderSidebar());
}

async function update(next: WorkspaceSnapshot) {
  // Each renderer already marks its own workspace current. Switching focus
  // alone must not recreate its headers, icons or tabs.
  const sameOrder = state.paths.length === next.paths.length && next.paths.every((p,i) => p === state.paths[i]);
  if (sameOrder && state.restore === next.restore) {
    const activated = state.active !== next.active && workspacePathsEqual(next.active, getViewWorkspacePath());
    state = next;
    if (activated) for (const listener of preferenceListeners) listener();
    return;
  }
  const changed = state.paths.length !== next.paths.length || next.paths.some(p => !inWindow(p));
  state = next;
  refresh();
  if (changed) {
    const info = await fetchWorkspace({ includeIcons: true });
    for (const item of info?.recent ?? []) rememberFavicon(item.path, item.iconDataUrl);
    refresh();
  }
}

async function navigate(action: WorkspaceAction) {
  if (action.path && !workspacePathsEqual(action.path, getViewWorkspacePath())) return;
  const { launchApp } = await import('../os/router');
  const { isDeveloperReleased } = await import('../os/app-registry');
  const app = action.app as AppId;
  if (app && isDeveloperReleased(app) && (getForegroundAppId() !== app || (action.task && action.task !== 'folder'))) launchApp(app);
  if (action.task === 'lead') await (await import('./lead-start')).startWorkspaceLead();
  if (action.task === 'folder') await (await import('./workspace-folder-actions')).addFoldersToWorkspace();
  if (action.task === 'chat') await (await import('./sidebar')).createChat();
}

async function confirmClose(quiet = false, wholeWindow = false) {
  if (quiet && (await import('./file-viewer-tab-store')).isAnyViewerTabDirty()) return false;
  const { sessionState, persistSessionsBeforeDeliveryAck } = await import('../state/sessions');
  const busy = sessionState?.chats.some(c => workspacePathsEqual(c.workspacePath ?? '', getViewWorkspacePath()) &&
    ['working','needs_you'].includes(leadChildState(c)));
  if (busy && !quiet && !wholeWindow) {
    const { appChoice } = await import('./app-dialog');
    const answer = await appChoice({ title: 'Close workspace?', message: 'Agents are still active. Close this view and let them continue in the background?',
      buttons: [{ id:'cancel', label:'Cancel' }, { id:'close', label:'Keep running and close', primary:true }] });
    if (answer.id !== 'close') return false;
  }
  if (!quiet) {
    const { confirmWorkspaceDrafts } = await import('./file-viewer');
    if (!await confirmWorkspaceDrafts({ title:'Close workspace?', reason:'closing' })) return false;
  }
  const saved = await persistSessionsBeforeDeliveryAck();
  if (!saved) (await import('./toast')).showToast('Could not save chats. Workspace kept open.', 'error');
  return saved;
}

export function mountWorkspaceDeck(root: HTMLElement) {
  if (!hasDeck()) return () => {};
  const api = window.minnow!.window!;
  const host = window as Window & {
    __minnowCloseWorkspace?: typeof confirmClose;
    __minnowOpenWorkspaceChat?: (id: string | null, scrollTop?: number) => Promise<boolean>;
  };
  host.__minnowCloseWorkspace = confirmClose;
  let selection = 0;
  host.__minnowOpenWorkspaceChat = async (id, scrollTop) => {
    const ticket = ++selection;
    if (!id) return false;
    const { prepareWorkspaceChat } = await import('../os/chat-launch');
    if (!await prepareWorkspaceChat(id, () => selection === ticket)) return false;
    const list = document.getElementById('chatList');
    if (list && integrated() && typeof scrollTop === 'number') list.scrollTop = scrollTop;
    return true;
  };
  strip = document.createElement('nav');
  strip.setAttribute('aria-label','Open workspaces');
  strip.className = 'ws-strip';
  strip.hidden = true;
  root.parentElement?.before(strip);
  lastTabs = '';
  const off = api.onWorkspaceDeck?.(update);
  const offFiles = mountProjectFileDrops(inWindow);
  const offNav = api.onWorkspaceNavigate?.(action => {
    void navigate(action).catch(async error => (await import('./toast')).showToast(String(error), 'error'));
  });
  void api.workspaceDeck!({ kind: 'list' }).then(update);
  const sync = (event: StorageEvent) => {
    if (event.key?.startsWith('minnow.workspace')) refresh();
  };
  const keys = (event: KeyboardEvent) => {
    if (!event.altKey || !(event.ctrlKey || event.metaKey) || !['PageUp','PageDown'].includes(event.key) || state.paths.length < 2) return;
    event.preventDefault();
    const count = state.paths.length;
    activate(state.paths[(state.paths.indexOf(state.active) + count + (event.key === 'PageUp' ? -1 : 1)) % count]);
  };
  window.addEventListener('keydown',keys);
  window.addEventListener('storage',sync);
  window.addEventListener('minnow:workspace-icons',refresh);
  return () => {
    off?.(); offNav?.();
    offFiles();
    window.removeEventListener('keydown',keys);
    window.removeEventListener('storage',sync);
    window.removeEventListener('minnow:workspace-icons',refresh);
    strip?.remove();
    strip = undefined;
    state = { paths: [], active: '', restore: true };
    delete host.__minnowCloseWorkspace;
    selection++;
    delete host.__minnowOpenWorkspaceChat;
  };
}

function control(title: string, run: () => void, icon?: IconName) {
  const button = document.createElement('button');
  button.type = 'button';
  button.title = title;
  button.setAttribute('aria-label',title);
  button.append(icon ? createIcon(icon, {size:14}) : title);
  button.onclick = run;
  return button;
}

// Drag data is protected until drop, so track the source in this window for feedback.
let draggedWorkspace: string | undefined;

function reorder(view: HTMLElement, path: string) {
  if (state.paths.length < 2) return;
  const type = 'application/x-minnow-workspace';
  view.draggable = true;
  view.ondragstart = e => {
    if (!e.dataTransfer) return;
    draggedWorkspace = path;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData(type, path);
  };
  view.ondragover = e => {
    if (!draggedWorkspace || draggedWorkspace === path || !e.dataTransfer?.types.includes(type)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    view.dataset.dropEdge = state.paths.indexOf(draggedWorkspace) < state.paths.indexOf(path) ? 'after' : 'before';
  };
  view.ondragleave = e => {
    if (e.relatedTarget instanceof Node && view.contains(e.relatedTarget)) return;
    delete view.dataset.dropEdge;
  };
  view.ondragend = () => {
    draggedWorkspace = undefined;
    document.querySelectorAll<HTMLElement>('.ws-heading[data-drop-edge], .ws-tab[data-drop-edge]')
      .forEach(row => { delete row.dataset.dropEdge; });
  };
  view.ondrop = e => {
    delete view.dataset.dropEdge;
    const source = e.dataTransfer?.getData(type);
    if (!source || source !== draggedWorkspace || !inWindow(source) || source === path) return;
    e.preventDefault();
    e.stopPropagation();
    draggedWorkspace = undefined;
    const target = state.paths.indexOf(path);
    const before = state.paths.indexOf(source) < target ? state.paths[target + 1] : path;
    send({ kind:'move', path:source, before });
  };
}

function menu(anchor: HTMLElement, path: string, hasLead: boolean) {
  const pop = document.createElement('div');
  pop.popover = 'auto';
  pop.className = 'ws-menu';
  markPreviewOccluder(pop, 'menu');
  const item = (icon: IconName, label: string, run: () => void) => {
    const button = control(label, () => { pop.hidePopover(); run(); }, icon);
    button.append(label);
    pop.append(button);
  };
  item('edit', 'New chat', () => activate(path, 'chat'));
  if (!hasLead) item('lead', 'Start Lead', () => activate(path, 'lead'));
  item('addFolder', 'Add folder…', () => activate(path, 'folder'));
  item('grid', 'Change icon…', () => changeWorkspaceIcon(path, workspaceDisplayName(path)));
  pop.append(document.createElement('hr'));
  if (state.paths.length > 1) item('externalLink', 'Move to new window', () => send({ kind:'detach',path }));
  item('close', 'Close workspace', () => send({kind:'close',path}));
  pop.addEventListener('toggle', () => { if (!pop.matches(':popover-open')) pop.remove(); });
  document.body.append(pop);
  pop.showPopover();
  const rect = anchor.getBoundingClientRect();
  pop.style.left = Math.max(4,Math.min(rect.left,innerWidth-pop.offsetWidth-4)) + 'px';
  pop.style.top = Math.max(4,Math.min(rect.bottom,innerHeight-pop.offsetHeight-4)) + 'px';
  pop.querySelector('button')?.focus();
}

function header(path: string, tab: boolean, hasLead: boolean) {
  const name = workspaceDisplayName(path);
  const row = document.createElement('div');
  row.className = tab ? 'ws-tab' : 'ws-heading';
  row.dataset.projectDrop = path;
  reorder(row,path);
  const active = workspacePathsEqual(path,getViewWorkspacePath());
  const title = control(name, () => activate(path));
  title.className = 'ws-title';
  title.title = path;
  const text = document.createElement('span');
  text.textContent = name;
  title.replaceChildren(text);
  if (active) title.setAttribute('aria-current','page');
  if (tab) {
    title.prepend(workspaceGlyph(path, workspaceNameForPath(path)));
    const status = activity.get(path);
    if (status) {
      const marker = document.createElement('small');
      marker.title = status;
      marker.dataset.status = status;
      title.append(marker);
      title.setAttribute('aria-label', name + ', ' + status);
    }
    row.onauxclick = e => { if (e.button === 1) send({kind:'close',path}); };
  } else {
    const disclosure = fold(name, path);
    disclosure.className = 'ws-disclosure';
    disclosure.prepend(workspaceGlyph(path, workspaceNameForPath(path)));
    row.append(disclosure);
  }
  row.append(title);
  row.oncontextmenu = e => { e.preventDefault(); menu(row,path,hasLead); };
  if (tab) row.append(control('Close ' + name, () => send({kind:'close',path}), 'close'));
  else {
    const more = control('Workspace actions for ' + name, () => menu(more,path,hasLead),'more');
    row.append(control('New chat in ' + name, () => activate(path,'chat'), 'edit'), more);
  }
  return row;
}

export function addWorkspace() {
  return control('Open workspace', () => {
    void import('../os/workspace-gate').then(m => m.openWorkspaceGate({ switch:true }));
  },'plus');
}

const leads = new Set<string>();
/** A tab marks only what its sidebar lists: no archived chats, automation runs or side chats. */
function listedInSidebar(chat: Chat, byId: ReadonlyMap<string, Chat>) {
  if (isHiddenFromMainSidebar(chat) || !isSidebarVisibleChat(chat)) return false;
  // An agent chat follows its parent into the archive.
  for (let row: Chat | undefined = chat, depth = 0; row && depth < 16; depth++) {
    if (isChatArchived(row)) return false;
    row = byId.get(row.agentConversation?.parentChatId ?? '');
  }
  return true;
}
export function syncTabActivity(chats: readonly Chat[], openChatId?: string | null) {
  if (!hasDeck() || integrated()) return;
  activity.clear();
  leads.clear();
  const byId = new Map(chats.map(chat => [chat.id, chat]));
  for (const path of state.paths) {
    for (const c of chats) {
      if (!workspacePathsEqual(c.workspacePath ?? '',path)) continue;
      if (c.lead) leads.add(path);
      if (!listedInSidebar(c, byId)) continue;
      const status = leadChildState(c);
      if (status === 'needs_you') activity.set(path,'Needs you');
      else if (status === 'working' && activity.get(path) !== 'Needs you') activity.set(path,'Working');
      // The chat on screen is already read, as in the sidebar.
      else if (c.unread && c.id !== openChatId && !activity.has(path)) activity.set(path,'New reply');
    }
  }
  paintTabs();
}
function paintTabs() {
  if (!strip) return;
  strip.hidden = integrated() || !state.paths.length;
  if (strip.hidden) return;
  const signature = JSON.stringify([revision, ...activity, ...leads, ...state.paths.map(workspaceNameForPath)]);
  if (signature === lastTabs) return;
  lastTabs = signature;
  const list = document.createElement('div');
  list.className = 'ws-tabs';
  list.onwheel = event => {
    if (event.deltaX || event.ctrlKey || list.scrollWidth <= list.clientWidth) return;
    event.preventDefault();
    list.scrollLeft += event.deltaY;
  };
  for (const path of state.paths) list.append(header(path,true,leads.has(path)));
  strip.replaceChildren(list,addWorkspace());
  list.querySelector('[aria-current]')?.scrollIntoView({block:'nearest', inline:'nearest'});
}

function foldKey(path: string) { return disclosure + normalizeWorkspacePath(path); }
export function folded(path: string) { return localStorage.getItem(foldKey(path)) === '1'; }
export function fold(name: string, path: string) {
  const closed = folded(path);
  const b = control((closed?'Expand ':'Collapse ') + name, () => {
    localStorage.setItem(foldKey(path),closed?'0':'1');
    refresh();
  },closed?'chevronRight':'chevronDown');
  b.setAttribute('aria-expanded',String(!closed));
  return b;
}
export function projectHeader(list: HTMLElement, path: string, lead: boolean) {
  const signature = JSON.stringify([path,revision,lead,workspaceDisplayName(path)]);
  const existing = Array.from(list.querySelectorAll<HTMLElement>('.ws-heading')).find(el => el.dataset.signature === signature);
  if (existing) return existing;
  const row = header(path,false,lead);
  row.dataset.signature = signature;
  return row;
}
export function moreChats(path: string, count: number) {
  const key = foldKey(path) + ':all';
  const all = localStorage.getItem(key) === '1';
  const button = control(all ? 'Show less' : 'Show ' + (count-5) + ' more', () => {
    localStorage.setItem(key,all?'0':'1');
    refresh();
  });
  button.className = 'ws-more';
  return { all, button };
}
