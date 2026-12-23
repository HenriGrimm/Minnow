import { describeWorkspacePath } from '../state/workspace-folders';
import type { CodeChangeStats, ToolImageAttachment } from '../types';
import { BUILT_IN_TOOLS } from '../tools/definitions';
import { createIcon } from './icon';
import { syncToolCallBatchForRow } from './tool-call-batch';
import { syncToolRowShots } from './chat-screenshots';
import { isCommandTool, isFailedCommandResult, isToolResultFailure } from '../lib/tool-result-failure';
import { isFacadeToolName, unwrapFacadeToolCall } from '../lib/facade-tool-call';
import { bindProjectFileDrag } from '../attachments/project-file-drag';
import { resolveChatWorktreeRoot } from '../state/chat-worktree';
import { showFileLinkMenu } from './file-location-actions';
import { sessionState } from '../state/sessions';
import {
  isImpeccableDetectFindingsResult,
  stripImpeccableDetectExitBanner,
} from '../lib/impeccable-detect-result';
import {
  buildToolRow,
  describeToolFailure,
  getToolIcon,
  type ToolRow,
} from './tool-call-presentation';
import {
  codeBlock,
  codeChangeView,
  copyButton,
  proseBlock,
  renderToolFailure,
  renderToolInput,
  renderToolView,
  terminalBlock,
} from './tool-call-detail';
import { buildToolView, toolViewText } from './tool-call-view';
import { recordToolHandles, resolveToolHandle } from './tool-handle-labels';

/** Human-readable labels for built-in tools (fallback: snake_case → spaces). */
const TOOL_LABEL_MAP = new Map(BUILT_IN_TOOLS.map((t) => [t.id, t.label]));

/** Retired tool ids still shown in older transcripts — map to current Issues labels. */
const LEGACY_TOOL_LABELS: Record<string, string> = {
  bug_add: 'Issue add',
  bug_update: 'Issue update',
  bug_get_state: 'Issue get state',
};

/** File write/edit tools that render as open diff cards instead of collapsible rows. */
const FILE_MUTATION_TOOLS = new Set([
  'save_file',
  'replace_text_in_file',
  'append_file',
  'insert_at_line',
  'move_file',
  'delete_path',
  'create_pdf',
  'create_spreadsheet',
  'create_word_document',
]);
const FILE_READ_TOOLS = new Set(['read_file', 'read_file_range']);

/** Shell tools that expose a user-facing Stop control while a run is active. */
const KILLABLE_SHELL_TOOLS = new Set(['execute_command', 'start_background_command']);

export function isKillableShellTool(name: string): boolean {
  return KILLABLE_SHELL_TOOLS.has(name);
}

/** Parse runId from a successful background shell tool JSON result. */
export function extractShellRunIdFromToolResult(
  toolName: string,
  result: string,
): string | null {
  const payload = parseBackgroundShellToolPayload(toolName, result);
  return payload?.runId ?? null;
}

export interface BackgroundShellToolPayload {
  runId: string;
  output?: string;
  startedAt?: number;
}

/** Parse runId and optional startup fields from background shell tool JSON. */
export function parseBackgroundShellToolPayload(
  toolName: string,
  result: string,
): BackgroundShellToolPayload | null {
  if (!isKillableShellTool(toolName) || isToolResultFailure(result)) return null;
  try {
    const parsed = JSON.parse(result) as {
      runId?: unknown;
      background?: unknown;
      ok?: unknown;
      output?: unknown;
      startedAt?: unknown;
    };
    if (parsed.ok !== true) return null;
    if (toolName === 'execute_command' && parsed.background !== true) return null;
    const runId =
      typeof parsed.runId === 'string' && parsed.runId.trim()
        ? parsed.runId.trim()
        : null;
    if (!runId) return null;
    return {
      runId,
      ...(typeof parsed.output === 'string' && parsed.output.length
        ? { output: parsed.output }
        : {}),
      ...(typeof parsed.startedAt === 'number' && Number.isFinite(parsed.startedAt)
        ? { startedAt: parsed.startedAt }
        : {}),
    };
  } catch {
    return null;
  }
}

