import { openShellOverlay, shellOverlayClosed } from './shell-overlay-state';
import '../styles/issue-capture.css';
import '../styles/issues.css';

import { closeContextMenu, isContextMenuOpen, openContextMenu } from './context-menu';
import {
  captureDescriptionSeed,
  captureTitleSeed,
  capturePayloadToLinks,
  mergeCapturePayloads,
  type CaptureItem,
  type CapturePayload,
} from '../issues/capture-payload';
import { capturePayloadFromDataTransfer, dataTransferLooksCapturable } from './capture-drag';
import { isTypingTarget } from './a11y/typing-target';
import {
  isDraftEmpty,
  loadIssueCaptureDraft,
  resetIssueCaptureDraftForTests,
  saveIssueCaptureDraft,
  type IssueCaptureDraft,
} from './issue-capture-draft';
import { markPreviewOccluder } from './preview-occlusion';
import { showToast } from './toast';
import {
  CAPTURE_AND_EXPAND_LABEL,
  CAPTURE_AND_EXPAND_TITLE,
  CREATE_AND_EXPAND_LABEL,
  EXPAND_THEN_CREATE_TITLE,
  loadIssueExpandModel,
  paintIssueExpandModel,
} from './issues-expand-copy';
import type { AddIssueInput } from '../state/issues-store';
import { createIcon } from './icon';
import { subscribeIssuesTaxonomyChanges } from '../state/issues-taxonomy-events';
import { paintIssuePropertyField } from './issues-new-property-field';
import { createIssuesLabelsField } from './issues-labels-field';
import { closeIssueLabelPopovers, isIssueLabelPopoverOpenFor } from './issues-label-chip';

const EDGE_GAP = 8;
/** How many recent issues the "add to existing" menu offers. */
const RECENT_ISSUE_LIMIT = 8;

export interface IssueCaptureResult {
  issueId: string;
  /** True when a new card was created rather than an existing one extended. */
  created: boolean;
}

export interface OpenIssueCaptureOptions {
  payload: CapturePayload;
  /** Element the popover points at. Falls back to the viewport centre-top. */
  anchor?: HTMLElement | null;
  /** Focus returns here on close. */
  restoreFocus?: HTMLElement | null;
  /** Called after a successful file. */
  onFiled?: (result: IssueCaptureResult) => void;
  /** Restore the last dismissed quick-capture draft for this workspace. */
  restoreDraft?: boolean;
  /** Keep the global quick-capture flow to a title and two create actions. */
  minimal?: boolean;
  /** Compact capture anchored in the Code thread header. */
  thread?: boolean;
}

type ThreadCaptureFields = Pick<AddIssueInput, 'type' | 'priority' | 'status'> & {
  notes: HTMLTextAreaElement;
  labels: string[];
  link: HTMLInputElement | null;
  linkedChatId?: string;
  unsubscribeTaxonomy: () => void;
};

interface CaptureSession {
  root: HTMLElement;
  payload: CapturePayload;
  /** null = create a new issue; otherwise append to this card. */
  targetIssueId: string | null;
  titleInput: HTMLInputElement;
  chipsHost: HTMLElement | null;
  destinationBtn: HTMLButtonElement | null;
  submitBtn: HTMLButtonElement;
  expandAndCreateBtn: HTMLButtonElement | null;
  restoreFocus: HTMLElement | null;
  anchor: HTMLElement | null;
  onFiled?: (result: IssueCaptureResult) => void;
  submitting: boolean;
  expanding: AbortController | null;
  thread?: ThreadCaptureFields;
}

let session: CaptureSession | null = null;

/** True while the capture popover is open. */
export function isIssueCaptureOpen(): boolean {
  return session !== null;
}

function draftFromSession(current: CaptureSession): IssueCaptureDraft | null {
  const { thread } = current;
  const draft: IssueCaptureDraft = {
    title: current.titleInput.value,
    payload: { ...current.payload, description: thread?.notes.value ?? current.payload.description, items: [...current.payload.items] },
    targetIssueId: current.targetIssueId,
    ...(thread ? { threadFields: {
      type: thread.type,
      priority: thread.priority,
      status: thread.status,
      labels: thread.labels,
      linkedChatId: thread.linkedChatId,
      link: thread.link?.checked ?? false,
    } } : {}),
  };
  return isDraftEmpty(draft) ? null : draft;
}

