import '../styles/dev-server-screen.css';
import { appAlert, appConfirm } from './app-dialog';
import {
  createDevServerApi,
  deleteDevServerApi,
  fetchDevServers,
  fetchListeningPorts,
  fetchNextFreePort,
  postDevServerRestartById,
  postDevServerStartById,
  postDevServerStopById,
  postKillPortOwner,
  updateDevServerApi,
  type DevServerListItem,
  type ListeningPortRow,
} from '../config/dev-servers-api';
import { notifyAskQuestionDisplayContextChanged } from '../chat/ask-question-display';
import { navigateToCodeChat, navigateToCodeDevServers } from '../os/router';
import { sessionState } from '../state/sessions';
import { isLocalServerAvailable } from '../tools/config';
import {
  clearActiveLog,
  initDevServerLogView,
  setActiveLogServer,
  setLogFilter,
  setLogWrap,
  syncDevServerLogs,
  teardownDevServerLogView,
} from './dev-server-log-view';
import {
  cyclePortsListSort,
  DEFAULT_PORTS_LIST_SORT,
  deriveDevServerRowView,
  deriveHubDevServersSummary,
  filterListeningPorts,
  labelPortAttribution,
  portsListSortAriaSort,
  sortListeningPorts,
  type PortsListSort,
  type PortsScopeFilter,
  type PortsSortKey,
} from './dev-server-screen-view';
import { notifyCodeStageViewChanged, stripMainColumnOverlayClasses } from './main-column-overlay';
import { createBackToChatButton } from './back-to-chat';
import {
  filterUserFacingWorktrees,
  getPrincipalWorktree,
  parseWorktreeListPorcelain,
} from '../lib/worktree-list-parse';
import { listWorktrees } from '../state/worktree-service';
import { getWorkspaceLabel, getWorkspacePath } from '../state/workspace';
import { getWorkspaceFolders, MAIN_FOLDER_ID } from '../state/workspace-folders';
import type { ParsedWorktree } from '../lib/worktree-list-parse';
import { formatWorktreeOptionLabel } from '../lib/worktree-title';
import { displayWorktreeTitle, worktreeChatTitle } from './worktree-display';
import { createIcon, iconHtml, type IconName } from './icon';
import { openDevServerFormPopover } from './dev-server-form-popover';
import { restoreGraphiteMaximizedPanel } from './surfaces/surface-bridge';
const ROOT_ID = 'devServerScreenRoot';
const CHAT_AREA_CLASS = 'chat-area--dev-server';
const MAIN_COLUMN_CLASS = 'main-column--dev-server';
const POLL_FAST_MS = 2000;
const POLL_SLOW_MS = 10000;

const DETECT_USER_MESSAGE = 'Detect and configure the dev servers for this workspace.';

const SETUP_TASK = `Register the workspace dev server using manage_dev_servers (action=create) or by creating startup.md at the workspace root.

Inspect package.json, README, and common scripts to determine how to start the local dev server.

Preferred: manage_dev_servers with action=create — fields:
- name (required): short label, e.g. "web" or "primary"
- command (required): one shell line to start the dev server
- cwd (optional): relative directory only (e.g. . or apps/web), default .
- healthUrl (optional): HTTP URL to probe when running (e.g. http://localhost:3000/)
- port (optional): display / bind hint
- network (optional): local or lan

Alternative: write startup.md with YAML frontmatter (command, cwd, healthUrl, port, stop.command) for the primary server seeded from disk.

Keep human notes in startup.md body when you use that file.
Do not start a long-running server with execute_command (30s timeout). Use manage_dev_servers action=start or start_background_command only for a quick smoke test if needed.`;

let initialized = false;
let returnChatId: string | null = null;
let pollTimer: number | undefined;
let refreshController: AbortController | null = null;
let portsController: AbortController | null = null;
let servers: DevServerListItem[] = [];
let ports: ListeningPortRow[] = [];
let selectedId: string | null = null;
let closeEditForm: (() => void) | null = null;
let portsAuto = true;
let portsFilterQuery = '';
let portsScopeFilter: PortsScopeFilter = 'all';
let portsSort: PortsListSort = { ...DEFAULT_PORTS_LIST_SORT };
let logsCollapsed = false;
let portsCollapsed = false;
/** Git worktrees available for dev-server spawn, by folder path (refreshed on screen open). */
const knownWorktrees = new Map<string, ParsedWorktree[]>();
/** Per-server worktree pick when starting (falls back to def.worktreeRoot). */
const pendingWorktreeById = new Map<string, string>();

export function isDevServerScreenOpen(): boolean {
  return Boolean(document.getElementById(ROOT_ID));
}