function appendKillButton(summary: HTMLElement, wrap: HTMLElement): void {
  const killBtn = document.createElement('button');
  killBtn.type = 'button';
  killBtn.className = 'tool-call-kill hidden';
  killBtn.textContent = 'Stop';
  killBtn.setAttribute('aria-label', 'Stop shell command');
  killBtn.addEventListener('click', (event) => {
    event.preventDefault();
    event.stopPropagation();
  });
  summary.appendChild(killBtn);
  wrap.dataset.shellKillable = 'true';
}

/** Show or hide the Stop button for a tool-call row. */
export function setToolCallShellRun(
  wrap: HTMLElement,
  runId: string | null,
  running: boolean,
): void {
  if (!wrap.dataset.shellKillable) return;

  if (runId && running) {
    wrap.dataset.shellRunId = runId;
  } else {
    delete wrap.dataset.shellRunId;
  }

  const killBtn = wrap.querySelector<HTMLButtonElement>('.tool-call-kill');
  if (!killBtn) return;
  killBtn.classList.toggle('hidden', !(runId && running));
  killBtn.toggleAttribute('disabled', !(runId && running));
}

/** Sync kill buttons: hide Stop when the run is no longer active. */
export function syncToolCallKillButtons(activeRunIds: Set<string>): void {
  for (const wrap of document.querySelectorAll<HTMLElement>(
    '.tool-call-msg[data-shell-killable="true"]',
  )) {
    const runId = wrap.dataset.shellRunId?.trim();
    const show = Boolean(runId && activeRunIds.has(runId));
    setToolCallShellRun(wrap, runId ?? null, show);
  }
}

export function humanizeToolName(name: string): string {
  // "Calling …" labels get only the name; the inner tool is still streaming in the facade's args.
  if (isFacadeToolName(name)) return 'tool';
  return LEGACY_TOOL_LABELS[name] ?? TOOL_LABEL_MAP.get(name) ?? name.replace(/_/g, ' ');
}

/** Last path segment for file-card link titles. */
function pathBasename(p: string): string {
  return p.replace(/\\/g, '/').split('/').pop() ?? p;
}

/** Open a workspace-relative path beside the chat, or in the Code editor. `line` is 1-based. */
function openToolFile(from: HTMLElement, workspacePath: string, line?: number, menu?: MouseEvent): void {
  const wrap = from.closest<HTMLElement>('.tool-call-msg');
  const chatId = sessionState?.activeId;
  const chat = sessionState?.chats.find(row => row.id === chatId);
  const workspaceRoot = wrap?.dataset.fileRoot || (chat && (resolveChatWorktreeRoot(chat) || chat.workspacePath));
  if (menu) {
    showFileLinkMenu(menu, from, {
      path: workspacePath, workspaceRoot,
      open: async () => {
        const { openFileInViewer } = await import('./file-viewer');
        await openFileInViewer(workspacePath, { workspaceRoot,
          initialLineRange: line && line > 0 ? { startLine: line, endLine: line } : undefined });
      },
    });
    return;
  }
  void (async () => {
    const header = document.getElementById('graphiteThreadHeader');
    if (wrap?.closest('#chatArea') && chat && header && !header.hidden) {
      const { openSurface } = await import('./surfaces/surfaces-column');
      if (sessionState?.activeId !== chatId || !wrap.isConnected) return;
      const target = {
        path: workspacePath,
        line: line !== undefined && Number.isSafeInteger(line) && line > 0 ? line - 1 : undefined,
        workspaceRoot,
      };
      if (openSurface('files', { target })) return;
    }
    const { openFileInViewer } = await import('./file-viewer');
    if (chatId === sessionState?.activeId) await openFileInViewer(workspacePath, { workspaceRoot });
  })().catch(error => console.error('[transcript] Could not open file', error));
}

function bindToolFileDrag(el: HTMLElement, wrap: HTMLElement, filePath: string): void {
  bindProjectFileDrag(el, () => {
    const chat = sessionState?.chats.find(row => row.id === sessionState?.activeId);
    const root = wrap.dataset.fileRoot || (chat && (resolveChatWorktreeRoot(chat) || chat.workspacePath));
    return { path: wrap.dataset.filePath || filePath, root };
  });
}

