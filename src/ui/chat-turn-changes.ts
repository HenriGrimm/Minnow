import { describeWorkspacePath } from '../state/workspace-folders';
import { normalizePlanPath } from '../chat/plans/plan-path';
import type { Chat } from '../types';
import { getChangeTotalsForMessages, getPerFileChangeSummary, type FileChangeSummary } from '../usage/code-change-ledger';
import { createIcon } from './icon';
import { fileChangesView } from './tool-call-detail';
import { getChatView } from '../appearance/chat-view';
import { getSharedChatHost } from './shared-chat-host-state';
import { bindProjectFileDrag } from '../attachments/project-file-drag';
import { changeCheckoutRoot } from './change-branch-notice';
import { showFileLinkMenu } from './file-location-actions';

export interface TurnChangesOptions {
  /** The latest finished turn hosts the buttons: Commit and Create PR, and a saved plan's next steps. */
  primary?: boolean;
}

/** What the reader opened, kept while the transcript is rebuilt. */
interface CardState { open?: boolean; files: Set<string>; all: boolean }
const cardStates = new Map<string, CardState>();

function cardState(key: string): CardState {
  let state = cardStates.get(key);
  if (!state) {
    state = { files: new Set(), all: false };
    cardStates.set(key, state);
    if (cardStates.size > 256) cardStates.delete(cardStates.keys().next().value!);
  }
  return state;
}

function span(className: string, text = ''): HTMLSpanElement {
  const el = document.createElement('span');
  el.className = className;
  el.textContent = text;
  return el;
}

function chevron(): SVGElement | HTMLElement {
  return createIcon('chevronRight', { className: 'chat-turn-changes__chevron', size: 14 });
}

/** "+14" and "−2". A zero says nothing, so it is left empty. */
function countSpans(additions: number, deletions: number): [HTMLElement, HTMLElement] {
  return [span('chat-turn-changes__add', additions ? `+${additions}` : ''), span('chat-turn-changes__del', deletions ? `−${deletions}` : '')];
}

function splitPath(path: string): { shown: string; base: string; dir: string } {
  const shown = describeWorkspacePath(path);
  const slash = shown.lastIndexOf('/');
  return { shown, base: slash >= 0 ? shown.slice(slash + 1) : shown, dir: slash >= 0 ? shown.slice(0, slash) : '' };
}

