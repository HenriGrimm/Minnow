import { el } from './dom';

const selectedLevels = new Map<string, 'basic' | 'advanced'>();

/**
 * Basic / Advanced tabs for Load settings. Switching keeps the controls and pending edits. The
 * tab strip goes into `tabsHost` (the popover head) when given; the panels go into `body`, which
 * carries `data-level` so the popover can widen for the Advanced console.
 */
export function createLoadSettingsLayout(
  body: HTMLElement,
  modelId: string,
  options: { tabsHost?: HTMLElement; advancedBadge?: HTMLElement } = {},
): {
  basic: HTMLElement;
  advanced: HTMLElement;
} {
  const tabs = el('div', 'models-load-levels');
  tabs.setAttribute('role', 'tablist');
  tabs.setAttribute('aria-label', 'Load settings detail');
  const basic = el('div', 'models-load-basic');
  const advanced = el('div', 'models-load-advanced');
  const panels = { basic, advanced };
  const buttons = new Map<string, HTMLButtonElement>();
  const activate = (level: 'basic' | 'advanced'): void => {
    selectedLevels.set(modelId, level);
    body.dataset.level = level;
    for (const [key, panel] of Object.entries(panels)) {
      panel.hidden = key !== level;
      const button = buttons.get(key)!;
      button.setAttribute('aria-selected', String(key === level));
      button.tabIndex = key === level ? 0 : -1;
    }
  };
  for (const [level, label] of [['basic', 'Basic'], ['advanced', 'Advanced']] as const) {
    const button = el('button', 'models-load-levels__tab', label);
    button.type = 'button';
    button.id = `modelsLoadTab-${level}`;
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-controls', `modelsLoadPanel-${level}`);
    if (level === 'advanced' && options.advancedBadge) {
      options.advancedBadge.classList.add('models-load-levels__count');
      button.append(options.advancedBadge);
    }
    const panel = panels[level];
    panel.id = `modelsLoadPanel-${level}`;
    panel.setAttribute('role', 'tabpanel');
    panel.setAttribute('aria-labelledby', button.id);
    button.addEventListener('click', () => activate(level));
    button.addEventListener('keydown', (event) => {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
      event.preventDefault();
      const next = event.key === 'Home' ? 'basic' : event.key === 'End' ? 'advanced' : level === 'basic' ? 'advanced' : 'basic';
      activate(next);
      buttons.get(next)?.focus();
    });
    buttons.set(level, button);
    tabs.appendChild(button);
  }
  (options.tabsHost ?? body).appendChild(tabs);
  body.append(basic, advanced);
  activate(selectedLevels.get(modelId) ?? 'basic');
  return panels;
}