/** The row's own path opens where the call was reading. */
function bindOpenFileLink(el: HTMLElement, workspacePath: string): void {
  const activate = (event: MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();
    const wrap = el.closest<HTMLElement>('.tool-call-msg');
    const args = wrap ? argsRecordFromUnknown(tryParseArgsFromToolWrap(wrap)) : {};
    openToolFile(el, wrap?.dataset.filePath || workspacePath, typeof args.start_line === 'number' ? args.start_line : undefined,
      event.type === 'contextmenu' ? event : undefined);
  };
  el.addEventListener('click', activate);
  el.addEventListener('contextmenu', activate);
}

/** Resolve workspace path for a file-mutation tool row. */
function resolveFileCardPath(
  wrap: HTMLElement,
  codeChange?: CodeChangeStats,
  toolArgs?: Record<string, unknown> | unknown,
): string | undefined {
  if (codeChange?.path) return codeChange.path;
  const args = toolArgs ?? tryParseArgsFromToolWrap(wrap);
  if (args && typeof args === 'object' && !Array.isArray(args)) {
    const path = (args as Record<string, unknown>).path;
    return typeof path === 'string' ? path : undefined;
  }
  return undefined;
}

function argsRecordFromUnknown(
  argsObj: Record<string, unknown> | unknown,
): Record<string, unknown> {
  if (argsObj && typeof argsObj === 'object' && !Array.isArray(argsObj)) {
    return argsObj as Record<string, unknown>;
  }
  return {};
}

/** Older persisted rows wrap malformed arguments in `_raw`; present the payload itself. */
function normalizeArgsForPresentation(argsObj: unknown): unknown {
  const record = argsRecordFromUnknown(argsObj);
  const keys = Object.keys(record);
  if (keys.length === 1 && keys[0] === '_raw' && typeof record._raw === 'string') {
    return record._raw;
  }
  return argsObj;
}

/** Accessible one-line description of the collapsed row. */
function rowAriaLabel(row: ToolRow, status: 'running' | 'failed' | 'succeeded' | 'paused' | 'stopped'): string {
  const parts = [row.action];
  if (row.target) parts.push(row.target);
  if (row.outcome) parts.push(row.outcome);
  parts.push(status === 'running' ? 'running' : status);
  return `${parts.join(', ')}, show details`;
}

function paintTarget(el: HTMLElement, row: ToolRow): void {
  el.textContent = '';
  el.classList.remove('tool-call-target--path', 'tool-call-target--code');

  if (!row.target) {
    el.classList.add('hidden');
    el.removeAttribute('title');
    return;
  }

  el.classList.remove('hidden');
  el.title = row.target;

  if (row.targetKind === 'code') {
    el.classList.add('tool-call-target--code');
    el.textContent = row.target;
    return;
  }

  if (row.targetKind === 'path' && row.target.includes('/')) {
    el.classList.add('tool-call-target--path');
    const idx = row.target.lastIndexOf('/');
    const dir = document.createElement('span');
    dir.className = 'tool-call-target__dir';
    dir.textContent = row.target.slice(0, idx + 1);
    const base = document.createElement('span');
    base.className = 'tool-call-target__base';
    base.textContent = row.target.slice(idx + 1);
    el.appendChild(dir);
    el.appendChild(base);
    return;
  }

  if (row.targetKind === 'path') el.classList.add('tool-call-target--path');
  el.textContent = row.target;
}

/** Write the row zones (action / target / outcome) onto an existing summary. */
function paintRow(
  wrap: HTMLElement,
  row: ToolRow,
  status: 'running' | 'failed' | 'succeeded' | 'paused' | 'stopped',
): void {
  const summary = wrap.querySelector<HTMLElement>('.tool-call-summary');
  const action = wrap.querySelector<HTMLElement>('.tool-call-action');
  const target = wrap.querySelector<HTMLElement>('.tool-call-target');
  const outcome = wrap.querySelector<HTMLElement>('.tool-call-outcome');

  if (action && !action.dataset.locked) action.textContent = row.action;
  if (target && !target.dataset.locked) paintTarget(target, row);

  if (outcome) {
    outcome.textContent = row.outcome ?? '';
    outcome.classList.toggle('hidden', !row.outcome);
    outcome.classList.toggle('tool-call-outcome--danger', row.outcomeTone === 'danger');
  }

  summary?.setAttribute('aria-label', rowAriaLabel(row, status));
}

