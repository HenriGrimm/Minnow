/**
 * The one eager piece of Fluid: the record button beside the mic and the
 * in-window shortcut. Everything else loads on first use.
 */

import '../../styles/fluid-eager.css';
import { isPairedDevice } from '../../api/session-token';
import { getActiveChat, sessionState } from '../../state/sessions';
import { readFluidChoice } from './choice-store';
import {
  fluidShortcutLabel,
  isFluidShortcut,
  setFluidIdleSync,
} from './hooks';

export const FLUID_BUTTON_ID = 'btnComposerFluid';

const BUTTON_MARKUP =
  '<svg class="fluid-btn__ring" viewBox="0 0 32 32" aria-hidden="true">' +
  '<circle class="fluid-btn__trk" cx="16" cy="16" r="15"/><circle class="fluid-btn__val" cx="16" cy="16" r="15"/></svg>' +
  '<svg class="fluid-btn__rec" viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">' +
  '<rect x="1.75" y="3.25" width="14.5" height="11" rx="2.5"/><circle cx="9" cy="8.75" r="2.4" fill="currentColor" stroke="none"/></svg>' +
  '<svg class="fluid-btn__stop" viewBox="0 0 18 18" aria-hidden="true"><rect x="5" y="5" width="8" height="8" rx="1.6" fill="currentColor"/></svg>';

type FluidControllerModule = typeof import('./controller');
let controllerPromise: Promise<FluidControllerModule> | null = null;

export function loadFluidController(): Promise<FluidControllerModule> {
  controllerPromise ??= import('./controller').catch((error: unknown) => {
    controllerPromise = null;
    throw error;
  });
  return controllerPromise;
}

/**
 * Screen capture needs getDisplayMedia, and in the shell a bridge that grants
 * it (older shells deny every request). Phones have neither.
 */
export function fluidCaptureAvailable(): boolean {
  if (typeof navigator === 'undefined' || typeof navigator.mediaDevices?.getDisplayMedia !== 'function') return false;
  if (isPairedDevice()) return false;
  const bridge = typeof window === 'undefined' ? undefined : window.minnow;
  return !bridge || Boolean(bridge.fluid);
}

function activeChatId(): string | null {
  return sessionState ? getActiveChat().id : null;
}

/** Idle paint before the controller loads: a dot when this chat remembers a source. */
export function paintFluidButtonIdle(button: HTMLButtonElement, chatId: string | null): void {
  const choice = chatId ? readFluidChoice(chatId) : null;
  button.dataset.state = choice ? 'ready' : 'unset';
  button.style.removeProperty('--fluid-progress');
  const shortcut = fluidShortcutLabel();
  if (choice) {
    button.setAttribute('aria-label', `Record ${choice.label}`);
    button.title = `Record ${choice.label} (${shortcut})\nRight-click to change`;
  } else {
    button.setAttribute('aria-label', 'Record with Fluid');
    button.title = `Show and tell (${shortcut})`;
  }
}

function onPress(event: MouseEvent): void {
  const chatId = activeChatId();
  if (!chatId) return;
  const reopen = event.type === 'contextmenu' || event.shiftKey;
  if (event.type === 'contextmenu') event.preventDefault();
  void loadFluidController().then((m) => m.pressFluid(chatId, { reopen }));
}

function onShortcut(event: KeyboardEvent): void {
  if (event.defaultPrevented || event.isComposing || event.repeat || !isFluidShortcut(event)) return;
  const button = document.getElementById(FLUID_BUTTON_ID);
  if (!(button instanceof HTMLButtonElement) || button.hidden || button.disabled) return;
  const chatId = activeChatId();
  if (!chatId) return;
  event.preventDefault();
  void loadFluidController().then((m) => m.pressFluid(chatId, { reopen: false, fromShortcut: true }));
}

let shortcutBound = false;

/** Mount the button left of the mic in the Code composer. Idempotent. */
export function initFluidComposerButton(): void {
  const host = document.getElementById('composerInsetActions');
  if (!host) return;
  let button = document.getElementById(FLUID_BUTTON_ID) as HTMLButtonElement | null;
  if (!button) {
    button = document.createElement('button');
    button.type = 'button';
    button.id = FLUID_BUTTON_ID;
    button.className = 'input-inset-btn fluid-btn';
    button.setAttribute('aria-haspopup', 'dialog');
    button.setAttribute('aria-expanded', 'false');
    button.innerHTML = BUTTON_MARKUP;
    button.addEventListener('click', onPress);
    button.addEventListener('contextmenu', onPress);
    // Warm the chunk on intent so the popover opens on the first frame.
    const warm = () => { void loadFluidController().catch(() => {}); };
    button.addEventListener('pointerenter', warm, { once: true });
    button.addEventListener('focus', warm, { once: true });
    const mic = document.getElementById('btnComposerMic');
    if (mic?.parentElement === host) mic.before(button);
    else host.prepend(button);
  }
  button.hidden = !fluidCaptureAvailable();
  paintFluidButtonIdle(button, activeChatId());
  setFluidIdleSync(() => {
    const current = document.getElementById(FLUID_BUTTON_ID);
    if (current instanceof HTMLButtonElement) paintFluidButtonIdle(current, activeChatId());
  });
  if (!shortcutBound) {
    shortcutBound = true;
    document.addEventListener('keydown', onShortcut);
  }
}