/** Recorded changes for this turn: one line that opens to its files, and each file to its diff. */
export function createTurnChanges(
  chat: Chat,
  start: number,
  end: number,
  options?: TurnChangesOptions,
): HTMLElement | null {
  const files = getPerFileChangeSummary(chat, start, end);
  if (!files.length) return null;
  const full = getChatView() === 'full';
  const state = cardState(`${chat.id}:${start}:${full}`);
  const single = files.length === 1 ? files[0]! : null;
  const planPath = findTurnPlanPath(files.map((file) => file.path));
  const card = document.createElement('section');
  card.className = 'chat-turn-changes';
  card.setAttribute('aria-label', 'Changes made in this turn');
  if (options?.primary) card.dataset.turnChangesPrimary = 'true';

  const header = document.createElement('div');
  header.className = 'chat-turn-changes__header';
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'chat-turn-changes__toggle';
  const title = document.createElement('strong');
  const fileCount = new Set(files.map(file => file.path)).size;
  const verb = files.every(file => file.status === 'deleted') ? 'Deleted' : 'Edited';
  title.textContent = single ? (planPath ? 'Plan ready' : verb) : `${verb} ${fileCount} file${fileCount === 1 ? '' : 's'}`;
  toggle.append(chevron(), title);
  const names = span('chat-turn-changes__names');
  const extra = span('chat-turn-changes__extra');
  if (single) {
    const { shown, base } = splitPath(single.path);
    names.append(span('chat-turn-changes__base', base));
    names.title = shown;
  } else {
    const bases = [...new Set(files.map(file => splitPath(file.path).base))];
    names.textContent = bases.slice(0, 3).join(', ');
    if (bases.length > 3) extra.textContent = `and ${bases.length - 3} more`;
  }
  // The rows listed below, so temporary files and commit re-counts stay out.
  const { additions, deletions } = getChangeTotalsForMessages(chat.history, start, end);
  const totals = span('chat-turn-changes__counts');
  totals.append(...countSpans(additions, deletions));
  toggle.append(names, extra, totals);
  const branches = [...new Set(files.map(file => file.gitBranch || '').filter(Boolean))];
  // Named only when the work is somewhere other than where the chat is now.
  if (branches.length === 1) toggle.append(branchLabel(branches[0]!, chat, changeCheckoutRoot(files.find(file => file.gitBranch)!, chat)));
  header.append(toggle);

  const controls = document.createElement('div');
  controls.className = 'chat-turn-changes__controls';
  if (options?.primary) controls.append(createGitActions());
  header.append(controls);
  if (planPath && options?.primary !== false) {
    card.dataset.turnChangesPlan = 'true';
    header.append(createPlanActions(chat, planPath));
  }
  card.append(header);

  const body = document.createElement('div');
  body.className = single ? 'chat-turn-changes__body chat-turn-changes__body--diff' : 'chat-turn-changes__body';
  const context: FileContext = { chat, start, end, state };
  const paint = () => {
    const open = state.open ?? (full && !single);
    toggle.setAttribute('aria-expanded', String(open));
    // One name is the title; more of them are listed below once open.
    names.hidden = open && !single;
    extra.hidden = names.hidden || !extra.textContent;
    body.hidden = !open;
    if (open && !body.childElementCount) {
      if (single) body.append(createFileDiff(single, context));
      else fillFileRows(body, files, context, full ? 5 : 4, branches.length > 1);
    }
  };
  toggle.addEventListener('click', () => { state.open = toggle.getAttribute('aria-expanded') !== 'true'; paint(); });
  if (single) bindFile(toggle, toggle, single, context);
  paint();
  card.append(body);
  return card;
}

/** Commit, Create PR and where committed work went; code-change-strip-actions.ts paints them. */
function createGitActions(): HTMLElement {
  const actions = document.createElement('div');
  actions.id = 'codeChangeStripActions';
  actions.className = 'chat-turn-changes__actions';
  actions.hidden = true;

  const commit = document.createElement('button');
  commit.type = 'button';
  commit.id = 'btnCodeChangeCommit';
  commit.className = 'chat-turn-changes__action chat-turn-changes__action--primary';
  commit.append('Commit');
  commit.title = 'Stage and commit files changed in this chat';
  commit.hidden = true;

  const pr = document.createElement('button');
  pr.type = 'button';
  pr.id = 'btnCodeChangeCreatePr';
  pr.className = 'chat-turn-changes__action';
  pr.append('Create PR');
  pr.title = 'Push and open a pull request for this branch';
  pr.hidden = true;

  // Where the work stands once it left the working tree: committed, or its pull request.
  const ship = span('chat-turn-changes__ship');
  ship.id = 'codeChangeShipStatus';
  ship.hidden = true;

  // Keep Commit after Create PR.
  actions.append(ship, pr, commit);
  return actions;
}

interface FileContext { chat: Chat; start: number; end: number; state: CardState }

function fillFileRows(body: HTMLElement, files: readonly FileChangeSummary[], context: FileContext, limit: number, showBranches: boolean): void {
  const rows = files.map((file) => createFileRow(file, context, showBranches));
  body.append(...rows);
  // "Show 1 more file" takes the line that file would.
  if (files.length <= limit + 1) return;
  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'chat-turn-changes__more';
  const sync = () => {
    rows.forEach((row, i) => { row.hidden = !context.state.all && i >= limit; });
    more.textContent = context.state.all ? 'Show fewer files' : `Show ${files.length - limit} more files`;
    more.setAttribute('aria-expanded', String(context.state.all));
  };
  more.addEventListener('click', () => { context.state.all = !context.state.all; sync(); });
  sync();
  body.append(more);
}

