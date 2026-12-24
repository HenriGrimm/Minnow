/** Chats tab root: the current workspace's conversations. */

import { subscribeSharedLeads } from '../api/computers';
import { getChatItemDotContext, resolveChatItemDotState, subscribeChatInputPending } from '../ui/chat-item-dot';
import { subscribeChatStreamActivity, subscribeChatStreamEnd } from '../chat/streaming-state';
import { isChatPinned } from '../state/chat-groups';
import { projectChatRelationships } from '../state/chat-relationships';
import { formatDraftChatSidebarName, getChatsForWorkspace, isChatArchived, isSidebarListedChat } from '../state/session-workspace-scope';
import { getChatSummaryPreview, isHiddenFromMainSidebar, sessionState } from '../state/sessions';
import { getWorkspaceLabel, getWorkspacePath, subscribeWorkspace } from '../state/workspace';
import { isChatsWorkspacePath } from '../lib/chats-workspace';
import { openNotificationTarget } from '../notifications/navigate';
import { PLACEHOLDER_CHAT_NAME } from '../constants';
import { formatCodeChangeTotalsText, hasCodeChangeTotals } from '../usage/code-change-ledger';
import type { Chat } from '../types';
import { chatPreview } from './chat-preview';
import { attachPullToRefresh, screenHeader, searchField, segmented } from './chrome';
import { el, emptyState, icon, iconButton, shortTime } from './dom';
import { LEAD_GLYPH, leadCard } from './lead';
import { modeGlyph } from './modes';
import type { MobileScreen } from './nav';

export interface ChatsScreenDeps {
  openChat(chatId: string): void;
  newChat(prompt?: string): Promise<boolean>;
  openMenu(): void;
  openModels(): void;
  openAlertsSettings(): void;
}

function chatTitle(chat: Chat): string {
  const name = chat.name?.trim();
  if (name && name !== PLACEHOLDER_CHAT_NAME) return name;
  if (chat.composerDraft?.trim()) return formatDraftChatSidebarName(chat);
  return 'New chat';
}


type ThreadFilter = 'active' | 'archive';

export function listedMobileChats(filter: ThreadFilter = 'active'): Chat[] {
  if (!sessionState) return [];
  const candidates = getChatsForWorkspace(getWorkspacePath(), sessionState)
    .filter((chat) => !isHiddenFromMainSidebar(chat))
    .filter((chat) => !isChatsWorkspacePath(chat.workspacePath ?? ''));
  const family = projectChatRelationships(candidates);
  return candidates.filter((chat) => {
    if (!isSidebarListedChat(chat)) return false;
    const archived = isChatArchived(chat) || family.ancestors(chat.id).some(isChatArchived);
    return archived === (filter === 'archive');
  });
}

const STATUS_LABEL: Record<string, string> = {
  working: 'Working',
  'needs-input': 'Needs you',
  error: 'Failed',
  unread: 'New reply',
};

function buildRow(chat: Chat, deps: ChatsScreenDeps, dot: string): HTMLElement {
  const preview = chatPreview(chat, getChatSummaryPreview(chat.id));
  const changes = chat.codeChangeTotals;
  const changed = hasCodeChangeTotals(changes);
  const status = STATUS_LABEL[dot] ?? (changed && changes ? `Changes to review · ${formatCodeChangeTotalsText(changes)}` : preview);
  const glyph = dot === 'working' ? 'fi-rr-spinner'
    : dot === 'needs-input' || dot === 'error' ? 'fi-rr-exclamation'
      : dot === 'unread' || changed ? 'fi-rr-check-circle'
        : chat.gitBranch ? 'fi-rr-code-branch' : modeGlyph(chat.modeId);
  return el(
    'button',
    {
      className: `m-chat-row m-chat-row--${dot}${changed ? ' m-chat-row--changed' : ''}`,
      attrs: { type: 'button' },
      dataset: { chatId: chat.id },
      on: { click: () => deps.openChat(chat.id) },
    },
    el('span', { className: 'm-chat-row__avatar' }, icon(glyph, 14)),
    el(
      'span',
      { className: 'm-chat-row__main' },
      el(
        'span',
        { className: 'm-chat-row__top' },
        el('span', { className: 'm-chat-row__title', text: chatTitle(chat) }),
        chat.startedByLead || chat.leadElsewhere ? el('span', {
          className: 'm-chat-row__lead',
          attrs: { role: 'img', 'aria-label': 'Started by the Lead', title: 'Started by the Lead' },
        }, icon(LEAD_GLYPH, 11)) : null,
        isChatPinned(chat) ? el('span', { className: 'm-chat-row__pin' }, icon('fi-rr-thumbtack', 12)) : null,
      ),
      el(
        'span',
        { className: 'm-chat-row__bottom' },
        el('span', { className: 'm-chat-row__preview', text: status }),
      ),
    ),
    el('span', { className: 'm-chat-row__time', text: shortTime(chat.lastMessageAt ?? chat.updatedAt) }),
  );
}