function linkTerminalTarget(wrap: HTMLElement, runId: string): void {
  const target = wrap.querySelector<HTMLElement>('.tool-call-target');
  if (!target || !target.textContent || target.dataset.linkBound) return;
  const control = document.createElement('button');
  control.type = 'button';
  control.className = `${target.className} tool-call-target--file-link`;
  control.dataset.linkBound = 'true';
  control.textContent = target.textContent;
  control.title = 'Show this run in Terminal';
  control.setAttribute('aria-label', 'Show this run in Terminal');
  control.addEventListener('click', event => {
    event.preventDefault();
    event.stopPropagation();
    const chatId = sessionState?.activeId;
    void import('./surfaces/surfaces-column').then(({ openSurface }) => {
      if (wrap.isConnected && sessionState?.activeId === chatId) openSurface('terminal', { target: { runId } });
    });
  });
  target.replaceWith(control);
}

/** GitHub-style +/− badge, shown in the outcome zone of file-mutation rows. */
function appendCodeChangeBadge(summary: Element, codeChange?: CodeChangeStats): void {
  summary.querySelector('.tool-call-code-change')?.remove();
  if (!codeChange || (codeChange.additions === 0 && codeChange.deletions === 0)) return;

  const badge = document.createElement('span');
  badge.className = 'tool-call-code-change';
  badge.setAttribute('aria-label', `Lines changed: plus ${codeChange.additions}, minus ${codeChange.deletions}`);

  if (codeChange.additions > 0) {
    const add = document.createElement('span');
    add.className = 'tool-call-code-change__add';
    add.textContent = `+${codeChange.additions}`;
    badge.appendChild(add);
  }
  if (codeChange.deletions > 0) {
    const del = document.createElement('span');
    del.className = 'tool-call-code-change__del';
    del.textContent = `−${codeChange.deletions}`;
    badge.appendChild(del);
  }

  const outcome = summary.querySelector('.tool-call-outcome');
  if (outcome) {
    outcome.textContent = '';
    outcome.classList.remove('hidden');
    outcome.appendChild(badge);
  } else {
    summary.appendChild(badge);
  }
}

/** A file tool's plain acknowledgement ("Saved a.ts") only repeats its row. */
const FILE_REPLY = /^(?:saved|created|updated|replaced|appended|inserted|deleted|moved|wrote|edited)\b[^\n]*$|^applied patch\b/i;

/** What the model sent, shown while a call runs and when it fails. */
function mountToolInput(body: HTMLElement, name: string, args: unknown, running: boolean): void {
  // Malformed arguments never became fields; show what arrived.
  if (typeof args === 'string') {
    if (args.trim()) body.append(codeBlock(args, { numbers: false }));
    return;
  }
  const record = argsRecordFromUnknown(args);
  if (KILLABLE_SHELL_TOOLS.has(name) && typeof record.command === 'string') {
    body.append(terminalBlock({ command: record.command, running }));
  }
  const input = renderToolInput(name, record);
  if (input) body.append(input);
}