function persistSessionDraft(current: CaptureSession): void {
  saveIssueCaptureDraft(current.payload.workspacePath, draftFromSession(current));
}

/** Close the popover without filing. */
export function closeIssueCapture(options?: {
  restoreFocus?: boolean;
  clearDraft?: boolean;
}): void {
  const current = session;
  if (!current) return;
  current.expanding?.abort();
  if (!options?.clearDraft) persistSessionDraft(current);
  else saveIssueCaptureDraft(current.payload.workspacePath, null);
  session = null;
  unbindGlobalListeners();
  if (current.thread) {
    current.thread.unsubscribeTaxonomy();
    if (isIssueLabelPopoverOpenFor(current.root)) closeIssueLabelPopovers();
    closeContextMenu({ restoreFocus: false });
    current.anchor?.setAttribute('aria-expanded', 'false');
  }
  const restore = options?.restoreFocus === false ? null : current.restoreFocus;
  if (restore?.isConnected) restore.focus();
  current.root.remove();
  shellOverlayClosed('capture');
}

function chipIconFor(kind: CaptureItem['kind']): string {
  switch (kind) {
    case 'code':
      return '<>';
    case 'git':
      return '⎇';
    case 'chat':
      return '💬';
    case 'issue':
      return '#';
    case 'file':
      return '📄';
    default:
      return '¶';
  }
}

function buildChip(item: CaptureItem, onRemove: () => void): HTMLElement {
  const chip = document.createElement('span');
  chip.className = 'mn-capture__chip';
  chip.dataset.kind = item.kind;

  const icon = document.createElement('span');
  icon.className = 'mn-capture__chip-icon';
  icon.setAttribute('aria-hidden', 'true');
  icon.textContent = chipIconFor(item.kind);
  chip.appendChild(icon);

  const label = document.createElement('span');
  label.className = 'mn-capture__chip-label';
  label.textContent = item.label;
  chip.appendChild(label);

  if (item.detail) {
    const detail = document.createElement('span');
    detail.className = 'mn-capture__chip-detail';
    detail.textContent = item.detail;
    chip.appendChild(detail);
    chip.title = `${item.label} — ${item.detail}`;
  } else {
    chip.title = item.label;
  }

  const remove = document.createElement('button');
  remove.type = 'button';
  remove.className = 'mn-capture__chip-remove';
  remove.setAttribute('aria-label', `Remove ${item.label}`);
  remove.textContent = '×';
  remove.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
    onRemove();
  });
  chip.appendChild(remove);

  return chip;
}

function renderChips(current: CaptureSession): void {
  if (!current.chipsHost) return;
  current.chipsHost.replaceChildren();
  if (current.payload.items.length === 0) {
    current.chipsHost.hidden = true;
    return;
  }
  current.chipsHost.hidden = false;
  for (const item of current.payload.items) {
    current.chipsHost.appendChild(
      buildChip(item, () => {
        current.payload = {
          ...current.payload,
          items: current.payload.items.filter((entry) => entry !== item),
        };
        renderChips(current);
      }),
    );
  }
}

function syncDestination(current: CaptureSession): void {
  if (!current.destinationBtn) return;
  const targetId = current.targetIssueId;
  current.destinationBtn.textContent = targetId ? `Add to ${targetId}` : 'New issue';
  current.destinationBtn.setAttribute(
    'aria-label',
    targetId ? `Destination: add to ${targetId}` : 'Destination: new issue',
  );
  const chevron = document.createElement('span');
  chevron.className = 'mn-capture__chevron';
  chevron.setAttribute('aria-hidden', 'true');
  chevron.textContent = '▾';
  current.destinationBtn.appendChild(chevron);

  current.submitBtn.textContent = targetId ? 'Add' : 'Create';
  current.titleInput.disabled = targetId !== null;
  current.titleInput.classList.toggle('is-muted', targetId !== null);
}

