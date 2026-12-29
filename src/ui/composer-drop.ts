import { addCodeReferenceToComposer } from '../attachments/code-ref';
import { parseCodeSelectionDragData } from '../attachments/code-selection-drag';
import { addAttachments } from '../attachments/store';
import {
  classifyFileDrag,
  filesFromDataTransfer,
  readWorkspaceDragPath,
} from '../attachments/external-file-drop';
import { hasTabDrag, parseTabDragData, endTabDrag, type TabDragPayload } from '../attachments/tab-drag';
import { addChatLinkToActiveChat } from '../chat/links';
import { getActiveComposerSurface } from './composer-surface';
import { createIcon } from './icon';
import { attachWorkspacePathToComposer } from './workspace-composer-link';
import { syncChatLinkChipsFromActiveChat } from './chat-link-chips';
import { hasChatDrag, insertChatReferenceDraft, readChatReferenceDrag } from './chat-reference-drop';

const DROP_ACTIVE_CLASS = 'composer-drop-active';

// ── Detect ───────────────────────────────────────────────────────────────────

/** Map a drop target element to its composer textarea. */
function resolveComposerInputFromDropTarget(target: HTMLElement): HTMLTextAreaElement | null {
  if (target instanceof HTMLTextAreaElement) return target;

  const byId = (id: string): HTMLTextAreaElement | null =>
    document.getElementById(id) as HTMLTextAreaElement | null;

  if (
    target.id === 'desktopInput' ||
    target.closest('.mn-os-desktop-composer, .mn-os-desktop-input-row')
  ) {
    return byId('desktopInput');
  }
  if (target.id === 'chatAppInput' || target.closest('.chat-app-composer, .chat-app-viewport')) {
    return byId('chatAppInput');
  }
  // A transcript may itself contain an edit field or a question textarea.
  if (target.matches('.chat-viewport, #chatArea')) return getActiveComposerSurface().inputEl;
  if (
    target.id === 'emailAssistantInput' ||
    target.closest('.email-assistant-composer')
  ) {
    return byId('emailAssistantInput');
  }
  if (target.id === 'msgInput' || target.closest('.input-bar, .input-bar-composer')) {
    return byId('msgInput');
  }

  const nested = target.querySelector('textarea');
  if (nested instanceof HTMLTextAreaElement) return nested;

  return getActiveComposerSurface().inputEl;
}

/** True when this drag can land on the composer or chat transcript. */
function composerDragKind(dataTransfer: DataTransfer | null) {
  if (hasChatDrag(dataTransfer)) return 'chatLink';
  if (hasTabDrag(dataTransfer)) return 'tabLink';
  return classifyFileDrag(dataTransfer);
}

type ComposerDragKind = NonNullable<ReturnType<typeof composerDragKind>>;

const dropLabels = {
  external: 'Drop to attach',
  workspace: 'Drop to reference file',
  codeSelection: 'Drop to reference code',
  chatLink: 'Drop to link chat',
  tabLink: 'Drop to pin link',
};

// Chromium enters the next element before leaving the previous one. Track
// the latest hit across sibling roots so that late leaves cannot clear it.
let activeDrop: {
  hit: EventTarget | null;
  surface: HTMLElement;
  kind: ComposerDragKind;
  hint?: HTMLElement;
} | undefined;

function clearDropFeedback(): void {
  activeDrop?.surface.classList.remove(DROP_ACTIVE_CLASS);
  activeDrop?.hint?.remove();
  activeDrop = undefined;
}

function showDropFeedback(surface: HTMLElement, kind: ComposerDragKind, hit: EventTarget | null): void {
  if (activeDrop?.surface === surface && activeDrop.kind === kind) {
    activeDrop.hit = hit;
    return;
  }
  clearDropFeedback();
  activeDrop = { surface, kind, hit };
  surface.classList.add(DROP_ACTIVE_CLASS);
  const field = surface.querySelector('.input-wrap');
  if (!field) return;
  const hint = document.createElement('span');
  hint.className = 'composer-drop-hint';
  hint.append(createIcon(kind === 'external' ? 'attach' : 'link'), dropLabels[kind]);
  field.append(hint);
  activeDrop.hint = hint;
}

function cancelOnEscape(event: KeyboardEvent): void {
  if (event.key === 'Escape') clearDropFeedback();
}

/** Pin a dropped editor/browser tab as a standing chat link chip. */
function applyTabDrop(payload: TabDragPayload): void {
  if (addChatLinkToActiveChat(payload)) syncChatLinkChipsFromActiveChat();
}

