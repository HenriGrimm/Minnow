import { describeWorkspacePath } from '../state/workspace-folders';
import { normalizePlanPath } from '../chat/plans/plan-path';
import type { Chat } from '../types';
import { getChangeTotalsForMessages, getPerFileChangeSummary } from '../usage/code-change-ledger';
import { createIcon, type IconName } from './icon';
import { getSharedChatHost } from './shared-chat-host-state';
import { bindProjectFileDrag } from '../attachments/project-file-drag';
import { changeCheckoutRoot } from './change-branch-notice';
import { showFileLinkMenu } from './file-location-actions';

export interface TurnChangesOptions {
  /** Latest turn card: hosts the Commit and Create PR controls. */
  primary?: boolean;
}

/** Recorded changes for this turn, with review in the shared diff viewer. */
export function createTurnChanges(
  chat: Chat,
  start: number,
  end: number,
  options?: TurnChangesOptions,
): HTMLElement | null {
  const files = getPerFileChangeSummary(chat, start, end);
  if (!files.length) return null;
  const card = document.createElement('section');
  card.className = 'chat-turn-changes';
  card.setAttribute('aria-label', 'Changes made in this turn');
  if (options?.primary) card.dataset.turnChangesPrimary = 'true';

  const header = document.createElement('div');
  header.className = 'chat-turn-changes__header';
  const title = document.createElement('strong');
  const fileCount = new Set(files.map(file => file.path)).size;
  const verb = files.every(file => file.status === 'deleted') ? 'Deleted' : 'Edited';
  title.textContent = `${verb} ${fileCount} file${fileCount === 1 ? '' : 's'}`;
  const heading = document.createElement('div');
  heading.className = 'chat-turn-changes__heading';
  const summary = document.createElement('div');
  summary.className = 'chat-turn-changes__summary';
  const totals = document.createElement('div');
  totals.className = 'chat-turn-changes__counts';
  // The rows listed below, so temporary files and commit re-counts stay out.
  const { additions, deletions } = getChangeTotalsForMessages(chat.history, start, end);
  const added = document.createElement('span');
  added.className = 'chat-turn-changes__add';
  added.textContent = `+${additions}`;
  const removed = document.createElement('span');
  removed.className = 'chat-turn-changes__del';
  removed.textContent = `−${deletions}`;
  totals.append(added, removed);
  summary.append(title, totals);
  heading.append(summary);
  // Only recorded branches are named; older rows without one get no label at all.
  const branches = [...new Set(files.map(file => file.gitBranch || '').filter(Boolean))];
  for (const branch of branches) {
    const label = document.createElement('span');
    label.className = 'chat-turn-changes__branch';
    const name = branchName(branch);
    label.append(createIcon('gitBranch', { size: 13 }), document.createTextNode(name));
    label.title = `Changes made on ${name}`;
    heading.append(label);
  }
  header.append(heading);

  // Keep Commit after Create PR.
  let actions: HTMLElement | null = null;
  if (options?.primary) {
    actions = document.createElement('div');
    actions.id = 'codeChangeStripActions';
    actions.className = 'chat-turn-changes__actions';
    actions.hidden = true;

    const commit = document.createElement('button');
    commit.type = 'button';
    commit.id = 'btnCodeChangeCommit';
    commit.className = 'chat-turn-changes__action chat-turn-changes__action--primary';
    commit.append(createIcon('gitCommit', { size: 13 }), 'Commit');
    commit.title = 'Stage and commit files changed in this chat';
    commit.hidden = true;

    const pr = document.createElement('button');
    pr.type = 'button';
    pr.id = 'btnCodeChangeCreatePr';
    pr.className = 'chat-turn-changes__action';
    pr.append(createIcon('gitPullRequest', { size: 13 }), 'Create PR');
    pr.title = 'Push and open a pull request for this branch';
    pr.hidden = true;

    // Where the work stands once it left the working tree: committed, or its pull request.
    const ship = document.createElement('span');
    ship.id = 'codeChangeShipStatus';
    ship.className = 'chat-turn-changes__ship';
    ship.hidden = true;

    actions.append(ship, pr, commit);
  }

  const planPath = findTurnPlanPath(files.map((file) => file.path));

  // Header holds only git actions; a saved plan gets its own next-step bar.
  const controls = document.createElement('div');
  controls.className = 'chat-turn-changes__controls';
  if (actions) controls.append(actions);
  header.append(controls);
  card.append(header);
  if (planPath) card.dataset.turnChangesPlan = 'true';

  const rows: HTMLElement[] = [];
  for (const file of files) {
    const row = document.createElement('div');
    row.className = 'chat-turn-changes__file';
    row.hidden = rows.length >= 3;
    const path = document.createElement('button');
    path.type = 'button';
    path.className = 'chat-turn-changes__path';
    if (file.status !== 'deleted') bindProjectFileDrag(path, () => ({ path: file.path, root: changeCheckoutRoot(file, chat) }));
    const shown = describeWorkspacePath(file.path);
    const slash = shown.lastIndexOf('/');
    const dir = document.createElement('span');
    dir.className = 'chat-turn-changes__dir';
    dir.textContent = slash >= 0 ? shown.slice(0, slash + 1) : '';
    const base = document.createElement('span');
    base.className = 'chat-turn-changes__base';
    base.textContent = slash >= 0 ? shown.slice(slash + 1) : shown;
    path.append(dir, base);
    path.title = file.status === 'deleted' ? `Review deleted ${shown}` : `Open ${shown}`;
    const cwd = changeCheckoutRoot(file, chat);
    const canOpenLiveFile = async () => {
      if (file.status !== 'deleted') {
        if (!file.gitBranch) return true;
        const { gitBranches } = await import('../state/git-api');
        const current = await gitBranches(cwd);
        if (current.ok && current.current === file.gitBranch && file.gitBranch !== 'HEAD') return true;
      }
      const { reviewTurnChanges } = await import('./chat-turn-review');
      const result = await reviewTurnChanges(chat, start, end, file);
      if (!result.ok && !result.cancelled) throw new Error(result.error || 'Could not open review');
      return false;
    };
    const open = async () => {
      path.disabled = true;
      try {
        if (!await canOpenLiveFile()) return;
        const root = cwd.replace(/\\/g, '/').replace(/\/$/, '');
        const absolute = /^(?:[A-Za-z]:[\\/]|\/)/.test(file.path);
        const target = !absolute && root ? `${root}/${file.path}` : file.path;
        const { openFileInViewer } = await import('./file-viewer');
        await openFileInViewer(target, { workspaceRoot: cwd });
      } catch (error) {
        const { setStatus } = await import('./status');
        setStatus('err', error instanceof Error ? error.message : 'Could not open file');
      } finally { path.disabled = false; }
    };
    path.addEventListener('click', open);
    row.addEventListener('contextmenu', event => showFileLinkMenu(event, path, {
      path: file.path, workspaceRoot: cwd, open, deleted: file.status === 'deleted', beforeReveal: canOpenLiveFile,
    }));
    const counts = document.createElement('span');
    counts.className = 'chat-turn-changes__counts';
    counts.hidden = file.countsKnown === false;
    const add = document.createElement('span');
    add.className = 'chat-turn-changes__add';
    add.textContent = `+${file.additions}`;
    const del = document.createElement('span');
    del.className = 'chat-turn-changes__del';
    del.textContent = `−${file.deletions}`;
    counts.append(add, del);
    row.append(
      createIcon('fileText', { className: 'chat-turn-changes__file-icon', size: 13 }),
      path,
      counts,
      createIcon('chevronRight', { className: 'chat-turn-changes__file-chevron', size: 14 }),
    );
    if (branches.length > 1 && file.gitBranch) {
      const branch = document.createElement('span');
      branch.className = 'chat-turn-changes__branch';
      branch.textContent = branchName(file.gitBranch);
      row.insertBefore(branch, counts);
    }
    rows.push(row);
    card.append(row);
  }
  let showAll = false;
  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'chat-turn-changes__more';
  const syncMore = () => {
    rows.forEach((row, i) => { row.hidden = !showAll && i >= 3; });
    more.textContent = showAll ? 'Show fewer files' : `Show ${files.length - 3} more files`;
    more.setAttribute('aria-expanded', String(showAll));
  };
  if (files.length > 3) {
    syncMore();
    more.addEventListener('click', () => { showAll = !showAll; syncMore(); });
    card.append(more);
  }
  if (planPath) card.append(createPlanActions(chat, planPath));
  return card;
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
  const bar = document.createElement('div');
  bar.className = 'chat-turn-changes__plan-bar';
  const label = document.createElement('div');
  label.className = 'chat-turn-changes__plan-label';
  const name = document.createElement('span');
  name.className = 'chat-turn-changes__plan-name';
  const slash = planPath.replace(/\\/g, '/').lastIndexOf('/');
  name.textContent = slash >= 0 ? planPath.slice(slash + 1) : planPath;
  name.title = planPath;
  label.append(
    createIcon('fileText', { className: 'chat-turn-changes__plan-icon', size: 13 }),
    Object.assign(document.createElement('span'), { className: 'chat-turn-changes__plan-kicker', textContent: 'Plan ready' }),
    name,
  );
  const actions = document.createElement('div');
  actions.className = 'chat-turn-changes__plan-actions';
  bar.append(label, actions);
  const button = (text: string, icon: IconName | null, title: string, onClick: () => void) => {
    const el = document.createElement('button');
    el.type = 'button';
    el.className = 'chat-turn-changes__action';
    if (icon) el.append(createIcon(icon, { size: 13 }));
    el.append(text);
    el.title = title;
    el.addEventListener('click', onClick);
    actions.append(el);
    return el;
  };
  button('Open plan', null, `Open ${planPath}`, () => {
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
  const build = button('Build here', 'fileCode', 'Implement the saved plan in this chat', () => {
    void sendPlanText(`Implement the plan in \`${planPath}\`.`, 'Could not start building the plan');
  });
  build.classList.add('chat-turn-changes__action--primary');
  button('Run factory', 'boardView', 'Run the Factory skill on this plan in the current checkout', () => {
    void sendPlanText(planPath, 'Could not start the factory', 'factory');
  });
  return bar;
}

/** Primary turn-changes card in the active transcript, if any. */
export function findPrimaryTurnChangesCard(): HTMLElement | null {
  return document.querySelector<HTMLElement>('.chat-turn-changes[data-turn-changes-primary]');
}
