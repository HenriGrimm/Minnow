import '../styles/settings-general.css';
import '../styles/settings-appearance.css';

import { appendSettingsGroup } from './settings-layout';
import { appendAppearanceThemePresets, appearanceRow } from './settings-appearance-theme';
import { createSegmentedControl, createSwitch } from './components';
import { appendAppearanceCustomColors } from './settings-appearance-colors';
import { appendAppearanceFonts } from './settings-appearance-fonts';
import { getChatView, setChatView } from '../appearance/chat-view';
import { hasDeck, integrated, setLayout, deckRestore, setRestore, subscribeWorkspacePreferences } from './workspace-deck';
import { mountDesktopZoomControl } from './desktop-zoom-control';
import { subscribeSharedAppearance } from '../appearance/persist';

let cleanupZoom: (() => void) | undefined;
let cleanupColors: (() => void) | undefined;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

export function appendWorkspaceAppearance(mount: HTMLElement): (() => void) | undefined {
  if (!hasDeck()) return;
  const card = el('section', 'graphite-appearance-card workspace-appearance');
  card.setAttribute('aria-label', 'Workspaces');
  card.dataset.settingsSearchKey = 'appearance.workspaceLayout';

  const layoutRow = appearanceRow('Workspace layout', '');
  const hint = layoutRow.querySelector<HTMLElement>('.graphite-appearance-row__hint')!;
  hint.id = 'workspaceLayoutHint';
  const layout = createSegmentedControl({
    className: 'graphite-appearance-segment',
    ariaLabel: 'Workspace layout',
    size: 'sm',
    options: [
      { value: 'integrated', label: 'Integrated', icon: 'sidebar' },
      { value: 'tabs', label: 'Tabs', icon: 'browser' },
    ],
    onChange: setLayout,
  });
  layout.root.setAttribute('aria-describedby', hint.id);
  layoutRow.append(layout.root);

  const restoreLabel = 'Reopen workspaces on startup';
  const restoreRow = appearanceRow(restoreLabel, 'Reopen all workspaces in this window instead of just the active one.');
  const restore = createSwitch({
    id: 'restoreWorkspaceViews',
    className: 'graphite-appearance-switch',
    ariaLabel: restoreLabel,
    size: 'sm',
    onChange: setRestore,
  });
  restoreRow.append(restore.root);
  card.append(layoutRow, restoreRow);
  mount.append(card);

  function sync(): void {
    const shared = integrated();
    layout.setValue(shared ? 'integrated' : 'tabs', { silent: true });
    hint.textContent = shared
      ? 'Chats share one sidebar. Switching workspaces keeps the current app open.'
      : 'Each workspace has its own tab and remembers its last app.';
    restore.input.checked = deckRestore();
  }
  sync();
  return subscribeWorkspacePreferences(sync);
}

/** Render full Appearance settings section. */
export function renderAppearanceSettingsSection(mount: HTMLElement): void {
  cleanupZoom?.();
  cleanupColors?.();
  mount.replaceChildren();

  const shell = el('div', 'settings-general');
  shell.classList.add('graphite-appearance');
  mount.appendChild(shell);

  const cleanupAccents = appendAppearanceThemePresets(shell);
  const cleanupWorkspace = appendWorkspaceAppearance(shell);

  const content = el('div', 'settings-general__content');
  shell.appendChild(content);

  const customColors = appendSettingsGroup(
    content,
    'Advanced colors',
    'Adjust individual interface colors.',
    'appearance.customColors',
    { emphasis: true },
  );
  const cleanupOverrides = appendAppearanceCustomColors(customColors);
  const unsubscribe = subscribeSharedAppearance(() => {
    if (!shell.isConnected) return;
    renderAppearanceSettingsSection(mount);
  });
  cleanupColors = () => {
    unsubscribe();
    cleanupAccents();
    cleanupWorkspace?.();
    cleanupOverrides();
  };

  const zoom = appendSettingsGroup(content, 'Interface size',
    undefined, 'general.desktop.zoom',
    { emphasis: true });
  cleanupZoom = mountDesktopZoomControl(zoom);

  const chat = appendSettingsGroup(content, 'Chat view',
    'Choose how much agent activity appears in the conversation.', 'appearance.chatView',
    { emphasis: true });
  const choices = el('div', 'settings-chat-view');
  choices.setAttribute('role', 'radiogroup');
  choices.setAttribute('aria-label', 'Chat view');
  for (const [value, title, description] of [
    ['compact', 'Compact', 'A working line you can expand. The final answer stays in view.'],
    ['full', 'Full', 'Keep every step visible. Tool calls and thoughts stay collapsed until you expand them.'],
  ] as const) {
    const label = el('label', 'settings-chat-view__choice');
    const input = el('input');
    input.type = 'radio';
    input.name = 'chat-view';
    input.value = value;
    input.checked = getChatView() === value;
    input.addEventListener('change', () => { if (input.checked) setChatView(value); });
    const copy = el('span');
    copy.append(el('strong', undefined, title), el('span', 'settings-field-hint', description));
    label.append(input, copy);
    choices.append(label);
  }
  chat.append(choices);

  const fonts = appendSettingsGroup(
    content,
    'Fonts',
    'UI and monospace stacks, or upload your own web fonts.',
    'appearance.fonts',
    { emphasis: true },
  );
  appendAppearanceFonts(fonts);

}