export type ComposerDrop = (input: HTMLTextAreaElement | null) => void;

/** Capture transfer data synchronously; the browser protects it after drop dispatch. */
function captureComposerDrop(
  transfer: DataTransfer,
  kind: ComposerDragKind,
): ComposerDrop | undefined {
  switch (kind) {
    case 'chatLink': {
      const id = readChatReferenceDrag(transfer);
      if (id) return input => { insertChatReferenceDraft(id, undefined, input); };
      break;
    }
    case 'tabLink': {
      const payload = parseTabDragData(transfer);
      endTabDrag();
      if (payload) return () => applyTabDrop(payload);
      break;
    }
    case 'external': {
      const files = filesFromDataTransfer(transfer);
      if (files.length) return () => { void addAttachments(files); };
      break;
    }
    case 'codeSelection': {
      const payload = parseCodeSelectionDragData(transfer);
      if (payload) return () => addCodeReferenceToComposer(payload);
      break;
    }
    case 'workspace': {
      const path = readWorkspaceDragPath(transfer);
      if (path) return input => attachWorkspacePathToComposer(path, input);
      break;
    }
  }
}

/** One handler per composer surface — nested targets would each see the same bubbling drop. */
function outermostDropTargets(targets: HTMLElement[]): HTMLElement[] {
  return targets.filter(
    (el) => !targets.some((other) => other !== el && other.contains(el)),
  );
}

// ── Bind ─────────────────────────────────────────────────────────────────────

function bindDropTarget(
  element: HTMLElement,
  openNewThread?: (drop: ComposerDrop) => void,
): void {
  if (element.dataset.composerDropBound === '1') return;
  element.dataset.composerDropBound = '1';

  // Shared callbacks are registered once per window, even for rebuilt sidebar buttons.
  window.addEventListener('drop', clearDropFeedback, true);
  window.addEventListener('dragend', clearDropFeedback, true);
  window.addEventListener('blur', clearDropFeedback);
  window.addEventListener('keydown', cancelOnEscape, true);

  function hover(event: DragEvent): void {
    const kind = composerDragKind(event.dataTransfer);
    if (!kind) return clearDropFeedback();
    event.preventDefault();
    const input = openNewThread ? null : resolveComposerInputFromDropTarget(element);
    if (input?.disabled || input?.readOnly) {
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'none';
      return clearDropFeedback();
    }
    if (event.type === 'dragover' && event.dataTransfer) {
      event.dataTransfer.dropEffect = kind === 'chatLink' ? 'link' : 'copy';
    }
    const surface = input?.closest<HTMLElement>('.input-bar, .chat-app-input, .mn-os-desktop-input-row');
    showDropFeedback(surface ?? element, kind, event.target);
  }

  element.addEventListener('dragenter', hover);
  element.addEventListener('dragover', hover);
  element.addEventListener('dragleave', (event) => {
    if (activeDrop?.hit === event.target) clearDropFeedback();
  });

  element.addEventListener('drop', (event) => {
    clearDropFeedback();
    const kind = composerDragKind(event.dataTransfer);
    if (!kind || !event.dataTransfer) return;
    event.preventDefault();
    event.stopPropagation();
    const input = openNewThread ? null : resolveComposerInputFromDropTarget(element);
    if (input?.disabled || input?.readOnly) return;

    const drop = captureComposerDrop(event.dataTransfer, kind);
    if (!drop) return;
    if (openNewThread) openNewThread(drop);
    else drop(input);
  });
}

/** Route a composer drop to a fresh thread, without consulting the old composer. */
export function bindNewThreadDrop(button: HTMLButtonElement, openNewThread: (drop: ComposerDrop) => void): void {
  bindDropTarget(button, openNewThread);
}

// ── Init ─────────────────────────────────────────────────────────────────────

/** Wires dragover/drop on Code, Chat app, and desktop composer surfaces. */
export function initComposerDrop(root: ParentNode = document): void {
  const selectors = [
    '#msgInput',
    '.input-bar',
    '.input-bar-composer',
    '#chatAppInput',
    '.chat-app-composer',
    '#chatAppArea',
    '.chat-app-viewport',
    '#chatAppMessageCol',
    '#emailAssistantInput',
    '.email-assistant-composer',
    '#desktopInput',
    '.mn-os-desktop-composer',
    '.mn-os-desktop-input-row',
    '#desktopChatCol',
    '#chatArea',
    '.chat-viewport',
  ];

  const targets = [...root.querySelectorAll<HTMLElement>(selectors.join(','))];
  for (const target of outermostDropTargets(targets)) {
    bindDropTarget(target);
  }
}
