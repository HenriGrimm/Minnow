/**
 * "Run on": start a new chat on another computer instead. The typed text goes
 * along as a draft; the project there is the clone of the same repository.
 */

import { cloneProjectOn, getComputers, readRepository, subscribeComputers, type Computer } from '../../api/computers.ts';
import { clearComposerAfterSend } from '../composer-draft.ts';
import { getActiveChat } from '../../state/sessions.ts';
import { getWorkspacePath } from '../../state/workspace.ts';
import { getPendingAttachments } from '../../attachments/store.ts';
import { appChoice, appConfirm } from '../app-dialog.ts';
import { openContextMenu, type MenuItem } from '../context-menu.ts';
import { createIcon } from '../icon.ts';
import { observeModeSelectorComposerSibling } from '../mode-selector.ts';
import { showToast } from '../toast.ts';
import { openAddComputer } from './add-computer.ts';
import { openComputer } from './open-computer.ts';

let button: HTMLButtonElement | null = null;
let wrap: HTMLDivElement | null = null;
let starting = false;

function isUnstarted(): boolean {
  const chat = getActiveChat();
  return !chat.agentConversation && !chat.lead && !(chat.messageCount ?? 0) && !chat.history?.length;
}

/** The project to use there, or null when the person decided not to. `undefined` path means none is chosen. */
async function chooseProject(computer: Computer, workspace: string): Promise<{ path?: string } | null> {
  const { remote } = await readRepository(workspace);
  const match = remote ? computer.projects.find(project => project.remote === remote) : undefined;
  if (match) return { path: match.path };
  if (remote) {
    const choice = await appChoice({
      title: `Clone this project on ${computer.name}?`,
      message: `${computer.name} has not opened this project. Minnow can clone it there with that computer’s Git access. Commits you have not pushed stay here.`,
      buttons: [{ id: 'cancel', label: 'Cancel' }, { id: 'open', label: 'Choose a project there' }, { id: 'clone', label: 'Clone it', primary: true }],
      cancelId: 'cancel', defaultFocusId: 'clone',
    });
    if (choice.id === 'open') return {};
    if (choice.id !== 'clone') return null;
    showToast(`Cloning on ${computer.name}…`);
    return { path: (await cloneProjectOn(computer.id, workspace)).project.path };
  }
  const open = await appConfirm(`This project has no Git remote, so Minnow cannot find it on ${computer.name}. You can choose a project there yourself.`, {
    title: `Start on ${computer.name}?`, confirmLabel: 'Choose a project there',
  });
  return open ? {} : null;
}

async function startOn(computer: Computer): Promise<void> {
  if (starting) return;
  const chat = getActiveChat();
  const input = document.getElementById('msgInput') as HTMLTextAreaElement | null;
  const draft = input?.value.trim() ?? '';
  if (getPendingAttachments().length && !await appConfirm('Attached files stay on this computer. Only your text goes along.', { title: `Start on ${computer.name}?`, confirmLabel: 'Continue' })) return;
  starting = true;
  syncRunOn();
  try {
    const project = await chooseProject(computer, chat.workspacePath?.trim() || getWorkspacePath());
    if (!project) return;
    const opened = await openComputer(computer.id, { workspace: project.path, draft });
    // Without a project the text cannot be placed for the person, so it also stays here.
    if (opened && project.path && draft && getActiveChat().id === chat.id && input?.value.trim() === draft) clearComposerAfterSend(chat, input);
  } catch (error) {
    showToast(error instanceof Error ? error.message : 'Could not start on that computer.', 'error');
  } finally {
    starting = false;
    syncRunOn();
  }
}

function showMenu(): void {
  const items: MenuItem[] = [
    { id: 'here', label: 'This computer', checked: true, onSelect: () => {} },
    ...getComputers().map((computer): MenuItem => ({
      id: computer.id, label: computer.name, hint: computer.state === 'online' ? undefined : 'Not reachable now',
      disabled: computer.state !== 'online', onSelect: () => startOn(computer),
    })),
    { kind: 'separator' },
    { id: 'add', label: 'Add a computer…', onSelect: () => void openAddComputer() },
  ];
  openContextMenu({ items, label: 'Run on', anchor: button, restoreFocus: button });
}

function syncRunOn(): void {
  if (!wrap || !button) return;
  wrap.classList.toggle('hidden', !getComputers().length || !isUnstarted());
  button.disabled = starting;
  button.setAttribute('aria-busy', String(starting));
}

/** @param onSidebarRender the sidebar repaints whenever the active chat changes or starts */
export function initRunOn(onSidebarRender: (listener: () => void) => void): void {
  const host = document.getElementById('composerControls');
  if (wrap || !host) return;
  wrap = document.createElement('div');
  wrap.id = 'composerRunOnWrap';
  wrap.className = 'composer-control composer-run-target-wrap hidden';
  button = document.createElement('button');
  button.type = 'button';
  button.id = 'composerRunOnBtn';
  button.className = 'composer-run-target-btn';
  button.setAttribute('aria-haspopup', 'menu');
  button.setAttribute('aria-label', 'Run on: This computer');
  const label = document.createElement('span');
  label.className = 'composer-run-target__label';
  label.textContent = 'This computer';
  button.append(createIcon('deviceDesktop', { size: 12 }), label);
  button.addEventListener('click', showMenu);
  wrap.append(button);
  host.insertBefore(wrap, document.getElementById('composerRunTargetWrap') ?? document.getElementById('composerThinkingWrap'));
  observeModeSelectorComposerSibling(wrap);
  document.dispatchEvent(new CustomEvent('minnow:composer-controls-changed'));
  subscribeComputers(syncRunOn);
  onSidebarRender(syncRunOn);
  syncRunOn();
}
