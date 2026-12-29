import { syncLinkedChatNotice } from './linked-chats';
import { showToast } from './toast';
import { shouldRelayChat } from '../chat/remote-chat-client';
import { streaming } from '../app-state';
import { getPendingAttachments } from '../attachments/store';
import { withComposerChatReferences } from '../attachments/chat-ref';
import { isComposerTurnInProgress } from '../chat/chat-turn-guard';
import { isChatWorktreeSetupPending } from '../state/chat-worktree';
import { isPluginSlashCommand } from '../chat/slash-commands/registry';
import { isActiveChatStreaming } from '../chat/streaming-state';
import { hasChatWorkToStop, stopGeneration } from '../chat/stop-generation';
import { getActiveChat, sessionState } from '../state/sessions';
import { chatLink, chatReadOnlyReason } from '../state/chat-relationships';
import { findComputer } from '../api/computers';
import { hasHostSessionToken } from '../api/session-token';
import { getActiveComposerSurface } from './composer-surface';
import { refreshModeSelectorDisabled } from './mode-selector';
import { isChatAppForeground } from './chat-mount';
import { syncBackgroundStreamHint } from './composer-stream-hint';
import { syncComposerWave } from './composer-wave';
import { paintComposerPrimaryButton } from './composer-primary-button';
import { syncComposerFollowupSuggestion } from './composer-followup-suggestion';
import { syncGoalActiveHint } from './goal-active-hint';
import { syncLoopActiveHint } from './loop-active-hint';
import { syncFollowupActiveHint } from './followup-active-hint';
import { syncTodoPanel } from './todo-panel';
import { isFirstMessageSubmissionPending } from '../chat/first-message-submission';
import { fluidStagedCount, isFluidRecording, runFluidPrimaryAction, syncFluidComposer } from '../fluid/ui/hooks';
import {
  syncComposerFollowUpPlaceholder,
  syncComposerMessageQueue,
} from './composer-message-queue';

export type ComposerStreamingMode = 'idle' | 'streaming';

let recoveryBlocked = false;
let chatMessagingPromise: Promise<typeof import('../chat/messaging')> | null = null;

/** Warm the first-send chunk while the user is composing instead of after Send. */
function loadChatMessaging(): Promise<typeof import('../chat/messaging')> {
  if (!chatMessagingPromise) {
    chatMessagingPromise = import('../chat/messaging').catch((error: unknown) => {
      chatMessagingPromise = null;
      throw error;
    });
  }
  return chatMessagingPromise;
}

export function preloadChatMessaging(): void {
  void loadChatMessaging().catch(() => {});
}

// ── Recovery ─────────────────────────────────────────────────────────────────

/** Block composer send while Continue / Discard banner is visible. */
export function setComposerRecoveryBlocked(blocked: boolean): void {
  recoveryBlocked = blocked;
  const { sendBtnEl: sendBtn, inputEl: input } = getActiveComposerSurface();
  if (sendBtn && !isActiveChatStreaming()) {
    sendBtn.disabled = blocked;
  }
  if (input) {
    input.disabled = blocked;
  }
  syncComposerReadOnlyState();
  refreshModeSelectorDisabled();
}

export function isComposerRecoveryBlocked(): boolean {
  return recoveryBlocked || Boolean(sessionState && chatReadOnlyReason(getActiveChat()));
}