/** Refresh spawn worktree options after a workspace switch (MIN-752). */
export function refreshDevServerWorktreesAfterWorkspaceSwitch(): void {
  if (!isDevServerScreenOpen()) return;
  void refreshWorktreeOptions();
}

export function dismissDevServerScreenForNavigation(): boolean {
  if (!isDevServerScreenOpen()) return false;
  closeDevServerScreen({ skipNavigate: true, restoreChat: false });
  navigateToCodeChat();
  return true;
}

function stopPolling(): void {
  if (pollTimer != null) {
    window.clearInterval(pollTimer);
    pollTimer = undefined;
  }
}

function startPolling(): void {
  stopPolling();
  if (!isDevServerScreenOpen()) return;
  const tick = () => {
    if (document.hidden || !isDevServerScreenOpen()) return;
    void refreshAll();
  };
  const busy = servers.some((s) => s.status === 'starting' || s.status === 'running');
  pollTimer = window.setInterval(tick, busy ? POLL_FAST_MS : POLL_SLOW_MS);
}

async function closeCompetingMainColumnViews(): Promise<void> {
  const { closeOtherCodeStageViews } = await import('./main-column-overlay');
  await closeOtherCodeStageViews('dev-server');
}

function buildShell(useAppTitlebar: boolean): HTMLElement {
  const root = document.createElement('div');
  root.id = ROOT_ID;
  root.className = 'dev-server-screen is-open';
  const workspacePath = getWorkspacePath().trim();
  const workspaceLabel = getWorkspaceLabel() || 'this workspace';
  root.innerHTML = `
    <header class="dev-server-screen__toolbar"${useAppTitlebar ? ' data-app-titlebar' : ''}>
      <div class="dev-server-screen__heading">
        <span class="dev-server-screen__heading-icon" aria-hidden="true">${iconHtml('appDevServer', { size: 18 })}</span>
        <div class="dev-server-screen__heading-copy">
          <div class="dev-server-screen__title-row">
            <h1 class="dev-server-screen__title">Dev servers</h1>
            <span class="dev-server-screen__summary" data-role="server-summary">
              <span class="dev-server-screen__summary-dot is-loading" data-role="server-summary-dot" aria-hidden="true"></span>
              <span data-role="server-summary-text">Loading…</span>
            </span>
          </div>
          <p class="dev-server-screen__subtitle">Run workspace services and inspect output for <span class="mono" title="${escapeAttr(workspacePath)}">${escapeAttr(workspaceLabel)}</span>.</p>
        </div>
      </div>
      <div class="dev-server-screen__actions">
        <button type="button" class="dev-server-screen__btn" data-action="detect">
          ${iconHtml('sparkles', { size: 14 })}<span>Detect in chat</span>
        </button>
        <button type="button" class="dev-server-screen__btn" data-action="refresh">
          ${iconHtml('refresh', { size: 14 })}<span>Refresh</span>
        </button>
        <button type="button" class="dev-server-screen__btn dev-server-screen__btn--primary" data-action="add" aria-haspopup="dialog" aria-expanded="false">
          ${iconHtml('plus', { size: 14 })}<span>Add server</span>
        </button>
      </div>
    </header>
    <div class="dev-server-screen__body">
      <section class="dev-server-screen__section dev-server-screen__section--servers" aria-label="Server list">
        <div class="dev-server-screen__section-panel">
          <div class="dev-server-screen__list" data-role="server-list"></div>
        </div>
      </section>
      <section class="dev-server-screen__section dev-server-screen__section--logs" data-section="logs" aria-label="Logs">
        <div class="dev-server-screen__section-head">
          <button type="button" class="dev-server-screen__section-toggle" data-action="toggle-logs" aria-expanded="true">
            <span class="dev-server-screen__chevron" aria-hidden="true">▾</span>
            <span class="dev-server-screen__section-title">Logs</span>
          </button>
          <div class="dev-server-log__toolbar">
            <div class="dev-server-log__tabs" data-role="log-tabs"></div>
            <input type="search" class="dev-server-log__filter" data-role="log-filter" placeholder="Filter…" aria-label="Filter logs" />
            <button type="button" class="dev-server-screen__btn" data-action="log-wrap" aria-pressed="true">Wrap</button>
            <button type="button" class="dev-server-screen__btn" data-action="log-clear">Clear</button>
          </div>
        </div>
        <div class="dev-server-screen__section-panel">
          <div class="dev-server-log__output-host" data-role="log-output"></div>
        </div>
      </section>
      <section class="dev-server-screen__section dev-server-screen__section--ports" data-section="ports" aria-label="Listening ports">
        <div class="dev-server-screen__section-head">
          <button type="button" class="dev-server-screen__section-toggle" data-action="toggle-ports" aria-expanded="true">
            <span class="dev-server-screen__chevron" aria-hidden="true">▾</span>
            <span class="dev-server-screen__section-title">Ports (listening)</span>
            <span class="dev-server-screen__section-count" data-role="ports-count">0</span>
          </button>
          <div class="dev-server-ports__toolbar">
            <input
              type="search"
              class="dev-server-log__filter dev-server-ports__filter"
              data-role="ports-filter"
              placeholder="Search…"
              aria-label="Search listening ports"
            />
            <select class="dev-server-ports__scope" data-role="ports-scope" aria-label="Filter ports by source">
              <option value="all">All</option>
              <option value="linked">Dev servers</option>
              <option value="protected">Protected</option>
              <option value="other">Other</option>
            </select>
            <button
              type="button"
              class="dev-server-screen__btn dev-server-screen__btn--compact"
              data-action="ports-refresh"
              aria-label="Refresh port list"
            >
              Refresh
            </button>
            <button
              type="button"
              class="dev-server-screen__btn dev-server-screen__btn--compact"
              data-action="ports-auto"
              aria-pressed="true"
              aria-label="Live port updates"
            >
              Live
            </button>
          </div>
        </div>
        <div class="dev-server-screen__section-panel">
          <div class="dev-server-ports__table" data-role="ports-table"></div>
        </div>
      </section>
    </div>
  `;
  root.querySelector('.dev-server-screen__heading')?.prepend(createBackToChatButton());
  return root;
}