/** Pending tool invocation row: collapsed summary with spinner, expandable body. */
export function renderToolCall(
  name: string,
  argsObj: Record<string, unknown> | unknown,
  options: { standalone?: boolean } = {},
): HTMLElement {
  const empty = options.standalone ? null : document.getElementById('emptyState');
  if (empty) empty.remove();

  const facadeName = name;
  ({ name, args: argsObj } = unwrapFacadeToolCall(name, argsObj));

  const wrap = document.createElement('div');
  wrap.className = 'tool-call-msg';
  wrap.dataset.toolName = name;
  if (facadeName !== name) wrap.dataset.facadeToolName = facadeName;
  wrap.setAttribute('aria-busy', 'true');
  const argsForPresentation = normalizeArgsForPresentation(argsObj);
  rememberToolArgs(wrap, argsForPresentation);

  const details = document.createElement('details');
  details.className = 'tool-call-details';

  const summary = document.createElement('summary');
  summary.className = 'tool-call-summary tool-call-summary--running';

  const argsRecord = argsRecordFromUnknown(argsForPresentation);
  if (name === 'chat_read' && typeof argsRecord.chat_id === 'string') {
    wrap.dataset.readChatId = argsRecord.chat_id.trim();
  }
  const pathArg = typeof argsRecord.path === 'string' ? argsRecord.path : undefined;
  const isFileCard = FILE_MUTATION_TOOLS.has(name) && pathArg !== undefined;
  const isFileLink = pathArg !== undefined && (isFileCard || FILE_READ_TOOLS.has(name));

  const statusGlyph = document.createElement('span');
  statusGlyph.className = 'tool-call-status';
  const spinner = document.createElement('span');
  spinner.className = 'tool-call-spinner';
  spinner.setAttribute('aria-hidden', 'true');
  statusGlyph.appendChild(spinner);

  const action = document.createElement('span');
  action.className = 'tool-call-action';

  const target = document.createElement(isFileLink ? 'button' : 'span');
  target.className = 'tool-call-target';
  if (isFileLink) target.setAttribute('type', 'button');

  const outcome = document.createElement('span');
  outcome.className = 'tool-call-outcome hidden';

  const chevron = createIcon('chevronDown', {
    className: 'tool-call-chevron',
    size: 14,
  });

  summary.appendChild(statusGlyph);
  summary.appendChild(action);
  summary.appendChild(target);
  summary.appendChild(outcome);
  summary.appendChild(chevron);

  details.appendChild(summary);
  wrap.appendChild(details);
  paintRow(wrap, buildToolRow(name, argsRecord, 'running', undefined, resolveToolHandle), 'running');

  if (isFileLink) {
    wrap.dataset.filePath = pathArg;
    if (isFileCard) applyFileCardTarget(wrap, pathArg);
    else {
      target.classList.add('tool-call-target--file-link');
      target.setAttribute('aria-label', `Open ${pathArg}`);
      bindOpenFileLink(target, pathArg);
      bindToolFileDrag(target, wrap, pathArg);
    }
  }
  if (isFileCard) {
    wrap.classList.add('tool-call-msg--file');
    details.classList.add('tool-call-details--file');
    details.open = true;
  }

  if (KILLABLE_SHELL_TOOLS.has(name)) {
    appendKillButton(summary, wrap);
  }

  const body = document.createElement('div');
  body.className = 'tool-call-body';
  mountToolInput(body, name, argsForPresentation, true);

  details.appendChild(body);

  return wrap;
}

/** Turn the target zone of a file-mutation row into a link that opens the file. */
function applyFileCardTarget(wrap: HTMLElement, filePath: string): void {
  const target = wrap.querySelector<HTMLElement>('.tool-call-target');
  if (!target) return;
  target.textContent = '';
  target.classList.remove('tool-call-target--path', 'tool-call-target--code', 'hidden');
  target.classList.add('tool-call-target--file-link');
  target.dataset.locked = 'true';
  target.textContent = pathBasename(filePath);
  target.title = describeWorkspacePath(filePath);
  target.setAttribute('aria-label', `Open ${describeWorkspacePath(filePath)}`);
  if (!target.dataset.linkBound) {
    bindOpenFileLink(target, filePath);
    bindToolFileDrag(target, wrap, filePath);
    target.dataset.linkBound = 'true';
  }
}

/** The arguments behind each row, for when its result is painted. */
const rowArgs = new WeakMap<HTMLElement, unknown>();

/** Largest argument blob worth keeping as an attribute, where the browser views read it. */
const ARGS_STASH_CAP = 20_000;

function rememberToolArgs(wrap: HTMLElement, argsObj: unknown): void {
  if (argsObj == null) return;
  rowArgs.set(wrap, argsObj);
  try {
    const json = JSON.stringify(argsObj);
    if (json && json.length <= ARGS_STASH_CAP) wrap.dataset.toolArgs = json;
  } catch { /* Circular values never come from a model. */ }
}

function tryParseArgsFromToolWrap(wrap: HTMLElement): unknown {
  return rowArgs.get(wrap);
}

