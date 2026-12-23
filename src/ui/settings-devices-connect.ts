/**
 * The Connect a phone sheet. If phones can't reach this computer yet, the first
 * step asks where the phone should work; then it shows a QR and reports the
 * phone by name the moment it connects.
 */

import { toCanvas } from 'qrcode';
import {
  createConnectSession,
  fetchConnectSession,
  fetchRemoteStatus,
  isRemoteAccessOn,
  notifyDevicesChanged,
  setAnywhere,
  setLanEnabled,
  type ConnectCodeStatus,
  type ConnectSession,
  type RemoteStatus,
} from '../api/remote-admin.ts';
import { actionButton, el, openDevicesSheet } from './devices-sheet.ts';
import { iconHtml } from './icon.ts';
import { isAnywhereSettling, renderAnywhereState } from './settings-devices-anywhere.ts';

const SESSION_POLL_MS = 1_500;
const STATUS_POLL_MS = 2_000;

/** Sheet copy for a typed code that no longer works. */
export function codeRetiredCopy(status: ConnectCodeStatus, locked: boolean): string {
  if (status === 'burned') {
    return locked
      ? 'Too many wrong codes were tried, so typed codes are paused for 15 minutes. Scan the QR code instead.'
      : 'Too many wrong codes were tried, so this code stopped working. Scan the QR code or make a new code.';
  }
  if (status === 'replaced') return 'A newer code replaced this one. Make a new code to see it.';
  return 'This code expired. The QR code still works.';
}

export interface ConnectSheetOptions {
  /** What is being connected; another computer gets a link to paste instead of a QR to scan. */
  kind?: 'phone' | 'computer';
  initialStatus?: RemoteStatus;
  onStatus?: (status: RemoteStatus) => void;
  onConnected?: (device: { id: string; name: string }) => void;
}