export function createChatsScreen(deps: ChatsScreenDeps): MobileScreen {
  let filter: ThreadFilter = 'active';
  let query = '';
  let frame = 0;
  let visible = true;
  let disposed = false;

  const menu = iconButton('fi-rr-menu-burger', 'Open menu', deps.openMenu);
  const notifications = el('button', {
    className: 'm-icon-btn m-phone-activity-trigger',
    attrs: { type: 'button', 'aria-label': 'Activity', disabled: true },
  }, icon('fi-rr-bell', 16));
  const search = searchField('Search chats', (text) => {
    query = text.toLowerCase();
    render();
  });
  search.el.id = 'mobileThreadSearch';
  search.el.hidden = true;
  const searchToggle = iconButton('fi-rr-search', 'Search chats', () => {
    search.el.hidden = !search.el.hidden;
    searchToggle.setAttribute('aria-expanded', String(!search.el.hidden));
    if (search.el.hidden) {
      search.clear();
      query = '';
      render();
    } else search.input.focus();
  });
  searchToggle.setAttribute('aria-expanded', 'false');
  searchToggle.setAttribute('aria-controls', search.el.id);
  const header = screenHeader({ title: 'Chats', large: true, leading: menu, actions: [searchToggle, notifications] });
  const list = el('div', { className: 'm-list', attrs: { role: 'list' } });
  const body = el('div', { className: 'm-screen__body' }, list);
  const filters = segmented<ThreadFilter>('Chat filter', [
    { value: 'active', label: 'Active' },
    { value: 'archive', label: 'Archive' },
  ], filter, (value) => {
    filter = value;
    body.scrollTop = 0;
    render();
  });
  const modelCard = createMobileModelCard(deps.openModels);
  const prompt = el('textarea', {
    attrs: { rows: 1, placeholder: 'Start a chat…', 'aria-label': 'Start a chat', spellcheck: 'false' },
  });
  const send = el('button', {
    className: 'm-thread-starter__send',
    attrs: { type: 'submit', 'aria-label': 'Send message', disabled: true },
  }, icon('fi-rr-arrow-small-up', 18));
  const newThread = el('button', {
    className: 'm-thread-starter__new',
    attrs: { type: 'button' },
    on: { click: () => void deps.newChat() },
  }, icon('fi-rr-edit', 15), 'New chat');
  const form = el('form', { className: 'm-thread-starter' }, prompt,
    el('div', { className: 'm-thread-starter__controls' }, newThread, send));
  prompt.addEventListener('input', () => { send.disabled = !prompt.value.trim(); });
  prompt.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      if (!send.disabled) form.requestSubmit();
    }
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    if (send.disabled || !prompt.value.trim()) return;
    send.disabled = true;
    const captured = prompt.value;
    try {
      if (await deps.newChat(captured.trim()) && prompt.value === captured) prompt.value = '';
    } finally {
      send.disabled = !prompt.value.trim();
    }
  });
  const root = el(
    'section',
    { className: 'm-screen m-screen--root m-graphite-threads', dataset: { screen: 'chats' } },
    header.el,
    search.el,
    modelCard.el,
    filters.el,
    body,
    form,
  );

  attachPullToRefresh(body, async () => {
    const { loadSessionsFromStorage } = await import('../state/sessions');
    await loadSessionsFromStorage({ force: true });
    render();
  });

  let closeActivity: (() => void) | undefined;
  let disposeActivity: (() => void) | undefined;
  void import('../ui/agent-activity-panel').then((activity) => {
    if (disposed) return;
    closeActivity = activity.closeAgentActivityPanel;
    disposeActivity = activity.initAgentActivityMenubar(notifications, {
      phone: true,
      open(item) {
        const record = item.notifications.at(-1);
        if (record) void openNotificationTarget(record);
        else if (item.chatId) deps.openChat(item.chatId);
      },
      settings: deps.openAlertsSettings,
    });
    notifications.disabled = false;
  });

  function render(): void {
    frame = 0;
    const label = getWorkspaceLabel() || 'Minnow';
    header.setSubtitle(getWorkspaceLabel());
    const all = listedMobileChats(filter);
    list.setAttribute('aria-label', filter === 'archive' ? 'Archived chats' : 'Active chats');
    const chats = query
      ? all.filter((chat) => `${chatTitle(chat)} ${chatPreview(chat, getChatSummaryPreview(chat.id))}`.toLowerCase().includes(query))
      : all;
    const ctx = getChatItemDotContext(null);
    const groups = new Map<string, HTMLElement[]>([
      ['Needs you', []], ['Running', []], ['Pinned', []], ['Ready', []], ['Earlier', []],
    ]);
    // The Lead sits above the groups, as at the top of the desktop sidebar. A search lists it as a row.
    const workspacePath = getWorkspacePath();
    const card = filter === 'active' && !query && sessionState
      ? leadCard(sessionState.chats, isChatsWorkspacePath(workspacePath) ? '' : workspacePath, {
        open: deps.openChat,
        start: startLead,
        starting: startingLead,
      })
      : null;
    const leadId = card?.dataset.chatId;
    for (const chat of chats) {
      if (chat.id === leadId) continue;
      const status = resolveChatItemDotState(chat, ctx);
      const hasChanges = hasCodeChangeTotals(chat.codeChangeTotals);
      const group = status === 'needs-input' ? 'Needs you' : status === 'working' ? 'Running'
        : isChatPinned(chat) ? 'Pinned' : status === 'unread' || hasChanges ? 'Ready' : 'Earlier';
      groups.get(group)?.push(buildRow(chat, deps, status));
    }
    const nodes: HTMLElement[] = [];
    if (card) nodes.push(card);
    for (const [title, rows] of groups) {
      if (!rows.length) continue;
      nodes.push(el('h2', { className: 'm-section-label m-graphite-thread-group' },
        el('span', { text: title }), el('span', { className: 'm-mono', text: String(rows.length) })), ...rows);
    }
    if (nodes.length === (card ? 1 : 0) && !leadId) {
      if (query) nodes.push(emptyState({ glyph: 'fi-rr-search', title: 'No matching chats' }));
      else if (filter === 'archive') nodes.push(emptyState({ glyph: 'fi-rr-box', title: 'No archived chats' }));
      else nodes.push(emptyState({
        glyph: 'fi-rr-comment',
        title: 'No active chats',
        body: `Start a conversation in ${label}.`,
      }));
    }
    list.replaceChildren(...nodes);
  }

  let startingLead = false;
  function startLead(): void {
    if (startingLead) return;
    startingLead = true;
    render();
    void import('../ui/lead-start')
      .then(module => module.startWorkspaceLead())
      .finally(() => {
        startingLead = false;
        if (!disposed) render();
      });
  }

  function schedule(): void {
    if (!visible || frame) return;
    frame = requestAnimationFrame(render);
  }

  const unsubs: (() => void)[] = [];
  void import('../ui/sidebar').then(({ subscribeSidebarRender }) => {
    if (!disposed) unsubs.push(subscribeSidebarRender(schedule));
  });
  unsubs.push(subscribeWorkspace(schedule));
  unsubs.push(subscribeSharedLeads(schedule));
  unsubs.push(subscribeChatStreamEnd(schedule));
  unsubs.push(subscribeChatInputPending(schedule));
  // Stream deltas only flip a row into Working; one paint per burst is enough.
  let streamTimer = 0;
  unsubs.push(
    subscribeChatStreamActivity(() => {
      if (streamTimer) return;
      streamTimer = window.setTimeout(() => {
        streamTimer = 0;
        schedule();
      }, 1000);
    }),
  );
  render();

  return {
    key: 'chats',
    el: root,
    onShow() {
      visible = true;
      render();
      void modelCard.refresh();
    },
    onHide() {
      visible = false;
      closeActivity?.();
      modelCard.pause();
    },
    dispose() {
      disposed = true;
      cancelAnimationFrame(frame);
      window.clearTimeout(streamTimer);
      for (const unsub of unsubs) unsub();
      disposeActivity?.();
      modelCard.dispose();
    },
  };
}