async function openDestinationMenu(current: CaptureSession): Promise<void> {
  if (!current.destinationBtn) return;
  const store = await import('../state/issues-store');
  const recent = store
    .listIssues()
    .slice()
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, RECENT_ISSUE_LIMIT);

  openContextMenu({
    label: 'Capture destination',
    anchor: current.destinationBtn,
    restoreFocus: current.destinationBtn,
    items: [
      {
        kind: 'action',
        id: 'capture-new',
        label: 'New issue',
        checked: current.targetIssueId === null,
        onSelect: () => {
          current.targetIssueId = null;
          syncDestination(current);
          current.titleInput.focus();
        },
      },
      ...(recent.length > 0
        ? [{ kind: 'heading' as const, id: 'capture-add-to', label: 'Add to' }]
        : []),
      ...recent.map((issue) => ({
        kind: 'action' as const,
        id: `capture-add-${issue.id}`,
        label: issue.title,
        hint: issue.id,
        checked: current.targetIssueId === issue.id,
        onSelect: () => {
          current.targetIssueId = issue.id;
          syncDestination(current);
          current.submitBtn.focus();
        },
      })),
    ],
  });
}

async function createNewCaptureIssue(
  current: CaptureSession,
  draft: AddIssueInput,
  expandInBackground = false,
): Promise<void> {
  const store = await import('../state/issues-store');
  if (session !== current) return;
  const links = capturePayloadToLinks(current.payload);
  if (current.thread?.link && !current.thread.link.checked) {
    const index = links.chatIds.indexOf(current.thread.linkedChatId ?? '');
    if (index !== -1) links.chatIds.splice(index, 1);
  }
  const issue = store.addIssue({
    ...draft,
    workspacePath: current.payload.workspacePath,
    source: 'user',
  }, undefined, { deferGithubAutoSync: expandInBackground });
  store.appendIssueLinks(issue.id, {
    codeRefs: links.codeRefs,
    gitLinks: links.gitLinks,
    chatId: links.chatIds[0],
    issueRefs: links.issueRefs.map((ref) => ({ ...ref, addedAt: Date.now() })),
  });
  for (const chatId of links.chatIds.slice(1)) {
    store.appendIssueLinks(issue.id, { chatId });
  }
  store.scheduleSaveIssues();
  const filed = { issueId: issue.id, created: true };
  closeIssueCapture({ clearDraft: true });
  showToast(expandInBackground ? `Filed ${issue.id}. Expanding in the background.` : `Filed ${issue.id}`, 'success');
  current.onFiled?.(filed);
  if (expandInBackground) {
    void import('./issues-expand').then(({ expandCreatedIssueInBackground }) =>
      expandCreatedIssueInBackground(issue.id),
    ).catch((error) => {
      void import('../state/issues-github-notify').then((m) => m.releaseGithubSyncedFieldWrites(issue.id));
      showToast(error instanceof Error ? error.message : `Could not expand ${issue.id}`, 'error');
    });
  }
}

function setExpandAndCreateBusy(current: CaptureSession, busy: boolean): void {
  current.titleInput.disabled = busy;
  current.submitBtn.disabled = busy;
  if (current.expandAndCreateBtn) {
    current.expandAndCreateBtn.disabled = busy;
    current.expandAndCreateBtn.setAttribute('aria-busy', busy ? 'true' : 'false');
  }
}

