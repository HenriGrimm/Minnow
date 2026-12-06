import type { Chat } from '../types';
import { CONTINUE_AFTER_TRUNCATION_INSTRUCTION } from '../tools/turn-continuation';
import { showToast } from './toast';

/** Length-truncation label and Continue action on an assistant message row. */
export function markMessageTruncated(wrap: HTMLElement, chat: Chat): void {
  wrap.classList.add('msg--truncated');
  if (wrap.querySelector('.msg-truncated-chip')) return;
  const chip = document.createElement('div');
  chip.className = 'msg-truncated-chip';

  const label = document.createElement('span');
  label.textContent = 'Response truncated';
  chip.appendChild(label);

  const action = document.createElement('button');
  action.type = 'button';
  action.className = 'msg-truncated-continue-btn';
  action.textContent = 'Continue';
  action.addEventListener('click', () => {
    action.disabled = true;
    void import('../chat/messaging').then(({ sendProgrammaticChatText }) =>
      sendProgrammaticChatText(chat, 'Continue', {
        clearComposerOnSend: false, parseSlash: false, ephemeralContext: CONTINUE_AFTER_TRUNCATION_INSTRUCTION,
      }),
    ).catch(error => {
      action.disabled = false;
      showToast(error instanceof Error ? error.message : String(error), 'error');
    });
  });
  chip.appendChild(action);

  const msgLabel = wrap.querySelector('.msg-label');
  if (msgLabel?.parentElement === wrap) {
    msgLabel.insertAdjacentElement('afterend', chip);
  } else {
    wrap.prepend(chip);
  }
}
