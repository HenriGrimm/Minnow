import '../styles/graphite-workspace.css';
import { registerCommandSource } from '../ui/command-registry';
import { bindNewThreadDrop } from '../ui/composer-drop';
import { createIcon } from '../ui/icon';
import { CHAT_SIDEBAR_CHANGED_EVENT } from '../ui/layout-events';
import { isNarrowLayout, NARROW_MQ } from '../ui/mobile-layout';
import { buildMenuItems, openRegisteredMenu } from '../ui/menu-registry';
import { closeWorkspaceMenu } from '../ui/workspace-recent-menu';
import { subscribeModelInventory } from '../models/inventory-events';
import type { ServeRecord } from '../models/api-client';
import { getServeActivityMap, subscribeServeActivityFeed } from '../models/serve-activity-feed';
import { getOsView, subscribeInstances } from './instances';
import { createLocalModelCard } from './local-model-card';
import { launchApp, navigateToCodeChat, navigateToCodeDevServers, navigateToCodeMap } from './router';
import { syncWorkspaceMenubarPlacement } from './workspace-menubar';

function move(element: HTMLElement, target: HTMLElement, before: Element | null = null): void {
  if (element.parentElement !== target) target.insertBefore(element, before);
}

/** Keep the same thread list and actions when apps change or the viewport crosses the drawer breakpoint. */
export function initGraphiteWorkspace(rail: HTMLElement, menubar: HTMLElement): () => void {
  const html = document.documentElement;
  const body = document.getElementById('appBody');
  const sidebar = document.getElementById('chatSidebar');
  const sidebarResizer = document.getElementById('chatSidebarResizer');
  const stage = document.getElementById('osStage');
  const nav = rail.querySelector<HTMLElement>('.mn-os-app-rail__nav');
  if (!body || !sidebar || !nav) return () => {};

  const workspaceSlot = document.createElement('div');
  workspaceSlot.id = 'osGraphiteWorkspaceSlot';
  workspaceSlot.className = 'mn-graphite-workspace-slot';
  workspaceSlot.hidden = true;

  const actions = document.createElement('div');
  actions.className = 'mn-graphite-thread-actions';
  actions.hidden = true;
  const create = document.createElement('button');
  create.className = 'mn-graphite-thread-new';
  create.type = 'button';
  create.setAttribute('aria-keyshortcuts', 'Control+N Meta+N');
  create.append(createIcon('edit', { size: 14 }));
  const label = document.createElement('span');
  label.textContent = 'New chat';
  const shortcut = document.createElement('kbd');
  shortcut.textContent = /Mac|iPhone|iPad/i.test(navigator.platform) ? '⌘N' : 'Ctrl+N';
  shortcut.setAttribute('aria-hidden', 'true');
  create.append(label, shortcut);
  create.addEventListener('click', () => {
    void import('../ui/sidebar').then(({ createChat }) => createChat());
  });
  bindNewThreadDrop(create, drop => {
    void import('../ui/sidebar').then(({ createChat }) => createChat(drop));
  });
  actions.appendChild(create);

  const onNewThreadKeydown = (event: KeyboardEvent): void => {
    if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey) return;
    if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'n') return;
    if (getOsView() !== 'app' || html.classList.contains('os-workspace-gate-open')) return;
    event.preventDefault();
    if (!event.repeat) create.click();
  };
  document.addEventListener('keydown', onNewThreadKeydown);

  const search = menubar.querySelector<HTMLElement>('.mn-os-mb-search');
  const sidebarToggle = menubar.querySelector<HTMLButtonElement>('.mn-os-mb-chat-toggle');
  const navigation = menubar.querySelector<HTMLElement>('.mn-os-mb-left');
  const shell = menubar.parentElement;
  let navigationWidth: number | undefined;
  const syncNavigationWidth = (width: number): void => {
    if (!shell || navigationWidth === width) return;
    navigationWidth = width;
    shell.style.setProperty('--mn-titlebar-measured-navigation-width', `${width}px`);
  };
  const navigationObserver = typeof ResizeObserver === 'undefined' ? undefined : new ResizeObserver(([entry]) => {
    if (entry) syncNavigationWidth(entry.borderBoxSize?.[0]?.inlineSize ?? entry.target.getBoundingClientRect().width);
  });
  if (navigation && navigationObserver) navigationObserver.observe(navigation, { box: 'border-box' });
  const menubarActions = menubar.querySelector<HTMLElement>('.mn-os-mb-right');
  const workspaceActions = menubar.querySelector<HTMLElement>('.mn-os-workspace-actions');
  const modelsTrigger = workspaceActions?.querySelector<HTMLButtonElement>('[aria-controls="modelsSystemPopover"]');

  const localModel = createLocalModelCard(() => launchApp('models', { modelsSection: 'server' }));
  const modelCard = localModel.element;

  const auxiliary = document.createElement('div');
  auxiliary.className = 'mn-graphite-auxiliary';
  const footer = document.createElement('div');
  footer.className = 'mn-graphite-sidebar-footer';
  footer.id = 'osGraphiteSidebarFooter';
  auxiliary.append(modelCard, footer);
  rail.insertBefore(workspaceSlot, nav);
  rail.insertBefore(actions, nav);
  rail.appendChild(auxiliary);

  let desktop = false;
  let sidebarShown = false;
  let stageMotion: Animation | undefined;
  const menubarMotion: Animation[] = [];
  let modelRequest: AbortController | null = null;
  let stopModelActivity: (() => void) | undefined;
  /** Subscribe to the activity feed only while a running model is on the card. */
  const syncModelActivity = (): void => {
    if (localModel.trackedServeId()) {
      stopModelActivity ??= subscribeServeActivityFeed(localModel.paint);
    } else {
      stopModelActivity?.();
      stopModelActivity = undefined;
    }
  };
  const setModelServe = (serve: ServeRecord | null, others = 0): void => {
    localModel.setServe(serve, others);
    syncModelActivity();
  };
  const refreshModel = async () => {
    if (!sidebarShown || document.hidden || modelRequest) return;
    const controller = new AbortController();
    modelRequest = controller;
    try {
      const { listModelServes } = await import('../models/api-client');
      const rows = await listModelServes(AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]));
      if (controller.signal.aborted || !sidebarShown) return;
      const live = rows.filter((row) => row.status === 'running' || row.status === 'starting' || row.status === 'unhealthy');
      const serve = live.find((row) => row.status === 'running')
        ?? live.find((row) => row.status === 'starting')
        ?? live[0]
        ?? null;
      const wasTracked = localModel.trackedServeId();
      setModelServe(serve, Math.max(0, live.length - 1));
      // Replay the cached sample so a newly shown model paints at once.
      const tracked = localModel.trackedServeId();
      if (tracked && tracked !== wasTracked) {
        const sample = getServeActivityMap().get(tracked);
        if (sample) localModel.paint(sample);
      }
    } catch {
      if (!controller.signal.aborted && !modelCard.hidden) {
        localModel.setUnavailable();
        syncModelActivity();
      }
    } finally {
      if (modelRequest === controller) modelRequest = null;
    }
  };
  const unregisterCommands = registerCommandSource('graphite-code-views', () => [
    { id: 'graphite-code-chat', title: 'Open Code chats', group: 'Code', keywords: 'threads conversations', run: navigateToCodeChat },
    { id: 'graphite-code-servers', title: 'Open Dev servers', group: 'Code', keywords: 'preview ports local server', run: navigateToCodeDevServers },
    { id: 'graphite-code-map', title: 'Open Code map', group: 'Code', keywords: 'workspace architecture graph', run: navigateToCodeMap },
    {
      id: 'graphite-model-quick-controls',
      title: 'Quick model controls',
      group: 'Models',
      available: () => sidebarShown,
      run: () => modelsTrigger?.click(),
    },
    {
      id: 'graphite-workspace-wiki',
      title: 'Open Minnow wiki',
      group: 'Workspace',
      keywords: 'help documentation user manual',
      run: async () => {
        const { openProductWiki } = await import('../ui/product-wiki');
        openProductWiki();
      },
    },
    {
      id: 'graphite-workspace-plugins',
      title: 'Plugin commands',
      group: 'Workspace',
      available: () => sidebarShown && buildMenuItems({ kind: 'menubar.plugins' }).length > 0,
      run: () => {
        if (search) openRegisteredMenu({ target: { kind: 'menubar.plugins' }, label: 'Plugin commands', anchor: search, restoreFocus: search });
      },
    },
  ]);
  function syncPreviewLayout(): void {
    if (!window.minnow?.preview) return;
    void import('../ui/preview-electron-visibility').then((preview) => {
      preview.scheduleElectronPreviewHostLayoutSync();
      preview.scheduleSecondaryPreviewHostLayoutSync();
    });
  }

  function stopStageMotion(): void {
    stageMotion = undefined;
    workspaceSlot.style.removeProperty('min-height');
    footer.style.removeProperty('min-height');
    if (html.classList.contains('mn-graphite-sidebar-motion')) {
      html.classList.remove('mn-graphite-sidebar-motion');
      syncPreviewLayout();
    }
  }

  function stopMenubarMotion(): void {
    for (const animation of menubarMotion.splice(0)) animation.cancel();
    menubar.classList.remove('mn-graphite-menubar--moving');
  }

  function animateMenubar(from: DOMRect | undefined, duration: number): void {
    const timing = { duration, easing: getComputedStyle(menubar).getPropertyValue('--ease-out').trim() || 'ease-out' };
    if (sidebarToggle?.animate && from?.width) {
      const to = sidebarToggle.getBoundingClientRect();
      const x = from.left - to.left;
      const y = from.top - to.top;
      if (to.width && (x || y)) {
        menubar.classList.add('mn-graphite-menubar--moving');
        const animation = sidebarToggle.animate({ translate: [`${x}px ${y}px`, '0px 0px'] }, timing);
        animation.onfinish = () => menubar.classList.remove('mn-graphite-menubar--moving');
        menubarMotion.push(animation);
      }
    }
    const controls = menubar.querySelectorAll<HTMLElement>(sidebarShown ? '.mn-os-mb-brand' :
      '.mn-os-mb-workspace-slot, .mn-os-mb-app-sep, .mn-os-mb-appname, .mn-os-mb-right > *');
    for (const control of controls) {
      if (control.getClientRects().length && control.animate) {
        menubarMotion.push(control.animate({ opacity: [0, 1] }, timing));
      }
    }
  }

  const sync = (animateToggle = false): void => {
    const nextDesktop = !isNarrowLayout();
    const canShow = nextDesktop && getOsView() === 'app' && !html.classList.contains('os-workspace-gate-open');
    const nextShown = canShow && !sidebar.classList.contains('collapsed');
    const desktopChanged = nextDesktop !== desktop;
    const visibilityChanged = nextShown !== sidebarShown;
    const animate = animateToggle && desktop && canShow && visibilityChanged &&
      Boolean(stage) &&
      !html.hasAttribute('data-reduce-motion') && !window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
    if (desktopChanged || visibilityChanged) closeWorkspaceMenu();

    const toggleBefore = animate ? sidebarToggle?.getBoundingClientRect() : undefined;
    if (desktopChanged || visibilityChanged || !canShow) stopMenubarMotion();
    if (animate) {
      // Keep the thread list still when the workspace and footer controls move.
      if (!nextShown) {
        const workspaceHeight = workspaceSlot.getBoundingClientRect().height;
        const footerHeight = footer.getBoundingClientRect().height;
        workspaceSlot.style.minHeight = `${workspaceHeight}px`;
        footer.style.minHeight = `${footerHeight}px`;
      }
      html.classList.add('mn-graphite-sidebar-motion');
    } else if (desktopChanged || visibilityChanged || !canShow) {
      stopStageMotion();
    }
    if (!nextShown && canShow && rail.contains(document.activeElement)) sidebarToggle?.focus({ preventScroll: true });
    desktop = nextDesktop;
    sidebarShown = nextShown;
    html.classList.toggle('mn-graphite-workspace', desktop);
    html.classList.toggle('mn-graphite-sidebar-open', sidebarShown);
    rail.toggleAttribute('inert', desktop && !sidebarShown);
    workspaceSlot.hidden = !canShow;
    actions.hidden = !canShow;
    auxiliary.hidden = !canShow;
    if (desktop) move(sidebar, rail, auxiliary);
    else move(sidebar, body, body.firstElementChild);
    if (sidebarResizer) move(sidebarResizer, desktop ? rail : sidebar, desktop ? auxiliary : null);
    const threadViews = document.getElementById('chatListViews');
    if (threadViews) {
      const target = canShow ? footer : document.getElementById('chatSidebarMain');
      if (target) move(threadViews, target, canShow ? target.firstElementChild : null);
    }
    if (workspaceActions && menubarActions) {
      const focused = document.activeElement;
      move(workspaceActions, sidebarShown ? footer : menubarActions);
      if (focused instanceof HTMLElement && workspaceActions.contains(focused) && document.activeElement !== focused) {
        focused.focus({ preventScroll: true });
      }
    }
    syncWorkspaceMenubarPlacement();
    if (desktopChanged || visibilityChanged) window.dispatchEvent(new window.Event('minnow:graphite-workspace-changed'));
    if (!navigationObserver && navigation) syncNavigationWidth(navigation.getBoundingClientRect().width);
    if (animate) {
      const transition = stage?.getAnimations?.().find(animation =>
        'transitionProperty' in animation && ['margin-inline-start', 'margin-left'].includes(String(animation.transitionProperty)));
      stageMotion = transition;
      const duration = transition?.effect?.getComputedTiming().duration;
      if (transition && typeof duration === 'number') {
        animateMenubar(toggleBefore, duration);
        syncPreviewLayout();
        const finish = () => { if (stageMotion === transition) stopStageMotion(); };
        void transition.finished.then(finish, finish);
      } else {
        stopStageMotion();
      }
    }
    if (visibilityChanged && sidebarShown) void refreshModel();
    if (!sidebarShown) {
      modelRequest?.abort();
      setModelServe(null);
    }
  };

  const onLayoutChange = () => sync();
  const onSidebarChange = () => sync(true);
  const breakpoint = window.matchMedia?.(NARROW_MQ);
  breakpoint?.addEventListener?.('change', onLayoutChange);
  window.addEventListener(CHAT_SIDEBAR_CHANGED_EVENT, onSidebarChange);
  window.addEventListener('minnow:workspace-gate-changed', onLayoutChange);
  const onModelRefresh = () => { void refreshModel(); };
  window.addEventListener('focus', onModelRefresh);
  document.addEventListener('visibilitychange', onModelRefresh);
  const unsubscribeModelInventory = subscribeModelInventory(onModelRefresh);
  const modelTimer = window.setInterval(onModelRefresh, 10_000);
  const unsubscribe = subscribeInstances(onLayoutChange);
  sync();

  return () => {
    document.removeEventListener('keydown', onNewThreadKeydown);
    navigationObserver?.disconnect();
    shell?.style.removeProperty('--mn-titlebar-measured-navigation-width');
    unsubscribe();
    breakpoint?.removeEventListener?.('change', onLayoutChange);
    window.removeEventListener(CHAT_SIDEBAR_CHANGED_EVENT, onSidebarChange);
    window.removeEventListener('minnow:workspace-gate-changed', onLayoutChange);
    window.removeEventListener('focus', onModelRefresh);
    document.removeEventListener('visibilitychange', onModelRefresh);
    window.clearInterval(modelTimer);
    unsubscribeModelInventory();
    unregisterCommands();
    modelRequest?.abort();
    setModelServe(null);
    stopStageMotion();
    stopMenubarMotion();
    rail.removeAttribute('inert');
    html.classList.remove('mn-graphite-workspace', 'mn-graphite-sidebar-open');
    move(sidebar, body, body.firstElementChild);
    if (sidebarResizer) move(sidebarResizer, sidebar);
    const threadViews = document.getElementById('chatListViews');
    const sidebarMain = document.getElementById('chatSidebarMain');
    if (threadViews && sidebarMain) move(threadViews, sidebarMain);
    if (workspaceActions && menubarActions) move(workspaceActions, menubarActions);
    syncWorkspaceMenubarPlacement();
    workspaceSlot.remove();
    actions.remove();
    auxiliary.remove();
  };
}