async function expandAndCreateCapture(current: CaptureSession): Promise<void> {
  if (current.expanding || current.submitting) return;
  const title = current.titleInput.value.trim();
  if (!title) {
    current.titleInput.focus();
    current.titleInput.classList.add('is-invalid');
    window.setTimeout(() => current.titleInput.classList.remove('is-invalid'), 900);
    return;
  }

  const controller = new AbortController();
  current.expanding = controller;
  setExpandAndCreateBusy(current, true);
  try {
    const { expandUnsavedIssueDraft } = await import('./issues-expand');
    const draft = await expandUnsavedIssueDraft({
      id: '__quick_capture__', title, description: '', type: 'task', labels: [], priority: 'none',
    }, controller.signal);
    if (!draft || controller.signal.aborted || session !== current) return;
    current.submitting = true;
    await createNewCaptureIssue(current, draft);
  } catch (error) {
    if (!controller.signal.aborted) {
      showToast(error instanceof Error ? error.message : 'Could not expand the issue', 'error');
    }
  } finally {
    if (current.expanding === controller) {
      current.expanding = null;
      current.submitting = false;
      if (session === current) setExpandAndCreateBusy(current, false);
    }
  }
}

async function submitCapture(current: CaptureSession, expandInBackground = false): Promise<void> {
  if (current.submitting) return;
  const links = capturePayloadToLinks(current.payload);

  if (current.targetIssueId) {
    current.submitting = true;
    try {
      const store = await import('../state/issues-store');
      const updated = store.appendIssueLinks(current.targetIssueId, {
        codeRefs: links.codeRefs,
        gitLinks: links.gitLinks,
        chatId: links.chatIds[0],
        issueRefs: links.issueRefs.map((ref) => ({ ...ref, addedAt: Date.now() })),
      });
      if (!updated) {
        showToast('That issue no longer exists.', 'error');
        return;
      }
      for (const chatId of links.chatIds.slice(1)) {
        store.appendIssueLinks(current.targetIssueId, { chatId });
      }
      store.scheduleSaveIssues();
      const filed = { issueId: updated.id, created: false };
      closeIssueCapture({ clearDraft: true });
      showToast(`Added to ${updated.id}`, 'success');
      current.onFiled?.(filed);
    } finally {
      current.submitting = false;
    }
    return;
  }

  const title = current.titleInput.value.trim();
  if (!title) {
    current.titleInput.focus();
    current.titleInput.classList.add('is-invalid');
    window.setTimeout(() => current.titleInput.classList.remove('is-invalid'), 900);
    return;
  }

  current.submitting = true;
  try {
    await createNewCaptureIssue(current, {
      title,
      description: captureDescriptionSeed({ ...current.payload, description: current.thread?.notes.value ?? current.payload.description }),
      type: current.thread?.type,
      labels: current.thread?.labels,
      priority: current.thread?.priority,
      status: current.thread?.status,
    }, expandInBackground);
  } catch (error) {
    showToast(error instanceof Error ? error.message : 'Could not capture the issue', 'error');
  } finally {
    current.submitting = false;
  }
}

function positionPopover(root: HTMLElement, anchor: HTMLElement | null): void {
  root.style.visibility = 'hidden';
  root.style.left = '0px';
  root.style.top = '0px';
  const box = root.getBoundingClientRect();

  let left: number;
  let top: number;
  if (anchor) {
    const anchorBox = anchor.getBoundingClientRect();
    left = anchorBox.right - box.width;
    top = anchorBox.bottom + 6;
  } else {
    left = (window.innerWidth - box.width) / 2;
    top = 72;
  }

  left = Math.max(EDGE_GAP, Math.min(left, window.innerWidth - box.width - EDGE_GAP));
  top = Math.max(EDGE_GAP, Math.min(top, window.innerHeight - box.height - EDGE_GAP));
  root.style.left = `${Math.round(left)}px`;
  root.style.top = `${Math.round(top)}px`;
  root.style.visibility = '';
}

function onKeyDown(event: KeyboardEvent): void {
  const current = session;
  if (!current) return;
  if (isContextMenuOpen() || isIssueLabelPopoverOpenFor(current.root)) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    closeIssueCapture();
    return;
  }
  if (event.key === 'Enter' && !event.shiftKey) {
    const target = event.target;
    if (current.thread && (!(event.metaKey || event.ctrlKey) || !(target instanceof Node) || !current.root.contains(target))) return;
    if (target === current.destinationBtn) return;
    if (isTypingTarget(target) || target === current.submitBtn) {
      event.preventDefault();
      void submitCapture(current);
    }
  }
}

