/** The centered sheet shared by connecting a phone and adding a computer. */

import { iconHtml } from './icon.ts';
import { trapTabKey } from './components/internal.ts';
import { markPreviewOccluder, unmarkPreviewOccluder } from './preview-occlusion.ts';
import '../styles/settings-devices.css';

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

export function actionButton(label: string, primary = false): HTMLButtonElement {
  const node = el('button', primary ? 'settings-action-btn settings-action-btn--primary' : 'settings-action-btn', label);
  node.type = 'button';
  return node;
}

export interface DevicesSheet {
  content: HTMLElement;
  /** The sheet's title; every step needs exactly one. */
  heading: (text: string) => HTMLHeadingElement;
  close: () => void;
  isClosed: () => boolean;
  onClose: (listener: () => void) => void;
  done: Promise<void>;
}

export function openDevicesSheet(id: string): DevicesSheet {
  document.querySelector<HTMLButtonElement>('.devices-sheet__close')?.click();
  const titleId = 'devicesSheetTitle';
  const backdrop = el('div', 'devices-sheet-backdrop');
  backdrop.id = id;
  backdrop.dataset.aboveShellOverlay = '';
  const sheet = el('div', 'devices-sheet');
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-modal', 'true');
  sheet.setAttribute('aria-labelledby', titleId);
  const closeButton = el('button', 'devices-sheet__close');
  closeButton.type = 'button';
  closeButton.setAttribute('aria-label', 'Close');
  closeButton.innerHTML = iconHtml('close', { size: 18 });
  const content = el('div', 'devices-sheet__content');
  sheet.append(closeButton, content);
  backdrop.append(sheet);
  document.body.appendChild(backdrop);
  markPreviewOccluder(backdrop, 'dialog');

  let closed = false;
  const listeners: (() => void)[] = [];
  const previousFocus = document.activeElement as HTMLElement | null;
  let resolveClosed: () => void;
  const done = new Promise<void>((resolve) => { resolveClosed = resolve; });

  const onKey = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.stopPropagation();
      close();
    } else trapTabKey(sheet, event);
  };
  const close = () => {
    if (closed) return;
    closed = true;
    for (const listener of listeners) listener();
    document.removeEventListener('keydown', onKey, true);
    unmarkPreviewOccluder(backdrop);
    backdrop.remove();
    previousFocus?.focus?.();
    resolveClosed();
  };
  document.addEventListener('keydown', onKey, true);
  closeButton.addEventListener('click', close);
  backdrop.addEventListener('click', (event) => {
    if (event.target === backdrop) close();
  });

  return {
    content,
    heading: (text) => {
      const node = el('h3', 'devices-sheet__title', text);
      node.id = titleId;
      return node;
    },
    close,
    isClosed: () => closed,
    onClose: (listener) => { listeners.push(listener); },
    done,
  };
}