/** Open the sheet. Resolves when it closes. */
export function openConnectSheet(opts: ConnectSheetOptions = {}): Promise<void> {
  const sheet = openDevicesSheet('devicesConnectSheet');
  const { content, heading } = sheet;
  const computer = opts.kind === 'computer';
  let timer: number | undefined;
  sheet.onClose(() => window.clearTimeout(timer));

  const publish = (status: RemoteStatus) => {
    opts.onStatus?.(status);
    notifyDevicesChanged();
  };

  /** Step 1 (first time only): where should this phone work? */
  const showChoice = () => {
    content.replaceChildren(
      heading(computer ? 'How should it reach this computer?' : 'Where should this phone work?'),
      el('p', 'devices-sheet__lead', 'You can change this later in Settings → Devices.'),
    );
    const options = el('div', 'devices-choice');
    const option = (title: string, detail: string) => {
      const button = el('button', 'devices-choice__option');
      button.type = 'button';
      button.append(el('span', 'devices-choice__title', title), el('span', 'devices-choice__detail', detail));
      options.append(button);
      return button;
    };
    const wifi = option('On my Wi-Fi', computer ? 'Nothing to set up. Works while both computers are on it. Not encrypted, so use it only on a network you trust.' : 'Nothing to set up. Works while the phone is at home.');
    const anywhere = option('Anywhere', computer ? 'Sign in to Tailscale once. Works at home and away, and is encrypted.' : 'Sign in to Tailscale once. Works at home and away, nothing to install on the phone.');
    const error = el('p', 'devices-sheet__error');
    error.hidden = true;
    content.append(options, error);
    wifi.addEventListener('click', () => {
      wifi.disabled = true;
      void setLanEnabled(true).then((status) => {
        publish(status);
        if (status.lan.state === 'on') void showQr();
        else {
          wifi.disabled = false;
          error.hidden = false;
          error.textContent = status.lan.error?.message ?? 'Home network access could not start.';
        }
      });
    });
    anywhere.addEventListener('click', () => {
      anywhere.disabled = true;
      void setAnywhere(true).then((status) => {
        publish(status);
        showAnywhereSetup(status);
      });
    });
    wifi.focus();
  };

  /** Inline Anywhere setup, continuing to the QR once ready. */
  const showAnywhereSetup = (status: RemoteStatus) => {
    if (sheet.isClosed()) return;
    if (status.anywhere.state === 'ready') {
      void showQr();
      return;
    }
    content.replaceChildren(heading('Set up Anywhere'));
    const body = el('div', 'devices-sheet__anywhere');
    content.append(body);
    renderAnywhereState(body, status.anywhere, (next) => {
      publish(next);
      showAnywhereSetup(next);
    });
    if (status.anywhere.state === 'unavailable' || status.anywhere.state === 'off') {
      const back = actionButton('Use my Wi-Fi instead');
      back.addEventListener('click', showChoice);
      content.append(back);
      return;
    }
    if (isAnywhereSettling(status.anywhere)) {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        void fetchRemoteStatus().then((next) => {
          if (sheet.isClosed()) return;
          opts.onStatus?.(next);
          showAnywhereSetup(next);
        });
      }, STATUS_POLL_MS);
    }
  };

  /** Step 2: the QR, live until a phone claims it. */
  const showQr = async () => {
    if (sheet.isClosed()) return;
    window.clearTimeout(timer);
    let session: ConnectSession;
    try {
      session = await createConnectSession();
    } catch {
      content.replaceChildren(heading(computer ? 'Connect a computer' : 'Connect a phone'), el('p', 'devices-sheet__error', 'Could not create a connect code. Try again.'));
      return;
    }
    if (sheet.isClosed()) return;
    const target = session.targets[0];
    const lanTarget = session.targets.find((candidate) => candidate.kind === 'lan');
    if (computer) {
      showLink(session);
      return;
    }
    const canvas = el('canvas', 'devices-qr');
    await toCanvas(canvas, target.url, { width: 232, margin: 2, errorCorrectionLevel: 'M' });
    if (sheet.isClosed()) return;

    const where = target.kind === 'anywhere'
      ? 'Works anywhere. Your phone needs nothing installed.'
      : 'Works while the phone is on the same Wi-Fi as this computer.';
    const status = el('p', 'devices-sheet__status', 'Waiting for your phone…');
    status.setAttribute('role', 'status');
    const fallback = el('details', 'devices-fallback');
    fallback.append(el('summary', '', "Can't scan?"));
    const fallbackBody = el('div', 'devices-fallback__body');
    let codeNode: HTMLElement | null = null;
    if (lanTarget && session.code) {
      codeNode = el('code', 'devices-code', session.code.replace(/(\d{3})(\d{3})/, '$1 $2'));
      fallbackBody.append(
        el('p', '', 'On a phone on this Wi-Fi, open:'),
        el('code', 'devices-address__url', lanTarget.baseUrl),
        el('p', '', 'Then choose Enter a code instead and type:'),
        codeNode,
      );
    } else {
      fallbackBody.append(
        el('p', '', 'On your phone, open:'),
        el('code', 'devices-address__url', target.baseUrl),
        el('p', '', 'Then tap Request access and approve it here.'),
      );
    }
    fallback.append(fallbackBody);
    content.replaceChildren(
      heading('Scan with your phone'),
      el('p', 'devices-sheet__lead', 'Open the Camera app and point it at this code.'),
      canvas,
      el('p', 'devices-sheet__where', where),
      status,
      fallback,
    );

    watchSession(session.id, status, codeNode);
  };

  /** Step 2 for a computer: a link to paste there, or an address and code to type. */
  const showLink = (session: ConnectSession) => {
    const target = session.targets[0];
    const lanTarget = session.targets.find((candidate) => candidate.kind === 'lan');
    const link = el('input', 'devices-link');
    link.readOnly = true;
    link.value = target.url;
    link.setAttribute('aria-label', 'Link for the other computer');
    link.addEventListener('focus', () => link.select());
    const copy = actionButton('Copy link', true);
    copy.addEventListener('click', () => {
      void navigator.clipboard.writeText(target.url).then(() => { copy.textContent = 'Copied'; }, () => link.select());
    });
    const status = el('p', 'devices-sheet__status', 'Waiting for the other computer…');
    status.setAttribute('role', 'status');
    const parts: HTMLElement[] = [
      heading('Connect a computer'),
      el('p', 'devices-sheet__lead', 'On the other computer, open Minnow, go to Settings → Devices, choose Add a computer, and paste this link.'),
      link,
      copy,
    ];
    let codeNode: HTMLElement | null = null;
    if (lanTarget && session.code) {
      const fallback = el('details', 'devices-fallback');
      codeNode = el('code', 'devices-code', session.code.replace(/(\d{3})(\d{3})/, '$1 $2'));
      const body = el('div', 'devices-fallback__body');
      body.append(
        el('p', '', 'On the same Wi-Fi, type this address instead:'),
        el('code', 'devices-address__url', new URL(lanTarget.baseUrl).host),
        el('p', '', 'Then this code:'),
        codeNode,
      );
      fallback.append(el('summary', '', "Can't paste a link?"), body);
      parts.push(fallback);
    }
    parts.push(
      el('p', 'devices-sheet__warning', 'A connected computer can do everything you can do in Minnow here: read and change your projects, run agents, and use the terminal. Connect only computers you control.'),
      status,
    );
    content.replaceChildren(...parts);
    copy.focus();
    watchSession(session.id, status, codeNode);
  };

  /** Wait until the connect session is used, or say why it no longer can be. */
  const watchSession = (sessionId: string, status: HTMLElement, codeNode: HTMLElement | null) => {
    const poll = async () => {
      if (sheet.isClosed()) return;
      try {
        const result = await fetchConnectSession(sessionId);
        if (sheet.isClosed()) return;
        if (result.status === 'claimed' && result.device) {
          opts.onConnected?.(result.device);
          notifyDevicesChanged();
          showConnected(result.device.name);
          return;
        }
        if (result.status === 'expired') {
          status.textContent = computer ? 'This link expired.' : 'This code expired.';
          const again = actionButton(computer ? 'Make a new link' : 'Make a new code', true);
          again.addEventListener('click', () => void showQr());
          status.after(again);
          return;
        }
        // The QR stays valid; only the typed code stopped working.
        if (codeNode && result.codeStatus && result.codeStatus !== 'active') {
          const note = el('p', 'devices-sheet__status', codeRetiredCopy(result.codeStatus, result.codeEntryLocked === true));
          const again = actionButton('Make a new code');
          again.addEventListener('click', () => void showQr());
          codeNode.replaceWith(note, again);
          codeNode = null;
        }
      } catch {
        /* keep polling */
      }
      timer = window.setTimeout(() => void poll(), SESSION_POLL_MS);
    };
    timer = window.setTimeout(() => void poll(), SESSION_POLL_MS);
  };

  const showConnected = (name: string) => {
    const mark = el('div', 'devices-sheet__success');
    mark.innerHTML = iconHtml('check', { size: 28 });
    const actions = el('div', 'devices-sheet__actions');
    const another = actionButton('Connect another');
    another.addEventListener('click', () => void showQr());
    const doneButton = actionButton('Done', true);
    doneButton.addEventListener('click', sheet.close);
    actions.append(another, doneButton);
    content.replaceChildren(
      mark,
      heading(`${name} is connected`),
      el('p', 'devices-sheet__lead', 'It stays connected through restarts and network changes. Disconnect it here any time.'),
      actions,
    );
    doneButton.focus();
  };

  void (async () => {
    const status = opts.initialStatus ?? (await fetchRemoteStatus().catch(() => null));
    if (sheet.isClosed()) return;
    if (status && isRemoteAccessOn(status)) void showQr();
    else if (status && isAnywhereSettling(status.anywhere)) showAnywhereSetup(status);
    else showChoice();
  })();

  return sheet.done;
}