function normalizePathKey(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function resolveWorktreePathForServer(item: DevServerListItem): string {
  const ws = getWorkspacePath().trim();
  const pending = pendingWorktreeById.get(item.id);
  if (pending) return pending;
  const configured = item.def?.worktreeRoot?.trim() || item.worktreeRoot?.trim();
  if (configured) return configured;
  return item.folder?.path ?? ws;
}

/** Bumped on every lookup and on close: only the newest lookup, for the open screen, may publish. */
let worktreeLookupGeneration = 0;

async function refreshWorktreeOptions(): Promise<void> {
  const generation = ++worktreeLookupGeneration;
  const ws = getWorkspacePath().trim();
  const found = new Map<string, ParsedWorktree[]>();
  if (ws) await Promise.all(getWorkspaceFolders().map(async (folder) => {
    const list = await (folder.isMain ? listWorktrees() : listWorktrees(folder.path)).catch(() => null);
    found.set(normalizePathKey(folder.path), list?.ok && list.output
      ? filterUserFacingWorktrees(parseWorktreeListPorcelain(list.output), folder.path)
      : [{ path: folder.path, head: '', detached: false }]);
  }));
  // A slower lookup for workspace A must not overwrite B's options after a
  // switch, or fill a screen that closed or reopened meanwhile.
  if (generation !== worktreeLookupGeneration || !isDevServerScreenOpen() || getWorkspacePath().trim() !== ws) return;
  knownWorktrees.clear();
  for (const [key, list] of found) knownWorktrees.set(key, list);
}

function buildWorktreeSelectOptions(ws = getWorkspacePath().trim()): Array<{ value: string; label: string }> {
  const worktrees = knownWorktrees.get(normalizePathKey(ws)) ?? [];
  if (!worktrees.length && ws) {
    return [{ value: ws, label: 'workspace' }];
  }
  const principal = getPrincipalWorktree(worktrees);
  return worktrees.map((wt) => ({
    value: wt.path,
    label: formatWorktreeOptionLabel(wt, ws, { principalPath: principal?.path, chatTitleFor: worktreeChatTitle }),
  }));
}

function renderWorktreeSelect(
  item: DevServerListItem,
  disabled: boolean,
): HTMLSelectElement {
  const select = document.createElement('select');
  select.className = 'dev-server-screen__worktree-select';
  select.title = 'Worktree';
  select.setAttribute('aria-label', `Worktree for ${item.name}`);
  select.disabled = disabled;

  const selected = resolveWorktreePathForServer(item);
  const options = buildWorktreeSelectOptions(item.folder?.path);
  for (const opt of options) {
    const el = document.createElement('option');
    el.value = opt.value;
    el.textContent = opt.label;
    if (normalizePathKey(opt.value) === normalizePathKey(selected)) {
      el.selected = true;
    }
    select.appendChild(el);
  }

  select.addEventListener('click', (ev) => ev.stopPropagation());
  select.addEventListener('change', (ev) => {
    ev.stopPropagation();
    pendingWorktreeById.set(item.id, select.value);
  });
  return select;
}

function visibleServers(): DevServerListItem[] {
  return servers.filter((server) => server.def != null || server.status !== 'no_guide');
}

function renderServerList(): void {
  const list = document.querySelector<HTMLElement>('[data-role="server-list"]');
  if (!list) return;
  const online = isLocalServerAvailable();
  list.replaceChildren();

  const visible = visibleServers();
  if (!visible.length) {
    if (online) return;

    const empty = document.createElement('div');
    empty.className = 'dev-server-screen__empty';
    empty.innerHTML = `
        <span class="dev-server-screen__empty-icon" aria-hidden="true">${iconHtml('statusFail', { size: 22 })}</span>
        <div class="dev-server-screen__empty-copy">
          <strong>Local server unavailable</strong>
          <span>Open or restart Minnow, then refresh this page.</span>
        </div>
        <button type="button" class="dev-server-screen__btn" data-action="refresh">${iconHtml('refresh', { size: 14 })}<span>Refresh</span></button>
      `;
    list.appendChild(empty);
    return;
  }

  const groups = new Set(visible.map((item) => item.folder?.id ?? MAIN_FOLDER_ID));
  let group = '';
  for (const item of visible) {
    const folderId = item.folder?.id ?? MAIN_FOLDER_ID;
    if (folderId !== group && (groups.size > 1 || item.folder)) {
      const heading = document.createElement('h2');
      heading.className = 'dev-server-screen__folder';
      heading.textContent = item.folder?.name ?? getWorkspaceFolders()[0]?.name ?? 'workspace';
      heading.title = item.folder?.path ?? getWorkspacePath();
      list.appendChild(heading);
    }
    group = folderId;
    const view = deriveDevServerRowView(online, item, item.folder?.path ?? getWorkspacePath(), (path) => displayWorktreeTitle({ path }));
    const row = document.createElement('div');
    row.className = 'dev-server-screen__row';
    row.classList.toggle('is-selected', item.id === selectedId);
    row.dataset.serverId = item.id;

    const dot = document.createElement('span');
    dot.className = `dev-server-screen__dot is-${view.uiState}`;
    dot.setAttribute('role', 'img');
    dot.setAttribute('aria-label', view.uiState.replace('-', ' '));

    const main = document.createElement('button');
    main.type = 'button';
    main.className = 'dev-server-screen__row-main';
    main.title = `Show logs for ${view.name}`;
    main.setAttribute('aria-pressed', item.id === selectedId ? 'true' : 'false');
    main.innerHTML = `
      <div class="dev-server-screen__row-name"></div>
      <div class="dev-server-screen__row-cmd mono"></div>
      <div class="dev-server-screen__row-meta"></div>
    `;
    main.querySelector('.dev-server-screen__row-name')!.textContent = view.name;
    main.querySelector('.dev-server-screen__row-cmd')!.textContent = view.command || '—';
    main.querySelector('.dev-server-screen__row-meta')!.textContent = view.meta;
    main.addEventListener('click', () => {
      selectedId = item.id;
      setActiveLogServer(item.id);
      renderServerList();
    });

    const worktreeSelect = renderWorktreeSelect(item, !view.canStart && !view.canRestart);

    const actions = document.createElement('div');
    actions.className = 'dev-server-screen__row-actions';
    actions.append(worktreeSelect);
    if (view.canStop) {
      actions.append(iconBtn('stop', 'Stop', () => void onStop(item.id)));
    } else {
      actions.append(iconBtn('metricTtft', 'Start', () => void onStart(item.id), !view.canStart));
    }
    if (view.canRestart) {
      actions.append(iconBtn('refresh', 'Restart', () => void onRestart(item.id)));
    }
    if (view.openUrl) {
      actions.append(iconBtn('externalLink', 'Open preview', () => void onOpen(view.openUrl)));
    }
    actions.append(iconBtn('edit', 'Edit', () => openEditForm(item.id), !view.canEdit));
    if (view.canDelete) {
      actions.append(iconBtn('trash', 'Delete', () => void onDelete(item.id), false, true));
    }

    row.append(dot, main, actions);
    list.appendChild(row);
  }
}

function iconBtn(
  icon: IconName,
  title: string,
  onClick: () => void,
  disabled = false,
  danger = false,
): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'dev-server-screen__icon-btn';
  btn.classList.toggle('is-danger', danger);
  btn.appendChild(createIcon(icon, { className: 'dev-server-screen__icon-svg', size: 14 }));
  btn.title = title;
  btn.setAttribute('aria-label', title);
  btn.disabled = disabled;
  btn.addEventListener('click', (ev) => {
    ev.stopPropagation();
    onClick();
  });
  return btn;
}

