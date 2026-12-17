/**
 * The Code sidebar's Automations group: one row per automation that ran in
 * this workspace, collapsed by default. Run chats themselves never list in
 * Code; a row opens the automation in the Automations hub at its latest run.
 * The group can be hidden from its header menu and shown again from the
 * Automations hub (fix plan workstream 1, option B).
 */
import type { Chat } from '../types';
import { getChatLastMessageAt } from '../state/session-workspace-scope';
import { workspacePathsEqual } from '../lib/normalize-workspace-path';
import { createIcon } from './icon';

export interface AutomationSidebarRow {
  jobId: string;
  label: string;
  latestRunId: string;
  at: number;
  unread: number;
}

const PREFS_KEY = 'minnow.sidebar.automations.v1';
interface Prefs { collapsed: boolean; hidden: boolean }

export function readAutomationsGroupPrefs(): Prefs {
  try {
    const raw = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}') as Partial<Prefs>;
    return { collapsed: raw.collapsed !== false, hidden: raw.hidden === true };
  } catch {
    return { collapsed: true, hidden: false };
  }
}

export function writeAutomationsGroupPrefs(patch: Partial<Prefs>): void {
  const next = { ...readAutomationsGroupPrefs(), ...patch };
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(next)); } catch { /* Storage-less windows keep the defaults. */ }
}

/** One row per automation whose runs belong to this workspace, newest first. */
export function automationSidebarRows(chats: readonly Chat[], workspacePath: string): AutomationSidebarRow[] {
  const rows = new Map<string, AutomationSidebarRow>();
  for (const chat of chats) {
    const ref = chat.automation;
    if (!ref) continue;
    if (!workspacePath || !chat.workspacePath || !workspacePathsEqual(chat.workspacePath, workspacePath)) continue;
    const at = getChatLastMessageAt(chat);
    const row = rows.get(ref.jobId);
    const unread = chat.unread ? 1 : 0;
    if (!row) {
      rows.set(ref.jobId, { jobId: ref.jobId, label: chat.name || 'Automation', latestRunId: ref.runId, at, unread });
      continue;
    }
    row.unread += unread;
    if (at > row.at) {
      row.at = at;
      row.latestRunId = ref.runId;
      if (chat.name) row.label = chat.name;
    }
  }
  return [...rows.values()].sort((a, b) => b.at - a.at);
}

export interface AutomationsGroupHooks {
  open: (jobId: string, runId: string) => void;
  rerender: () => void;
}

const builtSignatures = new WeakMap<HTMLElement, string>();

/** The group, reused across renders; hidden when there is nothing to show or the person hid it. */
export function takeAutomationsGroup(list: HTMLElement, rows: readonly AutomationSidebarRow[], hooks: AutomationsGroupHooks): HTMLElement {
  let section = list.querySelector<HTMLElement>(':scope > #sidebarAutomations');
  if (!section) {
    section = document.createElement('section');
    section.id = 'sidebarAutomations';
    section.className = 'sidebar-automations';
    section.setAttribute('aria-label', 'Automations');
  }
  const prefs = readAutomationsGroupPrefs();
  const hidden = prefs.hidden || rows.length === 0;
  if (section.hidden !== hidden) section.hidden = hidden;
  // The sidebar repaints several times a second while chats run; rebuild only when the group changed.
  const signature = hidden ? '' : JSON.stringify([prefs, rows]);
  if (builtSignatures.get(section) === signature) return section;
  builtSignatures.set(section, signature);
  if (hidden) { section.replaceChildren(); return section; }

  const head = document.createElement('div');
  head.className = 'sidebar-automations__head';
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'sidebar-automations__toggle';
  toggle.setAttribute('aria-expanded', String(!prefs.collapsed));
  toggle.setAttribute('aria-controls', 'sidebarAutomationsRows');
  const unread = rows.reduce((sum, row) => sum + row.unread, 0);
  const title = document.createElement('span');
  title.className = 'sidebar-automations__title';
  title.textContent = 'Automations';
  const count = document.createElement('span');
  count.className = 'sidebar-automations__count';
  count.textContent = String(rows.length);
  toggle.append(createIcon('automations', { size: 13 }), title, count);
  if (unread && prefs.collapsed) {
    const dot = document.createElement('span');
    dot.className = 'sidebar-automations__dot';
    dot.setAttribute('aria-label', `${unread} new ${unread === 1 ? 'run' : 'runs'}`);
    toggle.append(dot);
  }
  toggle.addEventListener('click', () => {
    writeAutomationsGroupPrefs({ collapsed: !readAutomationsGroupPrefs().collapsed });
    hooks.rerender();
    queueMicrotask(() => document.querySelector<HTMLElement>('#sidebarAutomations .sidebar-automations__toggle')?.focus({ preventScroll: true }));
  });
  const hide = document.createElement('button');
  hide.type = 'button';
  hide.className = 'sidebar-automations__hide';
  hide.title = 'Hide Automations from the sidebar. Show it again from the Automations hub.';
  hide.setAttribute('aria-label', 'Hide Automations from the sidebar');
  hide.append(createIcon('close', { size: 12 }));
  hide.addEventListener('click', () => {
    writeAutomationsGroupPrefs({ hidden: true });
    hooks.rerender();
  });
  head.append(toggle, hide);

  const body = document.createElement('ul');
  body.id = 'sidebarAutomationsRows';
  body.className = 'sidebar-automations__rows';
  body.hidden = prefs.collapsed;
  for (const row of rows) {
    const item = document.createElement('li');
    const open = document.createElement('button');
    open.type = 'button';
    open.className = 'sidebar-automations__row';
    open.dataset.jobId = row.jobId;
    open.title = `Open ${row.label} in Automations`;
    const name = document.createElement('span');
    name.className = 'sidebar-automations__name';
    name.textContent = row.label;
    open.append(name);
    if (row.unread) {
      const dot = document.createElement('span');
      dot.className = 'sidebar-automations__dot';
      dot.setAttribute('aria-label', 'New run');
      open.append(dot);
    }
    open.addEventListener('click', () => hooks.open(row.jobId, row.latestRunId));
    item.append(open);
    body.append(item);
  }
  section.replaceChildren(head, body);
  return section;
}