/** The same composer travels with Code, Issues and Home chat mounts. */
export function syncComposerReadOnlyState(): boolean {
  syncLinkedChatNotice();
  const { inputEl: input, sendBtnEl: sendBtn } = getActiveComposerSurface();
  const chat = sessionState ? getActiveChat() : undefined;
  const reason = chat && chatReadOnlyReason(chat);
  for (const id of ['btnComposerMic', 'btnChatAppMic', 'btnDesktopMic', 'btnComposerAttach', 'btnChatAppAttach', 'btnDesktopAttach', 'fileInput']) {
    const control = document.getElementById(id) as HTMLButtonElement | HTMLInputElement | null;
    if (!control) continue;
    const mayStopDictation = control.classList.contains('composer-mic-btn--recording');
    if (reason && !mayStopDictation) {
      if (control.dataset.chatReadOnlyDisabled === undefined) control.dataset.chatReadOnlyDisabled = String(control.disabled);
      control.disabled = true;
    } else if (control.dataset.chatReadOnlyDisabled !== undefined) {
      control.disabled = control.dataset.chatReadOnlyDisabled === 'true'; delete control.dataset.chatReadOnlyDisabled;
    }
  }
  let notice = document.getElementById('chatReadOnlyNotice');
  if (!reason || !chat || !input) {
    notice?.remove();
    if (input) {
      const ids = input.getAttribute('aria-describedby')?.split(/\s+/).filter(id => id !== 'chatReadOnlyNotice') ?? [];
      if (ids.length) input.setAttribute('aria-describedby', ids.join(' ')); else input.removeAttribute('aria-describedby');
    }
    return false;
  }
  if (!notice) { notice = document.createElement('div'); notice.id = 'chatReadOnlyNotice'; notice.className = 'chat-read-only-notice'; notice.setAttribute('role', 'status'); }
  const key = `${chat.id}:${reason}:${chat.movedTo && findComputer(chat.movedTo.computerId) ? 'open' : ''}:${chat.agentConversation?.parentChatId ?? ''}`;
  if (notice.dataset.chatNotice !== key) {
    notice.dataset.chatNotice = key; notice.replaceChildren();
    const label = document.createElement('span'); label.textContent = chat.movedTo ? reason : `Inspect only. ${reason}`; notice.append(label);
    if (chat.movedTo) {
      const action = (text: string, run: (module: typeof import('./computers/move-chat')) => Promise<void>): void => {
        const button = document.createElement('button');
        button.type = 'button'; button.textContent = text;
        button.addEventListener('click', () => void import('./computers/move-chat').then(run));
        notice!.append(button);
      };
      // Only this computer's own window can open another one or change where a chat lives.
      if (findComputer(chat.movedTo.computerId)) action('Open there', module => module.openMovedChat(chat));
      if (hasHostSessionToken()) action('Use here again', module => module.useChatHereAgain(chat));
    }
    if (chat.agentConversation?.parentChatId) {
      const link = document.createElement('a'); link.href = chatLink(chat.agentConversation.parentChatId); link.textContent = 'Open parent';
      link.addEventListener('click', event => {
        event.preventDefault(); void import('../os/chat-launch').then(module => module.launchCodeWithChat(chat.agentConversation!.parentChatId!));
      });
      notice.append(link);
    }
  }
  const anchor = input.closest('.input-row, .chat-app-input, .mn-os-desktop-input-row') ?? input;
  const notices = anchor.closest('.main-column')?.querySelector(':scope > .chat-viewport > .composer-notices');
  if (notices) {
    if (notice.parentElement !== notices) notices.prepend(notice);
  } else if (notice.nextSibling !== anchor) anchor.before(notice);
  const descriptions = new Set(input.getAttribute('aria-describedby')?.split(/\s+/).filter(Boolean) ?? []);
  descriptions.add(notice.id); input.setAttribute('aria-describedby', [...descriptions].join(' '));
  input.disabled = true;
  if (sendBtn) {
    sendBtn.disabled = true; sendBtn.dataset.mode = 'inspect'; sendBtn.setAttribute('aria-busy', 'false');
    sendBtn.setAttribute('aria-label', 'Inspect-only conversation'); sendBtn.title = reason; sendBtn.classList.remove('send-btn--stop', 'send-btn--busy');
  }
  return true;
}

/** A staged Fluid clip is content on its own; a recording sends once stopped. */
function activeChatHasFluid(): boolean {
  if (!sessionState) return false;
  const chatId = getActiveChat().id;
  return fluidStagedCount(chatId) > 0 || isFluidRecording(chatId);
}

/** True when Send/Enter should run (send, steer, or stop) on the active composer. */
export function shouldAllowComposerPrimaryAction(inputText: string): boolean {
  return Boolean(withComposerChatReferences(inputText).trim()) || getPendingAttachments().length > 0 || activeChatHasFluid() || Boolean(sessionState && hasChatWorkToStop(getActiveChat().id));
}

/** Empty Enter is never Stop; images and recordings can also be sent during a run. */
export function shouldSubmitComposerOnEnter(inputText: string): boolean {
  if (withComposerChatReferences(inputText).trim()) return true;
  return getPendingAttachments().length > 0 || activeChatHasFluid();
}

function composerInputHasText(): boolean {
  return Boolean(withComposerChatReferences(getActiveComposerSurface().inputEl?.value ?? '').trim()) || getPendingAttachments().length > 0 || activeChatHasFluid();
}

