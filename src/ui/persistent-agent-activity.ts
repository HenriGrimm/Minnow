import type { SubAgentRun } from '../agents/types';
import type { Message, PersistedSubAgentRun } from '../types';
import { findChatById } from '../state/sessions';
import { agentChatStatusLabel, chatLink } from '../state/chat-relationships';
import { createIcon } from './icon';
import { legacyOutcomeFromSummary } from '../agents/sub-agent-structured-outcome';
import { formatWorkDuration } from '../chat/transcript-turns';
import { agentMarkStateFromLabel, agentModelId, createAgentMark, syncAgentMark, syncAgentMarkStack, type AgentMarkState } from './agent-model-mark';
import { subAgentLiveStatusLine } from './sub-agent-live-status';
import { buildToolRow, runningToolAction } from './tool-call-presentation';
import { CHAT_VIEW_CHANGED, getChatView } from '../appearance/chat-view';
import { subAgentTitle } from './sub-agent-title';
import { getPerFileChangeSummary, getPerFileChangeSummaryForMessages } from '../usage/code-change-ledger';

type ActivityRun = SubAgentRun | PersistedSubAgentRun;
interface Entry { run: ActivityRun; row: HTMLElement; key: string; chatId: string; state?: AgentMarkState }
const entries = new Map<string, Entry>();
/** `shown` is the open state last painted, so a toggle the reader made can be told from ours. */
interface Group { key: string; el: HTMLDetailsElement; members: Entry[]; shown: boolean }
const disclosure = new Map<string, { open: boolean; attention: string[] }>();
const groups = new Map<string, Group>();
let batchDepth = 0;
const pendingMounts = new Map<HTMLElement, string>();
export function batchPersistentAgentActivity(update: () => void): void {
  batchDepth++;
  try { update(); } finally {
    if (--batchDepth === 0) { for (const [area, chatId] of pendingMounts) reconcile(area, chatId); pendingMounts.clear(); }
  }
}

export function persistentAgentActivityOwner(run: ActivityRun, fallbackChatId?: string): string | null {
  if (!run.childChatId) return null;
  if (run.completionPolicy?.kind === 'local_only') {
    // Historical local-only assignments appear once under their original delegation.
    const relation = findChatById(run.childChatId)?.agentConversation;
    return relation?.origin === 'delegated' && relation.initialRunId === run.runId ? relation.parentChatId : null;
  }
  return run.completionPolicy?.kind === 'wake_delegator' ? run.completionPolicy.recipientChatId :
    findChatById(run.childChatId)?.agentConversation?.parentChatId ?? ('parentChatId' in run ? run.parentChatId : fallbackChatId ?? null);
}

export function clearPersistentAgentActivity(): void { entries.clear(); groups.clear(); stopClock(); }

function stateLabel(run: ActivityRun): string {
  if (run.status === 'completed') return 'Complete';
  if (run.status === 'failed') return 'Failed';
  if (run.status === 'cancelled') return 'Stopped';
  if (run.phase === 'recovery_required') return 'Needs recovery';
  if ((run as SubAgentRun).startError) return 'Waiting for retry';
  const child = run.childChatId ? findChatById(run.childChatId) : undefined;
  if (run.commandId && child?.agentPendingCommand?.commandId === run.commandId && child.agentPendingCommand.errorCode === 'capability_unavailable') return 'Waiting for host';
  if (child?.agentExecution && run.executionId === child.agentExecution.executionId) return agentChatStatusLabel(child);
  return run.status === 'queued' ? 'Queued for agent slot' : 'Working';
}

/** The model name, and the semantic options that trail it. */
function modelParts(run: ActivityRun): { model: string; options: string[] } {
  const requested = run.modelId ?? '';
  const actual = run.resolvedModel;
  const model = run.providerId === 'minnow-router' ? `Pool ${requested}${actual?.id && (actual.id !== requested || actual.providerId !== run.providerId) ? ` → ${actual.id}` : ''}` : requested || actual?.id || 'Model selection pending';
  const options = run.modelOptions;
  return { model, options: [options?.reasoningEffort ? `effort ${options.reasoningEffort}` : '', options?.thinkingMode && options.thinkingMode !== 'inherit' ? `thinking ${options.thinkingMode}` : '',
    typeof options?.thinkingBudgetTokens === 'number' ? `${options.thinkingBudgetTokens} thinking tokens` : ''].filter(Boolean) };
}