function openEditForm(id: string | 'new'): void {
  hideEditForm();
  const anchor = document.querySelector<HTMLElement>('[data-action="add"]');
  if (!anchor) return;
  const existing = id === 'new' ? undefined : servers.find((server) => server.id === id);
  closeEditForm = openDevServerFormPopover({
    anchor,
    existing,
    workspacePath: existing?.folder?.path ?? getWorkspacePath().trim(),
    worktrees: buildWorktreeSelectOptions(existing?.folder?.path),
    folders: getWorkspaceFolders().filter((folder) => folder.exists !== false)
      .map((folder) => ({ id: folder.id, name: folder.name, path: folder.path, worktrees: buildWorktreeSelectOptions(folder.path) })),
    getPorts: () => ports,
    nextFreePort: fetchNextFreePort,
    onSave: (values) => existing
      ? updateDevServerApi(existing.id, values)
      : createDevServerApi(values),
    onSaved: () => { void refreshAll(); },
    onClose: () => { closeEditForm = null; },
  });
}

function hideEditForm(): void {
  closeEditForm?.();
  closeEditForm = null;
}

function escapeAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;');
}

function portsSortHeaderCell(label: string, key: PortsSortKey): string {
  const ariaSort = portsListSortAriaSort(portsSort, key);
  const active = portsSort.key === key;
  const dirHint = active ? `, ${portsSort.direction === 'asc' ? 'ascending' : 'descending'}` : '';
  return `<th scope="col" aria-sort="${ariaSort}">
    <button type="button" class="dev-server-ports__sort${active ? ' is-active' : ''}" data-ports-sort="${key}" aria-label="Sort by ${label}${dirHint}">
      <span class="dev-server-ports__sort-label">${label}</span>
      <span class="dev-server-ports__sort-indicator" aria-hidden="true">${active ? (portsSort.direction === 'asc' ? '↑' : '↓') : ''}</span>
    </button>
  </th>`;
}

