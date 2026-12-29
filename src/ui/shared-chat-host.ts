import { cancelChatHistoryBackfill, renderChatFromHistory } from './messages';
import { isMainColumnOverlaySuppressingChatDom } from './main-column-overlay';
import { getActiveChat } from '../state/sessions';
import { teardownHub } from './hub';
import type { Chat } from '../types';
import type { AppId } from '../os/types';
import { getSharedChatHost, setSharedChatHost } from './shared-chat-host-state';
import { registerComposerSurface } from './composer-surface';
import { initComposerDrop } from './composer-drop';
import { bindSharedChatScroll, invalidateChatScrollRootCache } from './chat-scroll';
import { disposeChatWorkView } from './chat-work';
import { notifyAskQuestionDisplayContextChanged } from '../chat/ask-question-display';
import '../styles/shared-chat-host.css';

let releaseCurrent: (() => void) | undefined;

interface SharedChatHostOptions {
  openPlan?: (path: string) => void;
  showJumpToLatest?: boolean;
}

/** Move the actual composer, approval slots and metrics; never clone controls or handlers. */
export function mountSharedChatHost(host: HTMLElement, chat: Chat, app: Extract<AppId, 'issues' | 'code'>, options: SharedChatHostOptions = {}): { dispose: () => void; focus: (text?: string) => Promise<boolean> } {
  releaseCurrent?.();
  teardownHub();
  const shell = document.createElement('section');
  shell.className = 'main-column shared-chat-host';
  const transcript = document.createElement('div');
  transcript.className = 'chat-area shared-chat-host__transcript';
  transcript.setAttribute('aria-label', 'Conversation');
  const viewport = document.createElement('div');
  viewport.className = 'chat-viewport';
  viewport.append(transcript);
  shell.append(viewport);
  host.append(shell);
  const parked: { node: HTMLElement; marker: Comment }[] = [];
  const column = document.getElementById('mainColumn');
  const promptClasses = ['main-column--question-pending', 'main-column--tool-approval-pending'];
  for (const name of promptClasses) {
    column?.classList.remove(name);
  }
  for (const node of column?.querySelectorAll<HTMLElement>(':scope > :is(.input-bar, #btnStats, #statsStrip)') ?? []) {
    const marker = document.createComment('shared chat return slot');
    node.before(marker); parked.push({ node, marker }); shell.append(node);
  }
  for (const node of column?.querySelectorAll<HTMLElement>(':scope > .chat-viewport > :is(.chat-viewport-dock, .composer-notices)') ?? []) {
    if (options.showJumpToLatest === false && node.matches('.chat-viewport-dock')) continue;
    const marker = document.createComment('shared chat return slot');
    node.before(marker); parked.push({ node, marker }); viewport.append(node);
  }
  setSharedChatHost({ chatId: chat.id, transcript, shell, openPlan: options.openPlan });
  const input = document.getElementById('msgInput') as HTMLTextAreaElement | null;
  const unregister = registerComposerSurface(app, { inputEl: input, sendBtnEl: document.getElementById('sendBtn') as HTMLButtonElement | null });
  // The composer moves with its listeners; this viewport is new on every mount.
  initComposerDrop(shell);
  bindSharedChatScroll();
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    cancelChatHistoryBackfill();
    disposeChatWorkView(transcript);
    if (getSharedChatHost()?.transcript === transcript) setSharedChatHost(null);
    for (const { node, marker } of parked) { marker.replaceWith(node); }
    unregister(); shell.remove(); invalidateChatScrollRootCache();
    if (releaseCurrent === dispose) releaseCurrent = undefined;
    notifyAskQuestionDisplayContextChanged();
    queueMicrotask(() => {
      if (!getSharedChatHost() && document.getElementById('chatArea') && !isMainColumnOverlaySuppressingChatDom()) renderChatFromHistory(getActiveChat());
    });
  };
  releaseCurrent = dispose;
  shell.inert = true;
  const ready = import('./sidebar').then(async ({ switchChat }) => {
    if (disposed) return false;
    await switchChat(chat.id);
    if (disposed || getActiveChat().id !== chat.id) return false;
    shell.inert = false;
    notifyAskQuestionDisplayContextChanged();
    return true;
  }).catch(error => {
    if (!disposed) transcript.textContent = `Could not open conversation: ${error instanceof Error ? error.message : String(error)}`;
    return false;
  });
  return { dispose, async focus(text) {
    if (!(await ready) || !input || disposed) return false;
    if (text !== undefined) { input.value = text; input.dispatchEvent(new Event('input', { bubbles: true })); }
    input.focus();
    return true;
  } };
}