function createFileRow(file: FileChangeSummary, context: FileContext, showBranch: boolean): HTMLElement {
  const { state } = context;
  const key = `${file.gitBranch ?? ''}:${file.path}`;
  const { shown, base, dir } = splitPath(file.path);
  const row = document.createElement('div');
  row.className = 'chat-turn-changes__file';
  const path = document.createElement('button');
  path.type = 'button';
  path.className = 'chat-turn-changes__path';
  path.title = shown;
  const name = span('chat-turn-changes__base', base);
  path.append(chevron(), name, span('chat-turn-changes__dir', dir));
  if (file.status === 'deleted') name.classList.add('chat-turn-changes__base--deleted');
  if (file.status) path.append(span('chat-turn-changes__tag', file.status === 'deleted' ? 'Deleted' : 'New'));
  if (showBranch && file.gitBranch) path.append(span('chat-turn-changes__branch', branchName(file.gitBranch)));
  if (file.countsKnown !== false) path.append(...countSpans(file.additions, file.deletions));
  let diff: HTMLElement | undefined;
  const paint = () => {
    const open = state.files.has(key);
    path.setAttribute('aria-expanded', String(open));
    if (open && !diff) row.append(diff = createFileDiff(file, context));
    if (diff) diff.hidden = !open;
  };
  path.addEventListener('click', () => {
    if (!state.files.delete(key)) state.files.add(key);
    paint();
  });
  bindFile(row, path, file, context);
  paint();
  row.append(path);
  if (diff) row.append(diff);
  return row;
}

/** The file's recorded edits, and the way to the file itself. */
function createFileDiff(file: FileChangeSummary, context: FileContext): HTMLElement {
  const root = document.createElement('div');
  root.className = 'chat-turn-changes__diff';
  root.append(fileChangesView(file.diffChunks) ?? span('chat-turn-changes__no-diff', 'The changed lines were not recorded.'));
  const open = document.createElement('button');
  open.type = 'button';
  open.className = 'chat-turn-changes__open';
  open.textContent = file.status === 'deleted' ? 'Review deleted file' : 'Open file';
  open.addEventListener('click', () => {
    open.disabled = true;
    void openChangedFile(file, context).finally(() => { open.disabled = false; });
  });
  root.append(open);
  return root;
}

/** The file's own menu and drag, on its row or on the title of a one-file card. */
function bindFile(area: HTMLElement, handle: HTMLElement, file: FileChangeSummary, context: FileContext): void {
  const cwd = changeCheckoutRoot(file, context.chat);
  if (file.status !== 'deleted') bindProjectFileDrag(handle, () => ({ path: file.path, root: cwd }));
  area.addEventListener('contextmenu', event => showFileLinkMenu(event, handle, {
    path: file.path, workspaceRoot: cwd, open: () => openChangedFile(file, context), deleted: file.status === 'deleted',
    beforeReveal: () => canOpenLiveFile(file, context),
  }));
}

/** False once the saved diff was opened instead, because the file is gone or on another branch. */
async function canOpenLiveFile(file: FileChangeSummary, { chat, start, end }: FileContext): Promise<boolean> {
  if (file.status !== 'deleted') {
    if (!file.gitBranch) return true;
    const { gitBranches } = await import('../state/git-api');
    const current = await gitBranches(changeCheckoutRoot(file, chat));
    if (current.ok && current.current === file.gitBranch && file.gitBranch !== 'HEAD') return true;
  }
  const { reviewTurnChanges } = await import('./chat-turn-review');
  const result = await reviewTurnChanges(chat, start, end, file);
  if (!result.ok && !result.cancelled) throw new Error(result.error || 'Could not open review');
  return false;
}

async function openChangedFile(file: FileChangeSummary, context: FileContext): Promise<void> {
  try {
    if (!await canOpenLiveFile(file, context)) return;
    const cwd = changeCheckoutRoot(file, context.chat);
    const root = cwd.replace(/\\/g, '/').replace(/\/$/, '');
    const absolute = /^(?:[A-Za-z]:[\\/]|\/)/.test(file.path);
    const target = !absolute && root ? `${root}/${file.path}` : file.path;
    const { openFileInViewer } = await import('./file-viewer');
    await openFileInViewer(target, { workspaceRoot: cwd });
  } catch (error) {
    const { setStatus } = await import('./status');
    setStatus('err', error instanceof Error ? error.message : 'Could not open file');
  }
}

