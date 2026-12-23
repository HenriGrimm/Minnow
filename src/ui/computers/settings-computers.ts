/** Settings → Devices → Your computers. */

import { getComputers, subscribeComputers, type Computer } from '../../api/computers.ts';
import { setStayAwake, type RemoteStatus } from '../../api/remote-admin.ts';
import { actionButton, el } from '../devices-sheet.ts';
import { iconHtml } from '../icon.ts';
import { showToast } from '../toast.ts';
import { openAddComputer } from './add-computer.ts';
import { confirmRemoveComputer, describeConnection, renameComputer } from './computer-actions.ts';
import { openComputer } from './open-computer.ts';

function row(computer: Computer): HTMLLIElement {
  const item = el('li', 'devices-row');
  const icon = el('span', 'devices-row__icon');
  icon.innerHTML = iconHtml('deviceDesktop', { size: 18 });
  const identity = el('div', 'devices-row__identity');
  identity.append(el('span', 'devices-row__name', computer.name), el('span', 'devices-row__meta', describeConnection(computer)));
  const actions = el('div', 'settings-actions devices-row__actions');
  const action = (label: string, run: () => unknown, danger = false) => {
    const button = el('button', `settings-inline-btn${danger ? ' settings-inline-btn--danger' : ''}`, label);
    button.type = 'button';
    button.setAttribute('aria-label', `${label} ${computer.name}`);
    button.addEventListener('click', () => void run());
    actions.append(button);
  };
  action('Open', () => openComputer(computer.id));
  action('Rename', () => renameComputer(computer));
  action('Remove', () => confirmRemoveComputer(computer), true);
  item.append(icon, identity, actions);
  return item;
}

/** @param connect opens the sheet that lets another computer connect to this one */
export function mountComputersSettings(mount: HTMLElement, connect: () => void): { showStatus: (status: RemoteStatus) => void; dispose: () => void } {
  const header = el('div', 'devices-header');
  const intro = el('div', 'devices-header__intro');
  intro.append(
    el('h3', 'devices-header__title', 'Your computers'),
    el('p', 'settings-section-lead', 'Use Minnow on another computer from this one. Chats, agents and files stay on the computer they run on.'),
  );
  const buttons = el('div', 'devices-card__actions');
  const allow = actionButton('Connect a computer');
  allow.id = 'devicesConnectComputerButton';
  allow.title = 'Let another computer use Minnow on this one';
  allow.addEventListener('click', connect);
  const add = actionButton('Add a computer', true);
  add.id = 'devicesAddComputerButton';
  add.title = 'Use Minnow on another computer from here';
  add.addEventListener('click', () => void openAddComputer());
  buttons.append(allow, add);
  header.append(intro, buttons);

  const list = el('ul', 'devices-list');
  const empty = el('p', 'settings-field-hint devices-list__empty', 'None yet. On the other computer choose Connect a computer, then choose Add a computer here.');

  const awake = el('label', 'devices-checkbox');
  const box = el('input');
  box.type = 'checkbox';
  box.disabled = true;
  let saving = false;
  awake.append(box, el('span', '', 'Stay awake for other computers and phones while plugged in'));
  box.addEventListener('change', () => {
    saving = true;
    box.disabled = true;
    void setStayAwake(box.checked).catch((error: Error) => { box.checked = !box.checked; showToast(error.message, 'error'); }).finally(() => { saving = false; box.disabled = false; });
  });

  mount.append(header, empty, list, awake);
  const render = () => {
    const computers = getComputers();
    // Rebuilding would drop the focused button; states change far more often than the list.
    const focused = list.contains(document.activeElement) ? document.activeElement?.getAttribute('aria-label') : null;
    list.replaceChildren(...computers.map(row));
    if (focused) [...list.querySelectorAll('button')].find((button) => button.getAttribute('aria-label') === focused)?.focus();
    empty.hidden = computers.length > 0;
  };
  render();
  return {
    dispose: subscribeComputers(render),
    showStatus: (status) => {
      if (status.stayAwake === undefined || saving) return;
      box.checked = status.stayAwake;
      box.disabled = false;
    },
  };
}
