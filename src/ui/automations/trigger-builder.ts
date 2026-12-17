/**
 * "When something happens": the event half of the custom automation builder
 * (#1472). Pick a source, the events that count, and optional filters; the
 * sentence under it reads the trigger back the way the hub will show it.
 */

import {
  DEFAULT_TRIGGER_POLL,
  TRIGGER_POLL_INTERVALS,
  TRIGGER_SOURCES,
  defaultTrigger,
  describeTrigger,
  getTriggerSource,
  normalizeTrigger,
  type AutomationTrigger,
  type TriggerFilter,
} from '../../lib/automation-triggers.mjs';
import { detectGithubRepository } from '../../scheduler/client';
import { el, enter, icon, toggleSwitch } from './dom';

export interface TriggerBuilder {
  root: HTMLElement;
  /** The validated trigger, or why it is not ready yet. */
  read(): { ok: true; trigger: AutomationTrigger } | { ok: false; error: string };
  /** The workspace changed: detect its GitHub repository again. */
  workspaceChanged(): void;
}

interface Options {
  initial?: AutomationTrigger | null;
  workspacePath: () => string;
  onChange: () => void;
  isDisposed: () => boolean;
}

let seq = 0;
const nextId = (prefix: string) => `${prefix}-${++seq}`;

type Draft = Partial<AutomationTrigger> & { source: AutomationTrigger['source'] };