function renderPorts(): void {
  const host = document.querySelector<HTMLElement>('[data-role="ports-table"]');
  const count = document.querySelector<HTMLElement>('[data-role="ports-count"]');
  if (!host) return;
  if (count) count.textContent = String(ports.length);
  if (!ports.length) {
    host.innerHTML = `<div class="dev-server-screen__empty dev-server-screen__empty--compact"><span class="dev-server-screen__empty-icon" aria-hidden="true">${iconHtml('terminal', { size: 18 })}</span><div class="dev-server-screen__empty-copy"><strong>No listening ports</strong><span>Running services will appear here automatically.</span></div></div>`;
    return;
  }
  const visible = filterListeningPorts(ports, servers, {
    query: portsFilterQuery,
    scope: portsScopeFilter,
  });
  if (!visible.length) {
    host.innerHTML = `<div class="dev-server-screen__empty dev-server-screen__empty--compact"><span class="dev-server-screen__empty-icon" aria-hidden="true">${iconHtml('search', { size: 18 })}</span><div class="dev-server-screen__empty-copy"><strong>No matching ports</strong><span>Try another search or source filter.</span></div></div>`;
    return;
  }
  const sorted = sortListeningPorts(visible, servers, portsSort);
  const rows = sorted
    .map((p) => {
      const attrLabel = p.protected
        ? 'Minnow (protected)'
        : (() => {
            const attr = labelPortAttribution(p, servers);
            return attr ? `← ${attr}` : '';
          })();
      const killDisabled = p.protected ? 'disabled' : '';
      return `<tr>
        <td>${p.port}</td>
        <td>${escapeAttr(p.process)}</td>
        <td>${p.pid}</td>
        <td class="dev-server-ports__attr">${escapeAttr(attrLabel)}</td>
        <td><button type="button" class="dev-server-screen__icon-btn is-danger" data-kill-pid="${p.pid}" data-kill-port="${p.port}" ${killDisabled} aria-label="Kill pid ${p.pid}">${iconHtml('stop', { size: 13, className: 'dev-server-screen__icon-svg' })}</button></td>
      </tr>`;
    })
    .join('');
  host.innerHTML = `<table>
    <thead><tr>
      ${portsSortHeaderCell('Port', 'port')}
      ${portsSortHeaderCell('Process', 'process')}
      ${portsSortHeaderCell('PID', 'pid')}
      ${portsSortHeaderCell('Source', 'source')}
      <th scope="col" class="dev-server-ports__actions-head"><span class="visually-hidden">Actions</span></th>
    </tr></thead>
    <tbody>${rows}</tbody>
  </table>`;
  host.querySelectorAll<HTMLButtonElement>('[data-kill-pid]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const pid = Number(btn.dataset.killPid);
      const port = Number(btn.dataset.killPort);
      void onKill(pid, port);
    });
  });
}

