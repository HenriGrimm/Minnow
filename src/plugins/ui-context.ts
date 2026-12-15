import { mountPluginDom, type PluginDomRender, type PluginMountPosition } from './dom';
import { getPluginChatUsage, getPluginWorkspaceUsage, subscribePluginChatUsage, subscribePluginWorkspaceUsage, type PluginChatUsage } from './usage';
import { registerPluginApp } from '../os/app-registry';
import { getInstanceSnapshot, getForegroundAppId, closeInstance } from '../os/instances';
import { registerMenuContributor, openRegisteredMenu, type MenuContributor, type MenuContributorOptions } from '../ui/menu-registry';
import { closeContextMenu, type MenuItem } from '../ui/context-menu';
import { registerCommandSource, type Command } from '../ui/command-registry';
import { executeTool } from '../tools/client';
import { isOsIconName, type OsIconName } from '../os/icons';
import type { PluginAppId } from '../os/types';
import { registerPluginSlashCommand, type PluginSlashCommand } from '../chat/slash-commands/registry';
import { createBackToChatButton } from '../ui/back-to-chat';
import { loadPluginCatalog } from './package-catalog';

export interface PluginAppOptions {
  id: string;
  name: string;
  description?: string;
  icon?: OsIconName;
}

/** Trusted UI API. Direct document access is also available to the module. */
export function createPluginUiContext(pluginId: string, release: string, tools: string[]) {
  const controller = new AbortController();
  const cleanups = new Set<() => void>();
  const ids = new Set<string>();
  const assertActive = () => {
    if (controller.signal.aborted) throw new Error('Plugin UI is no longer active');
  };
  function own(cleanup: () => void): () => void {
    if (controller.signal.aborted) { cleanup(); return () => {}; }
    let disposed = false;
    const dispose = () => { if (disposed) return; disposed = true; cleanups.delete(dispose); cleanup(); };
    cleanups.add(dispose);
    return dispose;
  }
  function contributionId(kind: string, id: string): string {
    assertActive();
    if (!/^[a-z][a-z0-9_]{0,23}$/.test(id)) throw new Error('Contribution id must be snake_case, at most 24 characters');
    const key = `plugin-${pluginId}:${kind}:${id}`;
    if (ids.has(key)) throw new Error('Duplicate plugin contribution id');
    ids.add(key);
    own(() => { ids.delete(key); });
    return key;
  }
  function guardItems(items: MenuItem[]): MenuItem[] {
    return items.map(item => {
      if (item.kind === 'submenu') {
        const children = item.items;
        return { ...item, items: () => controller.signal.aborted ? [] : guardItems(typeof children === 'function' ? children() : children) };
      }
      if (item.kind === 'heading' || item.kind === 'separator') return { ...item };
      return { ...item, onSelect: () => { assertActive(); return item.onSelect(); } };
    });
  }
  const context = {
    pluginId,
    signal: controller.signal,
    onCleanup: own,
    mount(selector: string, render: PluginDomRender, position?: PluginMountPosition) {
      assertActive();
      return own(mountPluginDom(selector, render, position));
    },
    mountSlot(name: string, render: PluginDomRender, position?: PluginMountPosition) {
      assertActive();
      if (!/^[a-z][a-z0-9.-]*$/.test(name)) throw new Error('Invalid UI slot name');
      return own(mountPluginDom(`[data-plugin-slot="${name}"]`, render, position));
    },
    getChatUsage: getPluginChatUsage,
    getWorkspaceUsage: getPluginWorkspaceUsage,
    onChatUsage(listener: (usage: PluginChatUsage) => void, chatId?: string) {
      assertActive();
      return own(subscribePluginChatUsage(listener, chatId));
    },
    onWorkspaceUsage(listener: Parameters<typeof subscribePluginWorkspaceUsage>[0]) {
      assertActive();
      return own(subscribePluginWorkspaceUsage(listener));
    },
    async callTool(tool: string, args: Record<string, unknown> = {}) {
      assertActive();
      if (!tools.includes(tool)) throw new Error('UI can call only its plugin’s declared tools');
      const catalog = await loadPluginCatalog<{ packages?: { id: string; enabled: boolean; release: string }[] }>({ signal: controller.signal, fresh: true }).catch(() => null);
      if (!catalog?.packages?.some((p: { id: string; enabled: boolean; release: string }) => p.id === pluginId && p.enabled && p.release === release)) throw new Error('Plugin changed; refresh its UI');
      const result = await executeTool(`plugin__${pluginId.replace(/-/g, '_')}__${tool}`, args, {
        modeId: 'general', signal: controller.signal, pluginRelease: release,
      });
      return result.content;
    },
    registerMenu(id: string, contribute: MenuContributor, options?: MenuContributorOptions) {
      const key = contributionId('menu', id);
      return own(registerMenuContributor(key, target => controller.signal.aborted ? null : guardItems(contribute(target) ?? []), options));
    },
    openMenu(options: Parameters<typeof openRegisteredMenu>[0]) {
      assertActive();
      const handle = openRegisteredMenu({ ...options, items: guardItems(options.items ?? []) });
      own(handle.close);
      return handle;
    },
    registerCommand(command: Command) {
      const key = contributionId('command', command.id);
      return own(registerCommandSource(key, () => controller.signal.aborted ? [] : [{
        ...command, id: key, run: () => { assertActive(); return command.run(); },
      }]));
    },
    registerSlashCommand(command: PluginSlashCommand) {
      contributionId('slash', command.id);
      return own(registerPluginSlashCommand(pluginId, {
        ...command, run: input => { assertActive(); return command.run(input); },
      }));
    },
    registerApp(options: PluginAppOptions, mount: (root: HTMLElement) => void | (() => void) | Promise<void | (() => void)>) {
      contributionId('app', options.id);
      if (typeof options.name !== 'string' || !options.name.trim() || options.name.length > 100) throw new Error('App name must be nonempty, at most 100 characters');
      // Validate icon names before adding a tile to the rail.
      if (!isOsIconName(options.icon ?? 'grid')) throw new Error('Unknown app icon');
      const appId: PluginAppId = `plugin-${pluginId}--${options.id}`;
      const root = document.createElement('section');
      root.id = `osAppLayer-${appId}`;
      root.className = 'mn-os-app-layer plugin-app';
      root.dataset.osApp = appId;
      root.setAttribute('aria-label', options.name);
      const header = document.createElement('header');
      header.className = 'plugin-app__header';
      header.dataset.appTitlebar = '';
      header.append(createBackToChatButton());
      const content = document.createElement('div');
      content.className = 'plugin-app__content';
      root.append(header, content);
      const appsLayer = document.getElementById('osAppsLayer');
      if (!appsLayer) throw new Error('App shell is not available');
      appsLayer.append(root);
      own(() => root.remove());
      let mounting: Promise<void> | undefined;
      const unregister = registerPluginApp({
        id: appId, name: options.name, icon: options.icon ?? 'grid',
        tag: options.description ?? '', description: options.description ?? '',
        availability: 'optional', releaseState: 'released',
        open: () => {
          assertActive();
          return mounting ??= Promise.resolve().then(() => {
            assertActive();
            return mount(content);
          }).then(cleanup => { if (typeof cleanup === 'function') own(cleanup); }).catch(error => {
            mounting = undefined;
            throw error;
          });
        },
      });
      own(() => {
        // Close while metadata still exists so navigation can return to another app.
        for (const instance of getInstanceSnapshot().instances) {
          if (instance.appId === appId) closeInstance(instance.id);
        }
        unregister();
        root.remove();
        if (window.location.hash === `#/app/${appId}`) {
          const foreground = getForegroundAppId();
          window.location.replace(foreground ? `#/app/${foreground}` : '#/workspaces');
        }
      });
      return {
        id: appId,
        async launch() { assertActive(); (await import('../os/router')).launchApp(appId); },
      };
    },
  };
  return {
    context: Object.freeze(context),
    dispose() {
      if (controller.signal.aborted) return;
      controller.abort();
      // Menu callbacks captured before revocation must not remain actionable.
      closeContextMenu();
      for (const cleanup of [...cleanups].reverse()) {
        try { cleanup(); } catch (error) { console.error(`[plugin-ui] ${pluginId} cleanup failed`, error); }
      }
      cleanups.clear();
    },
  };
}

export type PluginUiContext = ReturnType<typeof createPluginUiContext>['context'];