/** Wall time once settled. */
function settledDuration(run: ActivityRun): string {
  if (!run.startedAt || !run.endedAt) return '';
  const ms = Date.parse(run.endedAt) - Date.parse(run.startedAt);
  return Number.isFinite(ms) && ms >= 0 ? formatWorkDuration(ms) : '';
}

const LIVE_MARK_STATES: ReadonlySet<AgentMarkState> = new Set(['queued', 'running', 'waiting']);

/** An agent that stopped until the person acts, or failed: its group opens so the row is seen. */
function needsPerson(status: string): boolean {
  return status.startsWith('Needs') || status === 'Failed';
}

/** One row: provider mark, name, what it is doing or found, and its time. The row opens the agent's chat. */
function buildRow(row: HTMLElement, entry: Entry): void {
  const link = document.createElement('a'); link.className = 'agent-row__link';
  const text = document.createElement('span'); text.className = 'agent-row__text';
  const title = document.createElement('span'); title.className = 'agent-row__name';
  const line = document.createElement('span'); line.className = 'agent-row__line';
  text.append(title, line);
  const clock = document.createElement('span'); clock.className = 'agent-row__time';
  link.append(createAgentMark('agent-row__mark'), text, clock, createIcon('chevronRight', { className: 'agent-row__chevron', size: 14 }));
  link.addEventListener('click', event => { event.preventDefault(); void import('../os/chat-launch').then(module => module.launchCodeWithChat(entry.run.childChatId!)); });
  row.append(link);
}

/** The step in progress as the chat itself would name it: "Reading src/queue.ts". */
function currentAction(run: ActivityRun): string {
  const name = (run as SubAgentRun).liveCurrentToolName?.trim();
  if (!name) return subAgentLiveStatusLine(run, true).replace(/…$/, '') || 'Working';
  const messages: readonly unknown[] = Array.isArray(run.messages) && run.messages.length ? run.messages : findChatById(run.childChatId!)?.history ?? [];
  let args: Record<string, unknown> = {};
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as Message;
    if (message.role !== 'assistant' || !('tool_calls' in message)) continue;
    const call = message.tool_calls?.find(item => item.function.name === name);
    try { if (call) args = JSON.parse(call.function.arguments || '{}'); } catch { /* still being written */ }
    break;
  }
  const { action, target } = buildToolRow(name, args, 'running');
  return [runningToolAction(action), target].filter(Boolean).join(' ');
}