export function createTriggerBuilder(options: Options): TriggerBuilder {
  const root = el('div', 'auto-trigger');
  // One draft per source, so switching sources and back keeps what was typed.
  const drafts = new Map<string, Draft>();
  let current: Draft = options.initial ? { ...defaultTrigger(options.initial.source), ...options.initial } : defaultTrigger('pull_request');
  drafts.set(current.source, current);
  let detectedRepository = '';

  const sources = el('div', 'auto-options auto-trigger__sources');
  sources.setAttribute('role', 'radiogroup');
  sources.setAttribute('aria-label', 'What to watch');
  const sourceButtons = TRIGGER_SOURCES.map((source) => {
    const b = el('button', 'auto-option auto-trigger__source');
    b.type = 'button';
    b.setAttribute('role', 'radio');
    const text = el('span');
    const title = el('b');
    title.append(icon(source.icon, 13), el('span', undefined, source.label));
    text.append(title, el('span', 'auto-option__detail', source.summary));
    b.append(el('span', 'auto-option__radio'), text);
    b.addEventListener('click', () => {
      if (current.source === source.id) return;
      const previousRepository = current.repository;
      current = drafts.get(source.id) ?? defaultTrigger(source.id);
      drafts.set(source.id, current);
      // GitHub sources share the repository the person already chose.
      if (source.github && !current.repository) current.repository = previousRepository || detectedRepository || undefined;
      paintFields();
      changed();
    });
    sources.append(b);
    return { b, id: source.id };
  });

  const fields = el('div', 'auto-trigger__fields');
  const parsed = el('div', 'auto-parsed');
  parsed.setAttribute('aria-live', 'polite');
  root.append(sources, fields, parsed,
    el('p', 'auto-field__help', 'Minnow checks while it is open. Each matching event starts one run; events from before you turn it on are not replayed.'));

  function changed(): void {
    paintSources();
    paintSentence();
    options.onChange();
  }

  function paintSources(): void {
    for (const { b, id } of sourceButtons) {
      const on = id === current.source;
      b.setAttribute('aria-checked', String(on));
      b.classList.toggle('is-on', on);
    }
  }

  function read(): ReturnType<TriggerBuilder['read']> {
    try { return { ok: true, trigger: normalizeTrigger(current) }; }
    catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
  }

  function paintSentence(): void {
    const result = read();
    parsed.className = 'auto-parsed';
    if (result.ok) {
      parsed.classList.add('is-ok');
      parsed.replaceChildren(icon('check', 13), el('b', undefined, describeTrigger(result.trigger)),
        el('span', 'auto-spacer'), el('span', 'auto-muted', `checks every ${result.trigger.every}`));
    } else {
      parsed.classList.add('is-error');
      parsed.replaceChildren(icon('warning', 13), el('span', undefined, result.error));
    }
  }

  function textField(label: string, key: 'repository' | 'branch' | 'author' | 'workflow', placeholder: string, help?: string): HTMLElement {
    const wrap = el('div', 'auto-trigger__field');
    const lab = el('label', 'auto-field__sublabel', label);
    const input = el('input', 'auto-input auto-input--text');
    input.id = nextId(`trigger-${key}`);
    lab.htmlFor = input.id;
    input.placeholder = placeholder;
    input.value = String(current[key] ?? '');
    input.addEventListener('input', () => { current[key] = input.value.trim() || undefined; changed(); });
    wrap.append(lab, input);
    if (help) wrap.append(el('p', 'auto-field__help', help));
    return wrap;
  }

  function listField(label: string, key: 'labels' | 'paths', placeholder: string, help?: string): HTMLElement {
    const wrap = el('div', 'auto-trigger__field');
    const lab = el('label', 'auto-field__sublabel', label);
    const input = el('input', 'auto-input auto-input--text');
    input.id = nextId(`trigger-${key}`);
    lab.htmlFor = input.id;
    input.placeholder = placeholder;
    input.value = (current[key] ?? []).join(', ');
    input.addEventListener('input', () => {
      const list = input.value.split(',').map((item) => item.trim()).filter(Boolean);
      current[key] = list.length ? list : undefined;
      changed();
    });
    wrap.append(lab, input);
    if (help) wrap.append(el('p', 'auto-field__help', help));
    return wrap;
  }

  function toggleField(title: string, help: string, key: 'remote' | 'includeDrafts'): HTMLElement {
    const row = el('div', 'auto-toggle');
    const text = el('div', 'auto-toggle__text');
    text.append(el('div', 'auto-toggle__title', title), el('p', 'auto-field__help', help));
    row.append(text, toggleSwitch(title, key === 'remote' ? current.remote !== false : current.includeDrafts === true, (on) => {
      current[key] = on;
      changed();
    }));
    return row;
  }

  function paintFields(): void {
    const source = getTriggerSource(current.source)!;
    const has = (filter: TriggerFilter) => source.filters.includes(filter);
    const nodes: HTMLElement[] = [];
    if (source.github) {
      nodes.push(textField('Repository', 'repository', 'owner/repository', 'Uses your gh login. Filled in from the workspace’s origin when it is on GitHub.'));
    }

    const actionsWrap = el('div', 'auto-trigger__field');
    actionsWrap.append(el('div', 'auto-field__sublabel', source.id === 'commit' ? 'Event' : 'Start a run when it is'));
    const chips = el('div', 'auto-checks');
    chips.setAttribute('role', 'group');
    chips.setAttribute('aria-label', 'Events that start a run');
    for (const action of source.actions) {
      const c = el('button', 'auto-check');
      c.type = 'button';
      const box = el('span', 'auto-check__box');
      box.append(icon('check', 10));
      c.append(box, el('span', undefined, action.label));
      const paint = () => {
        const on = (current.actions ?? []).includes(action.id);
        c.setAttribute('aria-pressed', String(on));
        c.classList.toggle('is-on', on);
      };
      c.addEventListener('click', () => {
        const set = new Set(current.actions ?? []);
        if (set.has(action.id)) set.delete(action.id); else set.add(action.id);
        current.actions = source.actions.map((a) => a.id).filter((id) => set.has(id));
        // "Labeled" changes what the labels field means, so its wording follows.
        if (action.id === 'labeled') { paintFields(); changed(); return; }
        paint();
        changed();
      });
      paint();
      chips.append(c);
    }
    actionsWrap.append(chips);
    if (source.actions.length > 1) nodes.push(actionsWrap);

    const filters = el('div', 'auto-trigger__grid');
    if (has('branch')) {
      filters.append(source.id === 'pull_request'
        ? textField('Into branch', 'branch', 'any branch')
        : textField('Branch', 'branch', 'main'));
    }
    if (has('labels')) filters.append(listField(current.actions?.includes('labeled') ? 'Labels that start a run' : 'Only with labels', 'labels', 'any labels', 'Comma separated. Any one of them matches.'));
    if (has('author')) filters.append(textField('Only by', 'author', 'anyone'));
    if (has('paths')) filters.append(listField('Only when these change', 'paths', 'any files', 'Folders or files, comma separated.'));
    if (has('workflow')) filters.append(textField('Workflow', 'workflow', 'any workflow'));
    if (filters.childElementCount) nodes.push(filters);
    if (source.id === 'commit') nodes.push(toggleField('Watch origin', 'Fetches the branch from origin first, so pushes from anyone count. Off: only commits made in this checkout.', 'remote'));
    if (has('includeDrafts')) nodes.push(toggleField('Include drafts', 'Off: a draft starts a run once it is marked ready.', 'includeDrafts'));

    const every = el('div', 'auto-trigger__field');
    every.append(el('div', 'auto-field__sublabel', 'Check every'));
    const seg = el('div', 'auto-seg auto-seg--mono');
    seg.setAttribute('role', 'radiogroup');
    seg.setAttribute('aria-label', 'Check every');
    for (const value of TRIGGER_POLL_INTERVALS) {
      const b = el('button', undefined, value);
      b.type = 'button';
      b.setAttribute('role', 'radio');
      const paint = () => b.setAttribute('aria-checked', String((current.every ?? DEFAULT_TRIGGER_POLL) === value));
      b.addEventListener('click', () => {
        current.every = value;
        for (const other of seg.children) (other as HTMLElement).setAttribute('aria-checked', String(other === b));
        changed();
      });
      paint();
      seg.append(b);
    }
    every.append(seg);
    nodes.push(every);

    fields.replaceChildren(...nodes);
    enter(fields);
  }

  async function detect(): Promise<void> {
    const path = options.workspacePath();
    if (!path) return;
    try {
      const result = await detectGithubRepository(path);
      if (options.isDisposed() || !result.repository) return;
      detectedRepository = result.repository;
      if (getTriggerSource(current.source)?.github && !current.repository) {
        current.repository = result.repository;
        paintFields();
        changed();
      }
    } catch { /* The field stays empty and says what it needs. */ }
  }

  paintFields();
  paintSources();
  paintSentence();
  void detect();

  return {
    root,
    read,
    workspaceChanged() {
      detectedRepository = '';
      void detect();
    },
  };
}
