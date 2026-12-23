import { closeComposerModelMenu } from '../ui/composer-model-trigger';
import { el } from './dom';

/** The phone shell owns one shared composer for its lifetime, even across thread changes. */
export function preparePhoneComposer(host: HTMLElement): void {
  const controls = host.querySelector<HTMLElement>('#composerControls');
  const anchor = controls?.querySelector<HTMLElement>('#codeComposerModelAnchor');
  const send = host.querySelector<HTMLElement>('.input-bar-send-stack');
  if (!controls || !anchor || !send) return;

  // Move the live controls, not copies. Keep their keyboard order in sync with the rows.
  controls.before(anchor);
  controls.append(send);

  const trigger = anchor.querySelector<HTMLButtonElement>('.composer-model-trigger');
  const panel = document.querySelector<HTMLElement>('.composer-model-menu--code:not(.auxiliary-model-popover)');
  if (!trigger || !panel) return;
  trigger.setAttribute('aria-haspopup', 'dialog');
  panel.classList.add('m-model-picker');
  // The shared outside-pointer handler dismisses the picker. Give it a real
  // hit target so a tap through the scrim cannot activate the chat underneath.
  panel.after(el('div', { className: 'm-model-picker-scrim', attrs: { 'aria-hidden': 'true' } }));
  const done = el('button', {
    className: 'm-model-picker__done',
    text: 'Done',
    attrs: { type: 'button' },
    on: { click: () => {
      if (closeComposerModelMenu()) trigger.focus({ preventScroll: true });
    } },
  });
  panel.prepend(el('div', { className: 'm-sheet__header' },
    el('h2', { className: 'm-sheet__title', text: 'Choose a model' }), done));
}