// ── Streaming ────────────────────────────────────────────────────────────────

/** Update primary button label during streaming from composer text (steer vs stop). */
export function refreshComposerStreamingAffordance(): void {
  const sendBtn = getActiveComposerSurface().sendBtnEl;
  if (!sendBtn || (sendBtn.dataset.mode !== 'stop' && !(sessionState && hasChatWorkToStop(getActiveChat().id)))) return;

  const hasText = composerInputHasText();
  const steering = hasText && Boolean(sessionState && isComposerTurnInProgress(getActiveChat()));
  sendBtn.dataset.steerReady = steering ? 'true' : 'false';
  paintComposerPrimaryButton(sendBtn, true, !hasText);
}

/** Show or hide the Chat app dedicated stop control (#btnChatAppStop). */
function syncChatAppStopButton(streaming: boolean): void {
  const stopBtn = document.getElementById('btnChatAppStop') as HTMLButtonElement | null;
  if (!stopBtn) return;
  stopBtn.hidden = !streaming;
  stopBtn.classList.toggle('hidden', !streaming);
  stopBtn.disabled = !streaming;
}

/** Toggle send vs stop affordance on the composer primary button. */
export function setComposerStreamingMode(mode: ComposerStreamingMode): void {
  syncComposerWave();
  if (getActiveComposerSurface().onPrimaryAction) return;
  if (syncComposerReadOnlyState()) { syncChatAppStopButton(false); return; }
  const { sendBtnEl: sendBtn, inputEl: input } = getActiveComposerSurface();
  if (!sendBtn) return;

  const isStreaming = mode === 'streaming';
  const chatApp = isChatAppForeground() && !false;

  if (chatApp) {
    if (chatApp) syncChatAppStopButton(isStreaming);
    sendBtn.disabled = isStreaming ? false : recoveryBlocked;
    sendBtn.setAttribute('aria-busy', isStreaming ? 'true' : 'false');
    sendBtn.dataset.mode = 'send';
    sendBtn.classList.remove('send-btn--stop', 'send-btn--busy');
    sendBtn.removeAttribute('data-steer-ready');
    sendBtn.setAttribute('aria-label', 'Send message');
    if (isStreaming) refreshComposerStreamingAffordance();
    if (input) input.disabled = recoveryBlocked;
    syncDesktopComposerFishSwim();
    return;
  }

  const sendSpinner = document.getElementById('sendSpinner');

  sendBtn.disabled = false;
  sendBtn.dataset.mode = isStreaming ? 'stop' : 'send';
  if (isStreaming) refreshComposerStreamingAffordance();
  else {
    sendBtn.removeAttribute('data-steer-ready');
    paintComposerPrimaryButton(sendBtn, false, false);
  }
  sendSpinner?.classList.add('hidden');

  if (input) {
    input.disabled = recoveryBlocked;
  }
  if (sendBtn && !isStreaming) {
    sendBtn.disabled = recoveryBlocked;
  }

  syncDesktopComposerFishSwim();
}

/** Swim the desktop send fish while the active chat is streaming. */
export function syncDesktopComposerFishSwim(): void {
  const composer = document.getElementById('desktopComposerRoot');
  const sendBtn = document.getElementById('desktopSendBtn');
  if (!composer) return;

  const swimming = isActiveChatStreaming();
  composer.classList.toggle('is-streaming', swimming);
  sendBtn?.setAttribute('aria-busy', swimming ? 'true' : 'false');
}

/** Align send/stop button and background-stream hint with active vs streaming chat. */
export function syncComposerFromStreamingState(): void {
  const busy = Boolean(sessionState && isComposerTurnInProgress(getActiveChat()));
  const stoppable = Boolean(sessionState && hasChatWorkToStop(getActiveChat().id));
  setComposerStreamingMode(busy || stoppable ? 'streaming' : 'idle');
  refreshModeSelectorDisabled();
  syncDesktopComposerFishSwim();
  syncBackgroundStreamHint();
  syncComposerMessageQueue();
  syncComposerFollowUpPlaceholder(busy);
  syncGoalActiveHint();
  syncLoopActiveHint();
  syncFollowupActiveHint();
  syncComposerFollowupSuggestion();
  syncTodoPanel();
  syncFluidComposer();
  if (!sessionState) return;
  if (isFirstMessageSubmissionPending(getActiveChat())) {
    const { sendBtnEl } = getActiveComposerSurface();
    if (sendBtnEl) {
      sendBtnEl.disabled = true;
      sendBtnEl.setAttribute('aria-busy', 'true');
      sendBtnEl.setAttribute('aria-label', 'Sending message');
    }
  } else if (isChatWorktreeSetupPending(getActiveChat().id)) {
    const { inputEl, sendBtnEl } = getActiveComposerSurface();
    if (inputEl) inputEl.disabled = true;
    if (sendBtnEl) {
      sendBtnEl.disabled = true;
      sendBtnEl.setAttribute('aria-busy', 'true');
      sendBtnEl.setAttribute('aria-label', 'Setting up worktree');
    }
  }
  void import('./composer-run-target').then((m) => {
    if (!sessionState) return;
    m.refreshComposerRunTargetDisabled();
  });
}

