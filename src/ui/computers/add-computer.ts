/**
 * Add another computer: paste its link, or type its address and code. The
 * person sees which computer answered before anything is connected.
 */

import {
  addComputer, giveWayBack, inspectComputer, refreshComputers, type Computer, type InspectedComputer,
} from '../../api/computers.ts';
import { notifyDevicesChanged } from '../../api/remote-admin.ts';
import { actionButton, el, openDevicesSheet } from '../devices-sheet.ts';
import { iconHtml } from '../icon.ts';
import { openComputer } from './open-computer.ts';

const message = (error: unknown): string => error instanceof Error ? error.message : 'Something went wrong. Try again.';

function field(label: string, id: string): { root: HTMLElement; input: HTMLInputElement } {
  const root = el('div', 'devices-field');
  const caption = el('label', 'devices-field__label', label);
  caption.htmlFor = id;
  const input = el('input', 'devices-link');
  input.id = id;
  input.autocomplete = 'off';
  input.spellcheck = false;
  root.append(caption, input);
  return { root, input };
}

export function openAddComputer(): Promise<void> {
  const sheet = openDevicesSheet('addComputerSheet');
  const { content, heading } = sheet;

  const errorLine = (text = '') => {
    const node = el('p', 'devices-sheet__error', text);
    node.setAttribute('role', 'alert');
    node.hidden = !text;
    return node;
  };
  const fail = (line: HTMLElement, error: unknown) => { line.textContent = message(error); line.hidden = false; };

  const askWhere = (initial = '', problem = '') => {
    const form = el('form', 'devices-form');
    const where = field('Link or address', 'addComputerInput');
    where.input.value = initial;
    where.input.placeholder = 'https://… or 192.168.1.20';
    const next = el('button', 'settings-action-btn settings-action-btn--primary', 'Continue');
    next.type = 'submit';
    const error = errorLine(problem);
    form.append(where.root, error, next);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      next.disabled = true;
      next.textContent = 'Looking…';
      error.hidden = true;
      void inspectComputer(where.input.value).then((found) => {
        if (!sheet.isClosed()) confirm(where.input.value, found);
      }, (reason) => {
        next.disabled = false;
        next.textContent = 'Continue';
        fail(error, reason);
        where.input.focus();
      });
    });
    content.replaceChildren(
      heading('Add a computer'),
      el('p', 'devices-sheet__lead', 'On the other computer, open Settings → Devices and choose Connect a computer. Paste the link it shows, or type its address if both are on the same Wi-Fi.'),
      form,
    );
    where.input.focus();
  };

  const confirm = (input: string, found: InspectedComputer) => {
    if (found.needsCode && !found.codeEntry) {
      askWhere(input, `${found.name} needs a link here. Copy it from Settings → Devices on that computer.`);
      return;
    }
    const form = el('form', 'devices-form');
    const code = found.needsCode ? field('Six-digit code', 'addComputerCode') : null;
    if (code) {
      code.input.inputMode = 'numeric';
      code.input.maxLength = 7;
      form.append(code.root);
    }
    const error = errorLine();
    const connect = el('button', 'settings-action-btn settings-action-btn--primary', found.known ? 'Connect again' : 'Connect');
    connect.type = 'submit';
    const back = actionButton('Back');
    back.addEventListener('click', () => askWhere(input));
    const actions = el('div', 'devices-sheet__actions');
    actions.append(back, connect);
    form.append(error, actions);
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      const digits = code?.input.value.replace(/\D/g, '') ?? '';
      if (code && digits.length !== 6) { fail(error, new Error('Enter the six digits shown on the other computer.')); code.input.focus(); return; }
      connect.disabled = true;
      connect.textContent = 'Connecting…';
      error.hidden = true;
      void addComputer(input, digits, found.id).then((result) => {
        void refreshComputers();
        if (!sheet.isClosed()) showAdded(result.computer, result.canOfferWayBack);
      }, (reason) => {
        connect.disabled = false;
        connect.textContent = found.known ? 'Connect again' : 'Connect';
        fail(error, reason);
        if (code) code.input.select();
      });
    });
    const mark = el('div', 'devices-sheet__success');
    mark.innerHTML = iconHtml('deviceDesktop', { size: 28 });
    content.replaceChildren(
      mark,
      heading(found.known ? `Connect to ${found.name} again?` : `Connect to ${found.name}?`),
      el('p', 'devices-sheet__lead', 'You will use its projects, agents and terminal from here. They keep running there.'),
      ...(found.kind === 'lan' ? [el('p', 'devices-sheet__warning', 'Home Wi-Fi is not encrypted: others on the network could read or misuse this connection, including the terminal. Continue only on a network you trust, or turn on Anywhere on both computers and use its link.')] : []),
      form,
    );
    (code?.input ?? connect).focus();
  };

  const showAdded = (computer: Computer, canOfferWayBack: boolean) => {
    const mark = el('div', 'devices-sheet__success');
    mark.innerHTML = iconHtml('check', { size: 28 });
    const open = actionButton('Open it now', true);
    open.addEventListener('click', () => { sheet.close(); void openComputer(computer.id); });
    const done = actionButton('Done');
    done.addEventListener('click', sheet.close);
    const actions = el('div', 'devices-sheet__actions');
    actions.append(done, open);
    const back = el('div', 'devices-way-back');
    const note = el('p', 'devices-sheet__lead', canOfferWayBack
      ? `Want to open this computer from ${computer.name} too? It could then use the projects and terminal here.`
      : `To open this computer from ${computer.name} too, turn on home network or Anywhere access here, then choose Connect a computer.`);
    note.setAttribute('role', 'status');
    back.append(note);
    if (canOfferWayBack) {
      const allow = actionButton(`Let ${computer.name} connect`);
      allow.addEventListener('click', () => {
        allow.disabled = true;
        void giveWayBack(computer.id).then(() => {
          allow.remove();
          note.textContent = `${computer.name} can open this computer now.`;
          notifyDevicesChanged();
        }, (reason) => { allow.disabled = false; note.textContent = message(reason); });
      });
      back.append(allow);
    }
    content.replaceChildren(mark, heading(`${computer.name} is connected`),
      el('p', 'devices-sheet__lead', 'Its chats appear in your sidebar, and it opens in its own window.'), actions, back);
    open.focus();
  };

  askWhere();
  return sheet.done;
}