/** code-change-strip-actions.ts corrects `hidden` once the checkout's live branch is read. */
function branchLabel(branch: string, chat: Chat, cwd: string): HTMLElement {
  const label = span('chat-turn-changes__branch');
  const name = branchName(branch);
  label.append(createIcon('gitBranch', { size: 12 }), span('chat-turn-changes__branch-name', name));
  label.title = `Changes made on ${name}`;
  label.dataset.branch = branch;
  label.dataset.checkout = cwd;
  label.hidden = branch === chat.gitBranch;
  return label;
}

function branchName(branch: string): string {
  return branch === 'HEAD' ? 'Detached HEAD' : branch;
}

/** A saved plan remains actionable after its skill has been unpinned. */
export function findTurnPlanPath(paths: string[]): string | undefined {
  for (const path of paths) {
    const relative = path.replace(/\\/g, '/');
    if (relative.startsWith('/') || relative.includes(':') || relative.split('/').some(part => !part || part === '.' || part === '..')) continue;
    const match = /^(?:.+\/)?(?:documentation|docs)\/plans\/(.+)$/i.exec(relative);
    if (match && normalizePlanPath('documentation/plans/' + match[1])) return relative;
  }
  return undefined;
}

function createPlanActions(chat: Chat, planPath: string): HTMLElement {
  const actions = document.createElement('div');
  actions.className = 'chat-turn-changes__plan-actions';
  const button = (text: string, title: string, onClick: () => void) => {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'chat-turn-changes__action';
    el.textContent = text;
    el.title = title;
    el.addEventListener('click', onClick);
    actions.append(el);
    return el;
  };
  button('Open plan', `Open ${planPath}`, () => {
    const host = getSharedChatHost(chat.id);
    if (host?.openPlan && host.transcript.contains(actions)) { host.openPlan(planPath); return; }
    void import('./file-viewer').then((m) => m.openFileInViewer(planPath));
  });
  const sendPlanText = async (text: string, failure: string, requiredSkillId?: string): Promise<void> => {
    const [{ sendProgrammaticChatText }, { scheduleSaveSessions, touchChat }, { setStatus }] = await Promise.all([
      import('../chat/messaging'), import('../state/sessions'), import('./status'),
    ]);
    if (!requiredSkillId && chat.pinnedSkill?.id === 'plan') {
      delete chat.pinnedSkill;
      touchChat(chat);
      scheduleSaveSessions();
    }
    try {
      // A new checkout may exclude a plan the user just saved. Carry its text with either action.
      let ephemeralContext: string | undefined;
      if ((chat.worktreeEnabled || chat.worktreeSetupRequired) && !chat.worktreeRoot) {
        const { readWorkspaceTextFile } = await import('../attachments/workspace-text-read');
        const plan = await readWorkspaceTextFile(planPath, chat.workspacePath, Date.now());
        ephemeralContext = 'Saved plan at ' + planPath + '\n\n' + plan;
      }
      await sendProgrammaticChatText(chat, text, { clearComposerOnSend: false, requiredSkillId, ephemeralContext });
    } catch (error) {
      setStatus('err', error instanceof Error ? error.message : failure);
    }
  };
  button('Run factory', 'Run the Factory skill on this plan in the current checkout', () => {
    void sendPlanText(planPath, 'Could not start the factory', 'factory');
  });
  const build = button('Build here', 'Implement the saved plan in this chat', () => {
    void sendPlanText(`Implement the plan in \`${planPath}\`.`, 'Could not start building the plan');
  });
  build.classList.add('chat-turn-changes__action--primary');
  return actions;
}

/** Primary turn-changes card in the active transcript, if any. */
export function findPrimaryTurnChangesCard(): HTMLElement | null {
  return document.querySelector<HTMLElement>('.chat-turn-changes[data-turn-changes-primary]');
}