// ── Send ─────────────────────────────────────────────────────────────────────

export async function submitComposerFollowup(delivery: 'steer' | 'queue' = 'steer'): Promise<void> {
  if (sessionState && chatReadOnlyReason(getActiveChat())) { showToast(chatReadOnlyReason(getActiveChat())!); return; }
  if (sessionState && runFluidPrimaryAction(getActiveChat().id)) return;
  const input = getActiveComposerSurface().inputEl;
  const text = withComposerChatReferences(input?.value ?? '').trim();
  if (!text && !getPendingAttachments().length && !activeChatHasFluid()) return;
  // Steering and queueing belong to the server engine, which owns the turn.
  // A repeat keypress before the composer clears must not send the text twice.
  const chatId = getActiveChat().id;
  if (followupInFlight?.chatId === chatId && followupInFlight.text === text) return;
  const submission = { chatId, text };
  followupInFlight = submission;
  await loadChatMessaging().then(m => m.sendMessageWithTools({ followupDelivery: delivery }))
    .finally(() => { if (followupInFlight === submission) followupInFlight = null; });
}
let followupInFlight: { chatId: string; text: string } | null = null;

/** Send when idle; steer with text during a turn; an empty primary button always stops. */
export function handleComposerPrimaryAction(): void {
  if (sessionState && isFirstMessageSubmissionPending(getActiveChat())) return;
  if (sessionState && chatReadOnlyReason(getActiveChat())) { showToast(chatReadOnlyReason(getActiveChat())!); return; }
  // While recording, Send (and Enter) stops into the card and sends it.
  if (sessionState && runFluidPrimaryAction(getActiveChat().id)) return;
  if (sessionState && shouldRelayChat(getActiveChat().id)) {
    if (composerInputHasText() || !hasChatWorkToStop(getActiveChat().id)) void submitComposerFollowup();
    else stopGeneration();
    return;
  }
  if (sessionState && isChatWorktreeSetupPending(getActiveChat().id)) return;
  const scopedAction = getActiveComposerSurface().onPrimaryAction;
  if (scopedAction) { scopedAction(); return; }
  if (isPluginSlashCommand(getActiveComposerSurface().inputEl?.value ?? '')) {
    void loadChatMessaging().then(m => m.sendMessage());
    return;
  }
  if (sessionState && isComposerTurnInProgress(getActiveChat())) {
    if (composerInputHasText()) {
      void submitComposerFollowup();
      return;
    }
    stopGeneration();
    return;
  }
  if (sessionState && !composerInputHasText() && hasChatWorkToStop(getActiveChat().id)) {
    stopGeneration();
    return;
  }
  void loadChatMessaging().then((m) => m.sendMessage());
}

/** Wire composer input listener for streaming steer/stop aria labels (call once per textarea). */
export function initComposerSteerInputListener(inputEl?: HTMLTextAreaElement | null): void {
  const input = inputEl ?? getActiveComposerSurface().inputEl;
  if (!input || input.dataset.steerListener === '1') return;
  input.dataset.steerListener = '1';
  input.addEventListener('focus', preloadChatMessaging, { once: true });
  input.addEventListener('input', () => {
    preloadChatMessaging();
    if (streaming || (sessionState && hasChatWorkToStop(getActiveChat().id))) refreshComposerStreamingAffordance();
  });
}

/** @deprecated Use {@link setComposerStreamingMode} — maps loading flag to idle/streaming. */
export function setSendLoading(loading: boolean): void {
  setComposerStreamingMode(loading ? 'streaming' : 'idle');
}