async function refreshPorts(manual = false): Promise<void> {
  if (!isLocalServerAvailable() || !isDevServerScreenOpen() || portsController) return;
  const controller = new AbortController();
  portsController = controller;
  const btn = document.querySelector<HTMLButtonElement>('[data-action="ports-refresh"]');
  if (manual) btn?.classList.add('is-busy');
  try {
    const result = await fetchListeningPorts(controller.signal);
    if (controller.signal.aborted) return;
    ports = result;
    renderPorts();
  } catch {
  } finally {
    if (portsController === controller) portsController = null;
    if (manual) btn?.classList.remove('is-busy');
  }
}

function syncPortsAutoButton(): void {
  const btn = document.querySelector<HTMLButtonElement>('[data-action="ports-auto"]');
  if (!btn) return;
  btn.setAttribute('aria-pressed', portsAuto ? 'true' : 'false');
  btn.title = portsAuto ? 'Live updates on (click to pause)' : 'Live updates off (click to enable)';
}

function syncSectionCollapse(): void {
  const body = document.querySelector<HTMLElement>('.dev-server-screen__body');
  body?.classList.toggle('is-logs-collapsed', logsCollapsed);
  body?.classList.toggle('is-ports-collapsed', portsCollapsed);

  const logsSection = document.querySelector<HTMLElement>('[data-section="logs"]');
  const portsSection = document.querySelector<HTMLElement>('[data-section="ports"]');
  logsSection?.classList.toggle('is-collapsed', logsCollapsed);
  portsSection?.classList.toggle('is-collapsed', portsCollapsed);

  document
    .querySelector<HTMLElement>('[data-action="toggle-logs"]')
    ?.setAttribute('aria-expanded', logsCollapsed ? 'false' : 'true');
  document
    .querySelector<HTMLElement>('[data-action="toggle-ports"]')
    ?.setAttribute('aria-expanded', portsCollapsed ? 'false' : 'true');
}

async function refreshAll(): Promise<void> {
  if (!isDevServerScreenOpen() || refreshController) return;
  const controller = new AbortController();
  refreshController = controller;
  try {
    if (!isLocalServerAvailable()) {
      servers = [];
      ports = [];
      syncServerSummary();
      renderServerList();
      renderPorts();
      startPolling();
      return;
    }
    try {
      const result = await fetchDevServers(controller.signal);
      if (controller.signal.aborted) return;
      servers = result;
    } catch {
      if (controller.signal.aborted) return;
      servers = [];
    }
    if (portsAuto) {
      await refreshPorts();
    }
    if (controller.signal.aborted) return;
    const visible = visibleServers();
    if (!selectedId || !visible.some((server) => server.id === selectedId)) {
      selectedId = visible[0]?.id ?? null;
    }
    syncServerSummary();
    renderServerList();
    renderPorts();
    await syncDevServerLogs(
      visible.map((s) => ({
        id: s.id,
        name: s.name,
        runId: s.runId,
        command: s.command,
      })),
    );
    if (!controller.signal.aborted) startPolling();
  } finally {
    if (refreshController === controller) refreshController = null;
  }
}

function syncServerSummary(): void {
  const summary = deriveHubDevServersSummary(isLocalServerAvailable(), servers);
  const summaryEl = document.querySelector<HTMLElement>('[data-role="server-summary"]');
  const summaryText = document.querySelector<HTMLElement>('[data-role="server-summary-text"]');
  const summaryDot = document.querySelector<HTMLElement>('[data-role="server-summary-dot"]');
  summaryEl?.setAttribute('data-state', summary.uiState);
  if (summaryText) summaryText.textContent = summary.meta;
  if (summaryDot) summaryDot.className = `dev-server-screen__summary-dot is-${summary.uiState}`;
}

async function onStart(id: string): Promise<void> {
  const item = servers.find((s) => s.id === id);
  const ws = getWorkspacePath().trim();
  const worktreeRoot = item ? resolveWorktreePathForServer(item) : ws;
  const options =
    ws && normalizePathKey(worktreeRoot) !== normalizePathKey(ws)
      ? { worktreeRoot }
      : undefined;
  await postDevServerStartById(id, options);
  await refreshAll();
}

async function onStop(id: string): Promise<void> {
  await postDevServerStopById(id);
  await refreshAll();
}

async function onRestart(id: string): Promise<void> {
  const item = servers.find((s) => s.id === id);
  const ws = getWorkspacePath().trim();
  const worktreeRoot = item ? resolveWorktreePathForServer(item) : ws;
  const options =
    ws && normalizePathKey(worktreeRoot) !== normalizePathKey(ws)
      ? { worktreeRoot }
      : undefined;
  await postDevServerRestartById(id, options);
  await refreshAll();
}