function onPointerDown(event: PointerEvent): void {
  const current = session;
  if (!current) return;
  const target = event.target;
  if (target instanceof Node && current.root.contains(target)) return;
  if (target instanceof Element && target.closest('.mn-menu, .issues-labels-popover')) return;
  closeIssueCapture({ restoreFocus: false });
}

function onWindowChange(): void {
  if (session) closeIssueCapture({ restoreFocus: false });
}

function bindGlobalListeners(): void {
  document.addEventListener('keydown', onKeyDown, true);
  document.addEventListener('pointerdown', onPointerDown, true);
  window.addEventListener('resize', onWindowChange);
  window.addEventListener('blur', onWindowChange);
  window.addEventListener('hashchange', onWindowChange);
}

function unbindGlobalListeners(): void {
  document.removeEventListener('keydown', onKeyDown, true);
  document.removeEventListener('pointerdown', onPointerDown, true);
  window.removeEventListener('resize', onWindowChange);
  window.removeEventListener('blur', onWindowChange);
  window.removeEventListener('hashchange', onWindowChange);
}

function bindPopoverDropTarget(root: HTMLElement): void {
  const dropClass = 'is-drop-target';

  root.addEventListener('dragover', (event) => {
    if (!dataTransferLooksCapturable(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'link';
    root.classList.add(dropClass);
  });

  root.addEventListener('dragleave', (event) => {
    const related = event.relatedTarget;
    if (related instanceof Node && root.contains(related)) return;
    root.classList.remove(dropClass);
  });

  root.addEventListener('drop', (event) => {
    root.classList.remove(dropClass);
    if (!dataTransferLooksCapturable(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    const payload = capturePayloadFromDataTransfer(event.dataTransfer);
    if (!payload) return;
    mergeIntoOpenIssueCapture(payload);
  });
}

function resolvedOpenState(
  options: OpenIssueCaptureOptions,
): { payload: CapturePayload; title: string; targetIssueId: string | null; draft?: IssueCaptureDraft } {
  let payload = options.payload;
  let targetIssueId: string | null = null;

  if (options.restoreDraft) {
    const draft = loadIssueCaptureDraft(payload.workspacePath);
    if (draft) {
      const saved = options.thread ? { ...draft.payload, items: draft.payload.items.filter(item => !item.chatId) } : draft.payload;
      payload = mergeCapturePayloads(saved, payload);
      targetIssueId = options.thread ? null : draft.targetIssueId;
      return { payload, title: draft.title.trim() ? draft.title : captureTitleSeed(payload), targetIssueId, draft };
    }
  }

  return { payload, title: captureTitleSeed(payload), targetIssueId };
}

/** Focus the open popover (menubar shortcut while capture is already up). */
export function focusOpenIssueCapture(): boolean {
  const current = session;
  if (!current) return false;
  current.titleInput.focus();
  current.titleInput.select();
  return true;
}

function threadCaptureFields(root: HTMLElement, payload: CapturePayload, saved?: IssueCaptureDraft['threadFields']): ThreadCaptureFields {
  const notes = document.createElement('textarea');
  notes.rows = 3;
  notes.className = 'mn-capture__notes';
  notes.placeholder = 'Description (optional)';
  notes.setAttribute('aria-label', 'Description');
  notes.value = payload.description ?? '';
  const groups = document.createElement('div');
  groups.className = 'mn-capture__properties';
  const linked = payload.items.find(item => item.kind === 'chat' && item.chatId);
  const link = linked ? document.createElement('input') : null;
  const fields: ThreadCaptureFields = {
    type: saved?.type,
    priority: saved?.priority,
    status: saved?.status,
    labels: saved?.labels ?? [],
    notes,
    link,
    linkedChatId: linked?.chatId,
    unsubscribeTaxonomy: () => {},
  };
  const propertyFields = (['type', 'priority', 'status'] as const).map((property) => {
    const field = document.createElement('div');
    field.className = 'mn-capture__property';
    const label = document.createElement('span');
    label.className = 'issues-new-form__field-label';
    label.textContent = property;
    const host = document.createElement('div');
    host.className = 'issues-new-form__prop-host';
    field.append(label, host);
    groups.append(field);
    return { property, host };
  });
  const paintProperties = (): void => {
    for (const { property, host } of propertyFields) {
      paintIssuePropertyField(host, property, fields[property], (id) => { fields[property] = id; });
    }
  };
  paintProperties();
  fields.unsubscribeTaxonomy = subscribeIssuesTaxonomyChanges(paintProperties);
  root.append(notes, groups, createIssuesLabelsField({
    issueId: '__thread_capture__',
    workspacePath: () => session?.payload.workspacePath ?? payload.workspacePath ?? '',
    labels: fields.labels,
    variant: 'form',
    onChange: (labels) => {
      fields.labels = labels;
      if (session?.root === root) positionPopover(root, session.anchor);
    },
  }));
  if (link && linked) {
    link.type = 'checkbox';
    link.checked = saved && saved.linkedChatId === linked.chatId ? saved.link : true;
    const label = document.createElement('label');
    label.className = 'mn-capture__thread-link';
    label.append(link, document.createTextNode(`Link to “${linked.label}”`));
    root.append(label);
  }
  return fields;
}

/** Open the capture popover. */
export function openIssueCapture(options: OpenIssueCaptureOptions): void {
  closeIssueCapture({ restoreFocus: false });

  const { payload, title, targetIssueId, draft } = resolvedOpenState(options);

  const root = document.createElement('div');
  root.className = 'mn-capture';
  root.classList.toggle('mn-capture--minimal', Boolean(options.minimal));
  root.classList.toggle('mn-capture--thread', Boolean(options.thread));
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-label', 'Capture issue');

  let destinationBtn: HTMLButtonElement | null = null;
  if (options.thread) {
    const head = document.createElement('div');
    head.className = 'mn-capture__head';
    const title = document.createElement('strong');
    title.textContent = 'Capture issue';
    const next = document.createElement('span');
    next.className = 'mn-capture__thread-next';
    head.append(createIcon('appIssues', { size: 14 }), title, next);
    root.append(head);
    void import('../state/issues-store').then(({ getNextIssueIdPreview }) => {
      next.textContent = getNextIssueIdPreview(payload.workspacePath);
    }).catch(() => undefined);
  } else if (!options.minimal) {
    const head = document.createElement('div');
    head.className = 'mn-capture__head';
    const source = document.createElement('span');
    source.className = 'mn-capture__source';
    source.textContent = options.payload.sourceLabel || 'Quick capture';
    head.appendChild(source);

    destinationBtn = document.createElement('button');
    destinationBtn.type = 'button';
    destinationBtn.className = 'mn-capture__destination';
    head.appendChild(destinationBtn);
    root.appendChild(head);
  }

  const titleInput = document.createElement('input');
  titleInput.type = 'text';
  titleInput.className = 'mn-capture__title';
  titleInput.placeholder = options.thread ? 'What needs doing?' : 'What went wrong?';
  titleInput.setAttribute('aria-label', 'Issue title');
  titleInput.value = title;
  root.appendChild(titleInput);
  const thread = options.thread ? threadCaptureFields(root, payload, draft?.threadFields) : undefined;

  let chipsHost: HTMLElement | null = null;
  if (!options.minimal && !options.thread) {
    chipsHost = document.createElement('div');
    chipsHost.className = 'mn-capture__chips';
    root.appendChild(chipsHost);
  }

  const foot = document.createElement('div');
  foot.className = 'mn-capture__foot';
  const submitBtn = document.createElement('button');
  submitBtn.type = 'button';
  submitBtn.className = 'mn-capture__submit';
  if (options.minimal) submitBtn.textContent = 'Create Issue';
  let expandAndCreateBtn: HTMLButtonElement | null = null;
  if (options.thread || options.minimal) {
    expandAndCreateBtn = document.createElement('button');
    expandAndCreateBtn.type = 'button';
    expandAndCreateBtn.className = 'mn-capture__expand-and-create';
    expandAndCreateBtn.textContent = options.thread ? CAPTURE_AND_EXPAND_LABEL : CREATE_AND_EXPAND_LABEL;
    expandAndCreateBtn.title = options.thread ? CAPTURE_AND_EXPAND_TITLE : EXPAND_THEN_CREATE_TITLE;
  }
  if (options.thread) {
    const hint = document.createElement('span');
    hint.className = 'mn-capture__hint';
    hint.textContent = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘↵ to capture' : 'Ctrl+Enter to capture';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'mn-capture__cancel';
    cancel.textContent = 'Cancel';
    cancel.title = 'Discard this draft and close';
    // Cancel discards; Esc and an outside click keep the draft for next time.
    cancel.addEventListener('click', () => closeIssueCapture({ clearDraft: true }));
    submitBtn.textContent = 'Capture';
    foot.append(hint, cancel);
    if (expandAndCreateBtn) foot.append(expandAndCreateBtn);
    foot.append(submitBtn);
  } else if (expandAndCreateBtn) {
    foot.append(submitBtn, expandAndCreateBtn);
  } else {
    const hint = document.createElement('span');
    hint.className = 'mn-capture__hint';
    hint.textContent = 'Enter to file · Esc to keep draft';
    foot.append(hint, submitBtn);
  }
  root.appendChild(foot);
  let expandModelLine: HTMLElement | null = null;
  if (expandAndCreateBtn) {
    expandModelLine = document.createElement('p');
    expandModelLine.id = 'mnCaptureExpandModel';
    expandModelLine.className = 'mn-capture__expand-model mn-expand-model';
    expandModelLine.hidden = true;
    root.appendChild(expandModelLine);
  }

  const current: CaptureSession = {
    root,
    payload,
    targetIssueId,
    titleInput,
    chipsHost,
    destinationBtn,
    submitBtn,
    expandAndCreateBtn,
    restoreFocus: options.restoreFocus ?? null,
    anchor: options.anchor ?? null,
    onFiled: options.onFiled,
    submitting: false,
    expanding: null,
    thread,
  };
  openShellOverlay('capture', closeIssueCapture);
  session = current;

  destinationBtn?.addEventListener('click', () => {
    void openDestinationMenu(current);
  });
  submitBtn.addEventListener('click', () => {
    void submitCapture(current);
  });
  expandAndCreateBtn?.addEventListener('click', () => {
    if (thread) void submitCapture(current, true);
    else void expandAndCreateCapture(current);
  });

  renderChips(current);
  if (!options.minimal && !options.thread) syncDestination(current);
  if (expandModelLine) {
    const line = expandModelLine;
    void loadIssueExpandModel().then((model) => {
      if (session !== current) return;
      paintIssueExpandModel(line, [expandAndCreateBtn], model, { unsavedDraft: false });
      positionPopover(root, current.anchor);
    });
  }

  bindPopoverDropTarget(root);

  document.body.appendChild(root);
  if (thread) current.anchor?.setAttribute('aria-expanded', 'true');
  positionPopover(root, current.anchor);
  bindGlobalListeners();
  markPreviewOccluder(root, 'panel');

  titleInput.focus();
  titleInput.select();
}

/** Merge more context into an already-open popover (a second drop). */
export function mergeIntoOpenIssueCapture(extra: CapturePayload): boolean {
  const current = session;
  if (!current) return false;
  if (extra.items.length === 0 && !extra.title?.trim() && !extra.description?.trim()) return false;
  current.payload = mergeCapturePayloads(current.payload, extra);
  renderChips(current);
  positionPopover(current.root, current.anchor);
  return true;
}

/** Merge chip items into an already-open popover (async ambient/git context). */
export function addToOpenIssueCapture(items: CaptureItem[]): boolean {
  if (items.length === 0) return false;
  return mergeIntoOpenIssueCapture({ items });
}

/** Reset module state (tests). */
export function resetIssueCaptureForTests(): void {
  closeIssueCapture({ restoreFocus: false, clearDraft: true });
  resetIssueCaptureDraftForTests();
}