/** What the row says beside the name: the step in progress, what it waits for, or what it found. */
function agentLine(run: ActivityRun, status: string): string {
  const startError = (run as SubAgentRun).startError;
  if (startError) return `${status}: ${startError.message}`;
  if (status === 'Working') return currentAction(run);
  if (status === 'Needs approval') {
    const request = findChatById(run.childChatId!)?.agentRequests?.find(item => item.kind === 'approval' && item.state === 'pending');
    return request?.title ? `${status}: ${request.title}` : status;
  }
  const result = run.status === 'failed' ? run.error?.trim() || run.summary?.trim() : run.summary?.trim() || run.error?.trim();
  if (!result || !['Complete', 'Failed', 'Stopped'].includes(status)) return status === 'Complete' ? 'Done' : status;
  const outcome = run.structuredOutcome ?? legacyOutcomeFromSummary(result);
  const first = (outcome?.summary || result).split('\n').find(line => line.trim()) ?? status;
  return first.trim().replace(/^#+\s+/, '').replace(/[*`]+/g, '').slice(0, 240);
}

// ── Live clock: one shared ticker for every live row, stopped when none remain ──

let clockTimer: ReturnType<typeof setInterval> | null = null;

function liveElapsed(run: ActivityRun): string {
  const start = run.startedAt ? Date.parse(run.startedAt) : NaN;
  return Number.isFinite(start) ? formatWorkDuration(Math.max(0, Date.now() - start)) : '';
}

function tickClocks(): void {
  let live = false;
  for (const entry of entries.values()) {
    if (entry.state !== 'running' || !entry.row.isConnected) continue;
    const clock = entry.row.querySelector<HTMLElement>('.agent-row__time');
    if (!clock) continue;
    live = true;
    clock.textContent = liveElapsed(entry.run);
  }
  for (const group of groups.values()) if (group.el.isConnected) syncGroupClock(group);
  if (!live) stopClock();
}

function startClock(): void {
  if (clockTimer != null || typeof setInterval !== 'function') return;
  clockTimer = setInterval(tickClocks, 1000);
  // Node test runners must not be held open by a UI clock.
  (clockTimer as { unref?: () => void }).unref?.();
}

function stopClock(): void {
  if (clockTimer != null) clearInterval(clockTimer);
  clockTimer = null;
}

/**
 * Lines this task changed: its own tool results first, else the child chat's
 * ledger while this task is the child's current one (later work stays out of
 * a settled row), else just the child's line totals.
 */
function changesText(run: ActivityRun, live: boolean): string {
  const text = (files: readonly { additions: number; deletions: number }[], count = `${files.length} file${files.length === 1 ? '' : 's'} changed `) => {
    const sum = (key: 'additions' | 'deletions') => files.reduce((n, file) => n + file[key], 0);
    return `${count}+${sum('additions')} −${sum('deletions')}`;
  };
  const own = Array.isArray(run.messages) ? getPerFileChangeSummaryForMessages(run.messages) : [];
  if (own.length) return text(own);
  const child = run.childChatId ? findChatById(run.childChatId) : undefined;
  if (!child || !live && !(run.executionId && child.agentExecution?.executionId === run.executionId)) return '';
  const ledger = getPerFileChangeSummary(child);
  if (ledger.length) return text(ledger);
  const totals = child.codeChangeTotals;
  return totals && (totals.additions || totals.deletions) ? text([totals], '') : '';
}

function sourceAnchor(calls: Map<string, HTMLElement>, receipts: Map<string, HTMLElement>, run: ActivityRun): HTMLElement | null {
  // Compare identity as data, rather than interpolating provider tool ids into CSS.
  const row = receipts.get(run.runId) ?? (run.parentToolCallId ? calls.get(run.parentToolCallId) : undefined);
  if (!row) return null;
  row.classList.add('tool-call-msg--delegated');
  const batch = row.closest<HTMLElement>('.tool-call-batch');
  if (batch) {
    const rows = [...batch.querySelectorAll(':scope > .tool-call-batch__body > .tool-call-msg:not([hidden])')];
    batch.classList.toggle('tool-call-batch--delegated', rows.length > 0 && rows.every(node => node.classList.contains('tool-call-msg--delegated')));
  }
  return batch ?? row;
}

function fill(entry: Entry): void {
  const { run, row } = entry;
  const status = stateLabel(run), { model, options } = modelParts(run), modelId = agentModelId(run), duration = settledDuration(run);
  const generating = ['Working', 'Loading model'].includes(status);
  const title = subAgentTitle(run), line = agentLine(run, status);
  const about = [title, `${run.type.replace(/[-_]/g, ' ').replace(/^./, letter => letter.toUpperCase())} agent on ${[model, ...options].join(' · ')}`, changesText(run, generating)].filter(Boolean).join('\n');
  const key = JSON.stringify([run.status, run.parentToolCallId, status, model, modelId, duration, run.startedAt, line, about]);
  if (entry.key === key) return;
  entry.key = key;
  row.toggleAttribute('data-factory-assignment', run.completionPolicy?.kind === 'local_only');
  row.dataset.parentToolCallId = run.parentToolCallId ?? '';
  row.classList.toggle('sub-agent-card--active', generating);
  row.setAttribute('aria-busy', String(generating));
  if (!row.querySelector(':scope > .agent-row__link')) buildRow(row, entry);
  const link = row.querySelector<HTMLAnchorElement>(':scope > .agent-row__link')!;
  const markState = agentMarkStateFromLabel(status);
  row.dataset.status = markState === 'done' ? 'completed' : markState === 'stopped' ? 'cancelled' : markState === 'failed' ? 'failed' : run.status;
  row.dataset.tone = status === 'Failed' ? 'danger' : status.startsWith('Needs') ? 'warning' : '';
  entry.state = markState;
  syncAgentMark(link.querySelector<HTMLElement>('.agent-row__mark')!, modelId, markState);
  link.href = chatLink(run.childChatId!);
  link.title = about;
  link.querySelector('.agent-row__name')!.textContent = title;
  link.querySelector('.agent-row__line')!.textContent = line;
  const clock = link.querySelector<HTMLElement>('.agent-row__time')!;
  clock.textContent = markState === 'running' ? liveElapsed(run) : duration;
  if (markState === 'running' && clock.textContent) startClock();
  link.setAttribute('aria-label', `${title}, ${run.type} agent on ${model}, ${status}${line === status ? '' : `, ${line}`}. Open agent chat`);
}

function placeAfter(anchor: HTMLElement | null, node: HTMLElement, area: HTMLElement, live: boolean): void {
  if (anchor?.parentElement) { if (anchor.nextElementSibling !== node) anchor.after(node); }
  else if (!live) node.remove();
  else if (!area.contains(node)) area.append(node);
}

/** Keep rows in their parent turn when the original spawn row is unavailable. */
export function subAgentTurnAnchor(area: HTMLElement, chatId: string, run: ActivityRun): HTMLElement | null {
  if (!run.parentTurnId) return null;
  const chat = findChatById(chatId);
  const turn = chat?.runs?.find(candidate => candidate.parentTurnId === run.parentTurnId && candidate.status !== 'superseded');
  if (!turn || turn.forkHistoryIndex < Number(area.dataset.historyStart ?? 0)) return null;
  const branch = chat?.activeBranchByFork?.[String(turn.forkHistoryIndex)];
  if (branch && branch !== turn.branchId) return null;
  let end = (turn.outputHistoryEnd ?? Infinity) + 1;
  for (const candidate of chat?.runs ?? []) {
    if (candidate.forkHistoryIndex > turn.forkHistoryIndex) end = Math.min(end, candidate.forkHistoryIndex);
  }
  let anchor: HTMLElement | null = null;
  for (const node of area.children) {
    if (!(node instanceof HTMLElement) || node.dataset.historyIndex == null) continue;
    const index = Number(node.dataset.historyIndex);
    if (index < turn.forkHistoryIndex) continue;
    if (index >= end || (index > turn.forkHistoryIndex && node.matches('.msg.user:not(.msg--steered), .agent-message'))) break;
    anchor = node;
  }
  return anchor;
}

function buildGroup(key: string, parentTurnId: string): Group {
  const el = document.createElement('details'); el.className = 'sub-agent-group'; el.dataset.parentTurnId = parentTurnId;
  el.dataset.agentGroupKey = key;
  const summary = document.createElement('summary'); summary.className = 'sub-agent-group__summary';
  const stack = document.createElement('span'); stack.className = 'agent-mark-stack'; stack.setAttribute('aria-hidden', 'true');
  const label = document.createElement('span'); label.className = 'sub-agent-group__label';
  const clock = document.createElement('span'); clock.className = 'sub-agent-group__clock';
  summary.append(stack, createIcon('appAgentActivity', { className: 'sub-agent-group__icon', size: 15 }), label, clock,
    createIcon('chevronRight', { className: 'sub-agent-group__chevron', size: 14 }));
  const body = document.createElement('div'); body.className = 'sub-agent-group__body'; body.setAttribute('role', 'group'); body.setAttribute('aria-label', 'Delegated agents');
  el.append(summary, body);
  const group: Group = { key, el, members: [], shown: false };
  el.addEventListener('toggle', () => { if (groups.get(key) === group) noteChoice(group); });
  groups.set(key, group);
  watchChatView();
  return group;
}

/** Runs that need the person now. A choice made before one of them did no longer counts. */
function attentionOf(members: readonly Entry[]): string[] {
  return members.filter(entry => needsPerson(stateLabel(entry.run))).map(entry => entry.run.runId);
}

/** Whatever moved the group away from what was painted was the reader. */
function noteChoice(group: Group): void {
  if (group.el.open === group.shown) return;
  group.shown = group.el.open;
  disclosure.set(group.key, { open: group.shown, attention: attentionOf(group.members) });
  if (disclosure.size > 512) disclosure.delete(disclosure.keys().next().value!);
}

/** Open while an agent needs the person; else the reader's choice; else Full shows unfinished work. */
function syncGroupOpen(group: Group): void {
  noteChoice(group);
  const attention = attentionOf(group.members);
  const choice = disclosure.get(group.key);
  const open = choice && attention.every(id => choice.attention.includes(id)) ? choice.open
    : attention.length > 0 || (getChatView() === 'full' && group.members.some(entry => entry.state !== 'done'));
  group.shown = open;
  if (group.el.open !== open) group.el.open = open;
}

function syncGroup(group: Group, live: boolean): void {
  const { el, members } = group;
  const states = members.map(entry => stateLabel(entry.run));
  const count = (test: (state: string) => boolean): number => states.filter(test).length;
  const approval = count(state => state === 'Needs approval'), answer = count(state => state === 'Needs your answer'), recovery = count(state => state === 'Needs recovery');
  const working = members.filter(entry => entry.state === 'running').length;
  const done = members.filter(entry => entry.state === 'done').length;
  const tally: Array<[string, string]> = [
    [approval ? `${approval} need${approval === 1 ? 's' : ''} approval` : '', 'warning'],
    [answer ? `${answer} need${answer === 1 ? 's' : ''} your answer` : '', 'warning'],
    [recovery ? `${recovery} need${recovery === 1 ? 's' : ''} recovery` : '', 'warning'],
    [count(state => state === 'Failed') ? `${count(state => state === 'Failed')} failed` : '', 'danger'],
    [working ? `${working} working` : '', 'accent'],
    [count(state => state.startsWith('Waiting')) ? `${count(state => state.startsWith('Waiting'))} waiting` : '', ''],
    [count(state => state.startsWith('Queued')) ? `${count(state => state.startsWith('Queued'))} queued` : '', ''],
    [count(state => state === 'Stopped') ? `${count(state => state === 'Stopped')} stopped` : '', ''],
    [done ? (done === members.length ? 'Done' : `${done} done`) : '', ''],
  ];
  const parts = tally.filter(([text]) => text);
  el.dataset.live = String(live);
  syncAgentMarkStack(el.querySelector<HTMLElement>('.agent-mark-stack')!, members.map(entry => agentModelId(entry.run)));
  const label = el.querySelector<HTMLElement>('.sub-agent-group__label')!;
  const text = JSON.stringify([members.length, parts]);
  if (label.dataset.tally !== text) {
    label.dataset.tally = text;
    const title = document.createElement('span'); title.className = 'sub-agent-group__title'; title.textContent = `${members.length} agents`;
    label.replaceChildren(title, ...parts.map(([words, tone]) => {
      const part = document.createElement('span'); part.className = 'sub-agent-group__count'; part.textContent = words;
      if (tone) part.dataset.tone = tone;
      return part;
    }).flatMap(part => [' ', part]));
  }
  syncGroupClock(group);
  syncGroupOpen(group);
}

/** From the first agent's start to now, or to the last one's end. */
function syncGroupClock(group: Group): void {
  const starts = group.members.map(({ run }) => Date.parse(run.startedAt ?? '')).filter(Number.isFinite);
  const ends = group.members.map(({ run }) => Date.parse(run.endedAt ?? ''));
  const live = group.members.some(entry => entry.state && LIVE_MARK_STATES.has(entry.state));
  const end = live ? Date.now() : Math.max(...ends.filter(Number.isFinite));
  const clock = group.el.querySelector<HTMLElement>('.sub-agent-group__clock')!;
  const text = starts.length && Number.isFinite(end) ? formatWorkDuration(Math.max(0, end - Math.min(...starts))) : '';
  if (clock.textContent !== text) clock.textContent = text;
}

/** One listener for every group; the view decides only how an untouched group starts. */
let watchedWindow: Window | undefined;
function watchChatView(): void {
  if (watchedWindow === window) return;
  watchedWindow = window;
  window.addEventListener(CHAT_VIEW_CHANGED, () => { for (const group of groups.values()) syncGroupOpen(group); });
}

function reconcile(area: HTMLElement, chatId: string): void {
  const anchorsById = new Map<string, HTMLElement>();
  const receipts = new Map<string, HTMLElement>();
  area.querySelectorAll<HTMLElement>('[data-spawned-run-id]').forEach(row => receipts.set(row.dataset.spawnedRunId!, row));
  area.querySelectorAll<HTMLElement>('[data-tool-call-id]').forEach(row => { if (!anchorsById.has(row.dataset.toolCallId!)) anchorsById.set(row.dataset.toolCallId!, row); });
  const anchorOrder = new Map([...area.querySelectorAll<HTMLElement>('.tool-call-msg, .tool-call-batch')].map((row, i) => [row, i]));
  const buckets = new Map<string, Entry[]>();
  for (const entry of entries.values()) {
    if (entry.chatId !== chatId) continue;
    const key = `${chatId}:${entry.run.parentTurnId || entry.run.runId}`;
    const members = buckets.get(key) ?? []; members.push(entry); buckets.set(key, members);
  }
  for (const [key, members] of buckets) {
    const anchors = members.map(entry => sourceAnchor(anchorsById, receipts, entry.run)).filter((anchor): anchor is HTMLElement => Boolean(anchor));
    // DOM order, not completion order, chooses the original delegation anchor.
    const anchor = anchors.sort((a, b) => (anchorOrder.get(a) ?? Infinity) - (anchorOrder.get(b) ?? Infinity))[0]
      ?? subAgentTurnAnchor(area, chatId, members[0]!.run);
    const live = members.some(entry => entry.state && LIVE_MARK_STATES.has(entry.state));
    if (members.length === 1) { groups.get(key)?.el.remove(); groups.delete(key); placeAfter(anchor, members[0]!.row, area, live); continue; }
    const group = groups.get(key) ?? buildGroup(key, members[0]!.run.parentTurnId ?? '');
    group.members = members;
    syncGroup(group, live);
    const body = group.el.querySelector<HTMLElement>('.sub-agent-group__body')!;
    let next = body.firstChild;
    for (const entry of members) { if (next !== entry.row) body.insertBefore(entry.row, next); next = entry.row.nextSibling; }
    placeAfter(anchor, group.el, area, live);
  }
}

export function upsertPersistentAgentActivity(run: ActivityRun, chatId: string, area: HTMLElement): HTMLElement | null {
  if (!run.childChatId || persistentAgentActivityOwner(run, chatId) !== chatId) return null;
  let entry = entries.get(run.runId);
  if (!entry) {
    const row = document.createElement('article'); row.className = 'sub-agent-card sub-agent-card--persistent'; row.dataset.runId = run.runId; row.dataset.childChatId = run.childChatId; row.dataset.chatId = chatId;
    entry = { run, row, key: '', chatId }; entries.set(run.runId, entry);
  }
  entry.run = run; fill(entry);
  if (batchDepth) pendingMounts.set(area, chatId); else reconcile(area, chatId);
  return entry.row;
}

export function refreshPersistentAgentActivity(chatId: string, area: HTMLElement): void {
  for (const entry of entries.values()) if (entry.chatId === chatId) fill(entry);
  reconcile(area, chatId);
}