async function onDelete(id: string): Promise<void> {
  if (
    !(await appConfirm('Delete this server definition?', {
      confirmLabel: 'Delete',
      danger: true,
    }))
  ) {
    return;
  }
  await deleteDevServerApi(id);
  if (selectedId === id) selectedId = null;
  hideEditForm();
  await refreshAll();
}

async function onOpen(url: string | null): Promise<void> {
  if (!url) return;
  const { openUrlInPreviewPanel } = await import('./preview-panel');
  await openUrlInPreviewPanel(url);
}

async function onKill(pid: number, port: number): Promise<void> {
  if (!(await appConfirm(`Kill process ${pid} on port ${port}?`, { danger: true }))) return;
  const result = await postKillPortOwner(pid, port);
  if (!result.ok) await appAlert(result.error ?? 'Kill failed');
  await refreshAll();
}

/** With several folders the agent looks in each and says which one a server belongs to. */
function setupTask(): string {
  const folders = getWorkspaceFolders();
  if (folders.length < 2) return SETUP_TASK;
  return `${SETUP_TASK}

This workspace has several folders. Check each one, and pass its id as \`folder\` when creating a server outside the main folder:
${folders.map((folder) => `- ${folder.id}: ${folder.path}`).join('\n')}`;
}

async function onDetect(): Promise<void> {
  const { createChatWithMode } = await import('./sidebar');
  const created = await createChatWithMode({ modeId: 'build' });
  if (!created.ok || !created.chatId) {
    await appAlert(created.error || 'Could not create a detection chat.');
    return;
  }
  const chat = sessionState?.chats.find((candidate) => candidate.id === created.chatId);
  if (!chat) {
    await appAlert('Sessions are still loading. Try Detect again in a moment.');
    return;
  }
  try {
    const { sendProgrammaticChatText } = await import('../chat/messaging');
    await sendProgrammaticChatText(chat, DETECT_USER_MESSAGE, {
      parseSlash: false,
      ephemeralContext: setupTask(),
      titleSeed: 'Detect dev servers',
      ownsGlobalStreaming: true,
    });
  } catch (err) {
    await appAlert(err instanceof Error ? err.message : String(err));
  }
}

function wireShellEvents(root: HTMLElement): void {
  root.addEventListener('click', (ev) => {
    const sortBtn = (ev.target as HTMLElement).closest<HTMLButtonElement>('[data-ports-sort]');
    if (sortBtn?.dataset.portsSort) {
      portsSort = cyclePortsListSort(portsSort, sortBtn.dataset.portsSort as PortsSortKey);
      renderPorts();
      return;
    }
    const target = (ev.target as HTMLElement).closest<HTMLElement>('[data-action]');
    if (!target) return;
    const action = target.dataset.action;
    if (action === 'refresh') void refreshAll();
    if (action === 'add') openEditForm('new');
    if (action === 'detect') void onDetect();
    if (action === 'log-clear') clearActiveLog();
    if (action === 'log-wrap') {
      const pressed = target.getAttribute('aria-pressed') !== 'true';
      target.setAttribute('aria-pressed', pressed ? 'true' : 'false');
      setLogWrap(pressed);
    }
    if (action === 'toggle-logs') {
      logsCollapsed = !logsCollapsed;
      syncSectionCollapse();
    }
    if (action === 'toggle-ports') {
      portsCollapsed = !portsCollapsed;
      syncSectionCollapse();
    }
    if (action === 'ports-refresh') void refreshPorts(true);
    if (action === 'ports-auto') {
      portsAuto = !portsAuto;
      syncPortsAutoButton();
      if (portsAuto) void refreshPorts(true);
    }
  });

  const filter = root.querySelector<HTMLInputElement>('[data-role="log-filter"]');
  filter?.addEventListener('input', () => setLogFilter(filter.value));

  const portsFilter = root.querySelector<HTMLInputElement>('[data-role="ports-filter"]');
  portsFilter?.addEventListener('input', () => {
    portsFilterQuery = portsFilter.value;
    renderPorts();
  });
  const portsScope = root.querySelector<HTMLSelectElement>('[data-role="ports-scope"]');
  portsScope?.addEventListener('change', () => {
    portsScopeFilter = (portsScope.value as PortsScopeFilter) || 'all';
    renderPorts();
  });
}

function syncRailButton(): void {
  const btn = document.getElementById('btnDevServers');
  const open = isDevServerScreenOpen();
  btn?.classList.toggle('is-active', open);
  btn?.setAttribute('aria-pressed', open ? 'true' : 'false');
}