/** Display an unfinished call without implying a result or keeping its spinner alive. */
export function renderToolInterruption(wrap: HTMLElement, status: 'paused' | 'stopped'): void {
  const name = wrap.dataset.toolName || 'tool';
  wrap.removeAttribute('aria-busy');
  wrap.querySelector('.tool-call-summary')?.classList.remove('tool-call-summary--running');
  wrap.querySelector('.tool-call-status')?.replaceChildren(
    createIcon(getToolIcon(name), { className: 'tool-call-icon', size: 15 }),
  );
  paintRow(wrap, {
    ...buildToolRow(name, argsRecordFromUnknown(tryParseArgsFromToolWrap(wrap)), 'running', undefined, resolveToolHandle),
    outcome: status === 'paused' ? 'Paused' : 'Stopped',
  }, status);
  syncToolCallBatchForRow(wrap);
}

/** Mark a tool-call row complete: swap the spinner for the tool glyph, fill the outcome zone, and build the expanded body. */
export function renderToolResult(
  wrap: HTMLElement,
  result: string,
  attachments?: ToolImageAttachment[],
  toolArgs?: Record<string, unknown> | unknown,
  codeChange?: CodeChangeStats,
  options: { showFailure?: boolean; failed?: boolean } = {},
): void {
  const details = wrap.querySelector('.tool-call-details');
  const summary = wrap.querySelector('.tool-call-summary');
  const statusGlyph = wrap.querySelector('.tool-call-status');
  const body = wrap.querySelector('.tool-call-body') as HTMLElement | null;
  if (!details || !summary || !statusGlyph || !body) return;

  const toolName = wrap.dataset.toolName || 'tool';
  const failed = options.failed ?? isToolResultFailure(result);
  wrap.hidden = failed && !options.showFailure && toolName !== 'chat_read';
  if (wrap.hidden) {
    wrap.removeAttribute('aria-busy');
    summary.classList.remove('tool-call-summary--running');
    syncToolCallBatchForRow(wrap);
    return;
  }
  if (toolName === 'spawn_sub_agent' && !failed) {
    try {
      const receipt = JSON.parse(result);
      if (typeof receipt?.runId === 'string') wrap.dataset.spawnedRunId = receipt.runId;
    } catch { /* Historical prose receipts still use the parent tool call. */ }
  }
  // Detect exit 2 still used to ship an Error: banner; drop it for display.
  const displayResult = isImpeccableDetectFindingsResult(result)
    ? stripImpeccableDetectExitBanner(result)
    : result;
  // Callers pass the args the model sent; a facade row shows the inner tool's.
  const facadeName = wrap.dataset.facadeToolName;
  const callArgs = facadeName && toolArgs !== undefined
    ? unwrapFacadeToolCall(facadeName, toolArgs).args
    : toolArgs;
  const argsForPresentation = normalizeArgsForPresentation(
    callArgs ?? tryParseArgsFromToolWrap(wrap),
  );
  const argsRecord = argsRecordFromUnknown(argsForPresentation);

  wrap.setAttribute('role', 'status');
  wrap.setAttribute('aria-live', 'polite');
  wrap.removeAttribute('aria-busy');
  // A command that ran and exited non-zero is not an Error: result (the
  // output matters), but it is not a success either: colour it like one.
  const shownFailed = failed || (isCommandTool(facadeName ? unwrapFacadeToolCall(facadeName, toolArgs).name : toolName)
    && isFailedCommandResult(result));
  wrap.classList.toggle('tool-call-msg--fail', shownFailed);
  wrap.classList.toggle('tool-call-msg--ok', !shownFailed);
  summary.classList.toggle('tool-call-summary--fail', shownFailed);
  summary.classList.toggle('tool-call-summary--ok', !shownFailed);
  summary.classList.remove('tool-call-summary--running');

  statusGlyph.innerHTML = '';
  statusGlyph.classList.toggle('tool-call-status--fail', shownFailed);
  statusGlyph.appendChild(
    createIcon(getToolIcon(toolName), { className: 'tool-call-icon', size: 15 }),
  );

  const isFileCard = wrap.classList.contains('tool-call-msg--file');
  if (codeChange?.workspacePath) wrap.dataset.fileRoot = codeChange.workspacePath;
  const displayPath = isFileCard ? resolveFileCardPath(wrap, codeChange, callArgs) : undefined;
  if (isFileCard && displayPath) {
    wrap.dataset.filePath = displayPath;
    applyFileCardTarget(wrap, displayPath);
  }

  // Later rows name this call's ids (a run, a tab) in words.
  if (!failed) recordToolHandles(toolName, argsRecord, result);
  paintRow(
    wrap,
    buildToolRow(toolName, argsRecord, failed ? 'failed' : 'done', displayResult, resolveToolHandle),
    failed ? 'failed' : 'succeeded',
  );

  if (!failed) {
    appendCodeChangeBadge(summary, codeChange);
    const runId = extractShellRunIdFromToolResult(toolName, result);
    if (runId) linkTerminalTarget(wrap, runId);
  } else {
    summary.querySelector('.tool-call-code-change')?.remove();
  }

  appendSandboxBadge(summary, result);
  // Screenshots sit outside the disclosure so a collapsed row still shows them.
  syncToolRowShots(wrap, failed ? undefined : attachments);
  syncToolCallBatchForRow(wrap);

  if (body.dataset.resultRendered === 'true') return;
  body.dataset.resultRendered = 'true';

  body.replaceChildren();

  if (failed) {
    body.append(renderToolFailure(describeToolFailure(result).sentence, result));
    mountToolInput(body, toolName, argsForPresentation, false);
    body.append(copyButton(() => result));
    return;
  }

  const edit = codeChangeView(codeChange, openToolFile);
  if (edit) {
    body.append(edit, copyButton(() => diffText(codeChange!)));
    if (FILE_REPLY.test(displayResult.trim())) return;
    if (isFileCard || toolName === 'apply_patch') {
      body.append(proseBlock(displayResult.trim()));
      return;
    }
  }

  const view = buildToolView(toolName, argsRecord, displayResult);
  // Without a recorded edit, a file tool shows what it was asked to write.
  const showsInput = !(view?.kind === 'questions') && !(toolName === 'apply_patch' && view?.kind === 'patch');
  const input = showsInput ? renderToolInput(toolName, argsRecord) : null;
  if (input && !edit) body.append(input);
  if (view) {
    body.append(renderToolView(view, { openFile: openToolFile, path: typeof argsRecord.path === 'string' ? argsRecord.path : undefined }));
  } else if (!input && !edit) {
    body.append(proseBlock('Finished. There was nothing to show.'));
  }
  if (!edit) body.append(copyButton(() => toolViewText(view, displayResult)));
}

