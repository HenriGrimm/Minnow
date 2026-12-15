/** The folders picked while setting up a workspace. The first one is its main folder. */

import '../styles/workspace-folders.css';
import {
  addWorkspaceFolder,
  checkWorkspaceFolder,
  renameWorkspace,
  WorkspaceFolderApiError,
} from '../config/workspace-api';
import { normalizeWorkspacePath } from '../lib/normalize-workspace-path';
import { createButton } from './components/button';
import { createIcon } from './icon';

const baseName = (path: string) => path.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || path;
const samePath = (a: string, b: string) => normalizeWorkspacePath(a) === normalizeWorkspacePath(b);

let picks: string[] = [];
let onChange: () => void = () => {};

export function getSetupFolders(): readonly string[] {
  return picks;
}

/** What the workspace is called when its name is left empty. */
export function setupFolderName(): string {
  return picks[0] ? baseName(picks[0]) : '';
}

export function resetSetupFolders(changed?: () => void): void {
  picks = [];
  if (changed) onChange = changed;
  render();
}

/** Throws with the reason when the folder cannot join the ones already picked. */
export async function addSetupFolder(path: string): Promise<void> {
  if (picks.some((pick) => samePath(pick, path))) return;
  const [main, ...others] = picks;
  const checked = main ? (await checkWorkspaceFolder(path, { workspace: main, others })).path : path;
  picks.push(checked);
  render();
}

/** Save the name and folders. Safe to repeat after a failure part-way. */
export async function saveSetup(name: string): Promise<string> {
  const [main, ...added] = picks;
  for (const path of added) {
    try {
      await addWorkspaceFolder(path, { workspace: main });
    } catch (error) {
      if (!(error instanceof WorkspaceFolderApiError && error.code === 'already-added')) throw error;
    }
  }
  if (name && name !== baseName(main!)) await renameWorkspace(name, main);
  return main!;
}

function render(): void {
  const list = document.getElementById('welcomeFolderList');
  if (list) {
    list.replaceChildren(...picks.map((path, index) => {
      const row = document.createElement('li');
      row.className = 'welcome-page__folder';
      const text = document.createElement('span');
      text.className = 'ws-folder-pick__text';
      const name = document.createElement('span');
      name.className = 'ws-folder-pick__name';
      name.textContent = baseName(path);
      if (index === 0 && picks.length > 1) {
        const main = document.createElement('span');
        main.className = 'welcome-page__folder-main';
        main.textContent = 'Main';
        main.title = 'New chats, terminals and issues start here.';
        name.append(' ', main);
      }
      const location = document.createElement('span');
      location.className = 'ws-folder-pick__path';
      location.textContent = path;
      location.title = path;
      text.append(name, location);
      row.append(createIcon('folder', { size: 16 }), text);
      if (index > 0) {
        row.append(createButton({ label: 'Make main', variant: 'ghost', size: 'sm', ariaLabel: `Make ${baseName(path)} the main folder`,
          onClick: () => { picks = [path, ...picks.filter((pick) => pick !== path)]; render(); focusList(); } }));
      }
      row.append(createButton({ label: 'Remove', variant: 'ghost', size: 'sm', ariaLabel: `Leave out ${baseName(path)}`,
        onClick: () => { picks = picks.filter((pick) => pick !== path); render(); focusList(); } }));
      return row;
    }));
  }
  onChange();
}

/** The clicked button is gone after a repaint; keep the keyboard in the form. */
function focusList(): void {
  document.getElementById('btnWelcomeAddFolder')?.focus();
}