/** Live model summary used in the phone list and drawer. */
export function createMobileModelCard(openModels: () => void) {
  const dot = el('span', { className: 'm-model-summary__dot' });
  const title = el('span', { className: 'm-model-summary__title', text: 'Local models' });
  const status = el('span', { className: 'm-model-summary__status' });
  const action = el('span', { className: 'm-model-summary__action', text: 'Open Models' });
  const spark = el('span', { className: 'm-model-summary__spark', attrs: { 'aria-hidden': 'true', hidden: true } });
  const root = el('button', {
    className: 'm-model-summary',
    attrs: { type: 'button', hidden: true },
    on: { click: openModels },
  }, dot, el('span', { className: 'm-model-summary__copy' }, title, status), spark, action);
  let request: AbortController | undefined;
  let unsubscribeActivity: (() => void) | undefined;
  let serveId: string | undefined;
  let lastSample = 0;
  const samples: number[] = [];

  function pause(): void {
    request?.abort();
    unsubscribeActivity?.();
    unsubscribeActivity = undefined;
  }

  async function refresh(): Promise<void> {
    pause();
    const controller = new AbortController();
    request = controller;
    try {
      const { listModelServes } = await import('../models/api-client');
      const rows = await listModelServes(AbortSignal.any([controller.signal, AbortSignal.timeout(4_000)]));
      if (controller.signal.aborted) return;
      const live = rows.find(row => row.status === 'running') ?? rows.find(row => row.status === 'starting');
      if (live?.id !== serveId) {
        serveId = live?.id;
        lastSample = 0;
        samples.length = 0;
        spark.hidden = true;
        spark.replaceChildren();
      }
      root.hidden = !live;
      if (!live) return;
      root.dataset.state = live.status;
      title.textContent = live.modelLabel || 'Local models';
      status.textContent = live.status === 'running' ? 'Ready' : 'Loading…';
      action.hidden = live.status === 'running';
      if (live.status !== 'running') return;
      const { subscribeServeActivityFeed } = await import('../models/serve-activity-feed');
      if (controller.signal.aborted) return;
      unsubscribeActivity = subscribeServeActivityFeed(activity => {
        if (activity.serveId !== live.id || activity.updatedAt <= lastSample) return;
        lastSample = activity.updatedAt;
        const rate = activity.slots.find(slot => slot.state === 'generating')?.tokensPerSecond;
        if (!activity.available || activity.stale || rate == null || !Number.isFinite(rate) || rate <= 0) {
          status.textContent = 'Ready';
          return;
        }
        status.textContent = `${Math.round(rate)} tok/s · on your computer`;
        samples.push(rate);
        if (samples.length > 15) samples.shift();
        const max = Math.max(...samples);
        spark.replaceChildren(...samples.map(sample => {
          const bar = el('span');
          bar.style.height = `${Math.max(18, sample / max * 100)}%`;
          return bar;
        }));
        spark.hidden = false;
      });
    } catch {
      if (!controller.signal.aborted) status.textContent = 'Unavailable';
    }
  }
  void refresh();
  return { el: root, refresh, pause, dispose: pause };
}