export async function openDevServerScreen(): Promise<void> {
  if (isDevServerScreenOpen()) {
    restoreGraphiteMaximizedPanel();
    void refreshAll();
    return;
  }

  const originHash = window.location.hash;
  const [{ unmountCodeChatTranscript }] = await Promise.all([
    import('./messages'), closeCompetingMainColumnViews(),
  ]);

  const area = document.getElementById('chatArea');
  if (!area || isDevServerScreenOpen() || window.location.hash !== originHash) return;
  unmountCodeChatTranscript(area);

  if (!returnChatId && sessionState?.activeId) {
    returnChatId = sessionState.activeId;
  }

  // Graphite's dock can sit alongside or replace this column. The shell
  // menubar owns the top row in both layouts.
  const shell = buildShell(!area.closest('.graphite-surfaces'));
  area.replaceChildren();
  area.appendChild(shell);
  stripMainColumnOverlayClasses();
  area.classList.add(CHAT_AREA_CLASS);
  document.getElementById('mainColumn')?.classList.add(MAIN_COLUMN_CLASS);
  restoreGraphiteMaximizedPanel();

  const tabs = shell.querySelector<HTMLElement>('[data-role="log-tabs"]');
  const output = shell.querySelector<HTMLElement>('[data-role="log-output"]');
  if (tabs && output) initDevServerLogView({ tabsEl: tabs, outputEl: output });

  wireShellEvents(shell);
  syncSectionCollapse();
  syncPortsAutoButton();
  syncRailButton();
  startPolling();
  notifyAskQuestionDisplayContextChanged();
  void import('./preview-electron-visibility').then((m) =>
    m.scheduleElectronPreviewHostVisibilitySync(),
  );
  notifyCodeStageViewChanged();
  await refreshWorktreeOptions();
  await refreshAll();
}

export function closeDevServerScreen(options?: {
  skipNavigate?: boolean;
  restoreChat?: boolean;
}): void {
  if (!isDevServerScreenOpen()) return;

  hideEditForm();
  stopPolling();
  refreshController?.abort();
  refreshController = null;
  portsController?.abort();
  portsController = null;
  teardownDevServerLogView();
  const savedReturnChatId = returnChatId;
  document.getElementById(ROOT_ID)?.remove();
  stripMainColumnOverlayClasses();
  returnChatId = null;
  servers = [];
  ports = [];
  selectedId = null;
  hideEditForm();
  logsCollapsed = false;
  portsCollapsed = false;
  portsAuto = true;
  portsFilterQuery = '';
  portsScopeFilter = 'all';
  portsSort = { ...DEFAULT_PORTS_LIST_SORT };
  knownWorktrees.clear();
  worktreeLookupGeneration += 1;
  pendingWorktreeById.clear();
  syncRailButton();

  if (!options?.skipNavigate) {
    navigateToCodeChat();
  }

  if (options?.restoreChat === false) {
    notifyAskQuestionDisplayContextChanged();
    void import('./preview-electron-visibility').then((m) =>
      m.scheduleElectronPreviewHostVisibilitySync(),
    );
    notifyCodeStageViewChanged();
    return;
  }

  const targetId =
    savedReturnChatId && sessionState?.chats.some((c) => c.id === savedReturnChatId)
      ? savedReturnChatId
      : sessionState?.activeId;
  const chat = targetId ? sessionState?.chats.find((c) => c.id === targetId) : undefined;
  const area = document.getElementById('chatArea');
  if (chat) {
    void import('./messages').then((m) => m.renderChatFromHistory(chat));
  } else if (area) {
    area.replaceChildren();
  }
  notifyAskQuestionDisplayContextChanged();
  void import('./preview-electron-visibility').then((m) =>
    m.scheduleElectronPreviewHostVisibilitySync(),
  );
  notifyCodeStageViewChanged();
}

function onHashChange(): void {
  const hash = window.location.hash;
  if (hash === '#/app/code/dev-server') {
    void openDevServerScreen();
    return;
  }
  if (isDevServerScreenOpen()) {
    closeDevServerScreen({ skipNavigate: true, restoreChat: false });
  }
}

export function initDevServerScreen(): void {
  if (initialized) return;
  initialized = true;

  document.getElementById('btnDevServers')?.addEventListener('click', () => {
    if (isDevServerScreenOpen()) {
      closeDevServerScreen();
      return;
    }
    navigateToCodeDevServers();
  });

  window.addEventListener('hashchange', onHashChange);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && isDevServerScreenOpen()) void refreshAll();
  });

  if (window.location.hash === '#/app/code/dev-server') {
    void openDevServerScreen();
  }
}

/** Workspace folders whose worktree options are loaded (unit tests). */
export function knownWorktreeFoldersForTests(): string[] {
  return [...knownWorktrees.keys()];
}

/** Run the worktree lookup directly (unit tests). */
export function refreshWorktreeOptionsForTests(): Promise<void> {
  return refreshWorktreeOptions();
}
