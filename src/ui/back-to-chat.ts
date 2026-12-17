import { createIconButton } from './components/button';
import { setTooltip } from './components/tooltip';

function navigateBackToChat(): void {
  void import('../os/router').then(({ returnToChat }) => returnToChat());
}

/** Where ← goes from a nested view: up one level instead of out to the chat. */
export interface BackTarget {
  /** Destination name for the label: "Back to {label}". */
  label: string;
  run: () => void;
}

const targets = new WeakMap<Element, BackTarget>();

function targetFor(button: Element): BackTarget | undefined {
  for (let node = button.parentElement; node; node = node.parentElement) {
    const target = targets.get(node);
    if (target) return target;
  }
  return undefined;
}

function syncLabel(button: HTMLButtonElement): void {
  const target = targetFor(button);
  const label = target ? `Back to ${target.label}` : 'Back to chat';
  if (button.getAttribute('aria-label') === label) return;
  button.setAttribute('aria-label', label);
  setTooltip(button, label);
}

/**
 * Make every ← button inside `scope` go up one level (run → automation →
 * hub). Pass null at the top level, where ← returns to the chat.
 */
export function setBackTarget(scope: Element | null | undefined, target: BackTarget | null): void {
  if (!scope) return;
  if (target) targets.set(scope, target);
  else targets.delete(scope);
  for (const button of scope.querySelectorAll<HTMLButtonElement>('.back-to-chat')) syncLabel(button);
}

export function createBackToChatButton(onClick = navigateBackToChat): HTMLButtonElement {
  const button: HTMLButtonElement = createIconButton({
    icon: 'back',
    label: 'Back to chat',
    className: 'back-to-chat',
    onClick: () => {
      const target = targetFor(button);
      if (target) target.run();
      else onClick();
    },
  });
  return button;
}