function diffText(change: CodeChangeStats): string {
  const lines = change.files?.flatMap(file => file.diffLines ?? []) ?? change.diffLines ?? [];
  return (lines.length ? lines : change.diffLines ?? [])
    .filter(line => line.type !== 'unchanged')
    .map(line => `${line.type === 'add' ? '+' : '-'}${line.text}`)
    .join('\n');
}

/** Sandbox trailer badge on agent shell tool rows (MIN-553). */
function appendSandboxBadge(summary: Element, result: string): void {
  summary.querySelector('.tool-call-sandbox-badge')?.remove();
  const sandboxed = result.match(/\[sandboxed:\s*([^\]]+)\]/i);
  const notSandboxed = result.match(/\[NOT sandboxed:\s*([^\]]+)\]/i);
  if (!sandboxed && !notSandboxed) return;

  const badge = document.createElement('span');
  badge.className = sandboxed
    ? 'tool-call-sandbox-badge tool-call-sandbox-badge--ok'
    : 'tool-call-sandbox-badge tool-call-sandbox-badge--warn';
  badge.textContent = sandboxed
    ? `Sandboxed · ${sandboxed[1]!.trim()}`
    : 'Not sandboxed';
  badge.title = sandboxed
    ? `Sandboxed: ${sandboxed[1]!.trim()}`
    : `Not sandboxed: ${notSandboxed?.[1]?.trim() ?? ''}`;
  const outcome = summary.querySelector('.tool-call-outcome');
  if (outcome) {
    outcome.classList.remove('hidden');
    outcome.appendChild(badge);
  } else {
    summary.appendChild(badge);
  }
}
