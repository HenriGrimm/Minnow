import { describeUpdaterStrip, getUpdaterApi, releaseNotesExcerpt } from '../electron/updater-client';
import { type UpdateCenter } from '../os/update-center';
import { createProviderLogoGlyph, providerLogoForId } from './provider-logo';
import { renderReleaseNotesMarkdown } from './release-notes-markdown';
import { iconHtml } from './icon';
import { MINNOW_GLYPH_HEADER_HTML } from './minnow-glyph';

const CLI_PROVIDER_IDS = { claude: 'claude-code-cli', codex: 'codex-cli', cursor: 'cursor-agent-cli', antigravity: 'antigravity-cli' } as const;

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

export function updateButton(label: string, onClick: () => void, primary = false): HTMLButtonElement {
  const button = el('button', `updates-button${primary ? ' updates-button--primary' : ''}`, label);
  button.type = 'button';
  button.onclick = onClick;
  return button;
}

/** Offered once two or more engines or CLIs can update; each row keeps its own button. */
export function createUpdateAllButton(center: UpdateCenter) {
  const button = updateButton('Update all', () => { void center.updateAll(); }, true);
  return {
    button,
    render() {
      const count = center.updatableComponents().length;
      button.hidden = count < 2;
      button.disabled = center.state.restarting;
      button.setAttribute('aria-label', `Update all ${count} engines and CLIs`);
    },
  };
}

function createRow(title: string, logo: string | HTMLElement) {
  const root = el('article', 'updates-row');
  const header = el('div', 'updates-row__header');
  const mark = el('span', 'updates-row__mark');
  mark.setAttribute('aria-hidden', 'true');
  if (typeof logo === 'string') mark.innerHTML = logo;
  else mark.append(logo);
  const titleEl = el('h3', 'updates-row__title', title);
  const versions = el('p', 'updates-row__versions');
  const actions = el('div', 'updates-row__actions');
  const status = el('p', 'updates-row__status');
  status.setAttribute('role', 'status');
  const extra = el('div', 'updates-row__extra');
  header.append(mark, titleEl, actions);
  root.append(header, versions, status, extra);
  return { root, versions, actions, status, extra };
}

export function updateSummary(center: UpdateCenter): string {
  const count = center.pendingUpdates().length;
  const { app, appChecking, checking, cli, cliError, restricted } = center.state;
  if (center.isInstalling()) return 'Installing updates…';
  if (count) return `${count} update${count === 1 ? '' : 's'} available`;
  if (checking || appChecking || app?.state === 'checking') return 'Checking for updates…';
  if (cliError || center.state.engineError || center.state.appError || app?.state === 'error') return 'Some updates could not be checked';
  if (restricted) return 'Updates are managed on the computer running Minnow';
  const engines = center.state.engineCheck?.engines ?? [];
  if (engines.some(row => row.state === 'unavailable')) return 'Some engine versions could not be checked';
  if (center.cliItemsInUse().some(row => row.state === 'unavailable')) return 'Some CLI versions could not be checked';
  if ((app?.state === 'idle' && app.lastCheckedAt) || cli?.items.length || engines.length) return 'You’re up to date';
  if (cli) return 'No updates to show';
  return 'Waiting for first check';
}

/** Shared rows; state updates keep the same controls, focus and disclosures mounted. */
export function createUpdateRows(center: UpdateCenter, surface: 'settings' | 'popover') {
  const root = el('div', 'updates-list');
  const app = createRow('Minnow', MINNOW_GLYPH_HEADER_HTML);
  const restart = updateButton('Restart to update', () => { void center.restart(); }, true);
  const download = el('div', 'updates-download');
  const downloadLabel = el('div', 'updates-download__label');
  const percent = el('span', 'updates-download__percent');
  downloadLabel.setAttribute('aria-hidden', 'true');
  downloadLabel.append(el('span', '', 'Downloading update'), percent);
  const progress = el('progress', 'updates-row__progress');
  progress.max = 100;
  progress.setAttribute('aria-label', 'Minnow download progress');
  const notes = el('details', 'updates-notes');
  download.append(downloadLabel, progress);
  const notesSummary = el('summary', 'updates-notes__summary', 'What’s new');
  const notesBody = el('div', 'updates-notes__body');
  notes.append(notesSummary, notesBody);
  const restartHint = el('p', 'updates-row__hint', 'Minnow will close and reopen. Save your work before restarting.');
  app.actions.append(restart);
  app.extra.append(download, restartHint, notes);
  const appGroup = el('section', 'updates-group');
  appGroup.setAttribute('aria-label', 'Minnow desktop');
  appGroup.append(app.root);

  const engineGroup = el('section', 'updates-group');
  const engineList = el('div', 'updates-group__list');
  const engineHint = el('p', 'updates-group__hint');
  engineHint.setAttribute('role', 'status');
  engineGroup.append(el('h3', 'updates-group__heading', 'Model engines'), engineList, engineHint);

  const cliGroup = el('section', 'updates-group');
  const cliHeading = el('h3', 'updates-group__heading', 'CLI providers');
  const cliList = el('div', 'updates-group__list');
  const cliHint = el('p', 'updates-group__hint');
  cliHint.setAttribute('role', 'status');
  cliGroup.append(cliHeading, cliList, cliHint);
  // Installed but never turned on: Settings lists them quietly; the popover leaves them out.
  const unusedGroup = el('section', 'updates-group updates-group--quiet');
  const unusedHeading = el('h3', 'updates-group__heading', 'Installed, not used in Minnow');
  const unusedList = el('div', 'updates-group__list');
  unusedGroup.append(unusedHeading, unusedList);
  unusedGroup.hidden = true;
  root.append(appGroup, engineGroup, cliGroup, ...(surface === 'settings' ? [unusedGroup] : []));
  let renderedNotes: string | null = null;
  const rows = new Map<string, ReturnType<typeof createRow> & { button: HTMLButtonElement; detail: HTMLElement }>();

  function render() {
    const state = center.state;
    const status = state.app;
    const api = getUpdaterApi();
    const ready = status?.state === 'ready';
    const downloading = status?.state === 'downloading';
    const activeVersion = (ready || downloading) && status.pendingVersion;
    const appText = status ? describeUpdaterStrip(status, window.navigator.onLine) : null;
    app.versions.textContent = status
      ? [`v${status.installedVersion}`, activeVersion && `→ v${activeVersion}`].filter(Boolean).join(' ')
      : api ? 'Desktop app' : 'Browser session';
    app.status.textContent = state.appError || (state.restarting ? 'Restarting Minnow…'
      : status?.unsupportedReason === 'macos-signing' ? 'This macOS build requires a manual update.'
      : status?.unsupportedReason === 'dev' ? 'Desktop updates are available in the installed Minnow app.'
      : ready ? 'Ready to restart'
      : appText?.label ?? (api ? 'Reading update status…' : 'Desktop updates are available in the installed Minnow app.'));
    app.root.dataset.tone = state.appError ? 'warn' : ready ? 'ready' : appText?.tone ?? 'muted';
    app.status.hidden = downloading && !state.appError;
    restart.hidden = !ready;
    restart.disabled = state.restarting || center.isInstalling();
    restartHint.textContent = center.isInstalling() ? 'Restart is available when updates finish.'
      : 'Minnow will close and reopen. Save your work before restarting.';
    restartHint.hidden = !ready;
    download.hidden = !downloading;
    if (downloading) {
      progress.value = status.progressPercent ?? 0;
      percent.textContent = `${progress.value}%`;
    }
    const nextNotes = activeVersion ? status.releaseNotes : null;
    notes.hidden = !nextNotes;
    if (nextNotes !== renderedNotes) {
      notes.open = false;
      if (nextNotes) {
        if (surface === 'settings') renderReleaseNotesMarkdown(notesBody, nextNotes);
        else {
          const list = el('ul');
          list.append(...releaseNotesExcerpt(nextNotes).map(line => el('li', '', line)));
          notesBody.replaceChildren(list);
        }
      } else notesBody.replaceChildren();
      renderedNotes = nextNotes;
    }
    const all = state.cli?.items ?? [];
    const items = center.cliItemsInUse();
    const engines = state.engineCheck?.engines ?? [];
    engineHint.textContent = state.engineError;
    engineHint.hidden = !state.engineError;
    engineGroup.hidden = !engines.length && !state.engineError;
    const shown = [
      ...engines.map(item => ({ item, parent: engineList })),
      ...(surface === 'settings' ? all : items).map(item => ({ item, parent: item.enabled === false ? unusedList : cliList })),
    ];
    for (const [key, row] of rows) {
      const next = shown.find(entry => entry.item.kind === key);
      if (!next || next.parent !== row.root.parentElement) { row.root.remove(); rows.delete(key); }
    }
    for (const { item, parent } of shown) {
      const inUse = parent !== unusedList;
      const engine = parent === engineList;
      let row = rows.get(item.kind);
      if (!row) {
        const logoId = item.kind in CLI_PROVIDER_IDS
          ? providerLogoForId(CLI_PROVIDER_IDS[item.kind as keyof typeof CLI_PROVIDER_IDS], item.label) : null;
        const parts = createRow(item.label, logoId ? createProviderLogoGlyph(logoId, 'mn-provider-glyph')
          : iconHtml(engine ? 'localModel' : 'terminal', { size: 16 }));
        const button = updateButton('Update', () => {
          void center.updateComponent(item.kind);
        }, inUse);
        button.setAttribute('aria-label', `Update ${item.label}`);
        const detail = el('p', 'updates-row__hint');
        detail.setAttribute('role', 'status');
        parts.actions.append(button);
        parts.extra.append(detail);
        row = { ...parts, button, detail };
        parent.append(row.root);
        rows.set(item.kind, row);
      }
      const op = state.operations.get(item.kind);
      const running = center.installing(item.kind);
      const waiting = center.waiting(item.kind);
      const available = item.state === 'available';
      const prefix = item.kind === 'llama-cpp' ? '' : 'v';
      row.versions.textContent = [item.installedVersion ? `${prefix}${item.installedVersion}` : 'Version unknown',
        available && item.latestVersion ? `→ ${prefix}${item.latestVersion}` : ''].filter(Boolean).join(' ');
      row.status.textContent = running ? 'Updating in the background…' : waiting ? 'Waiting for the other updates' : available ? 'Update available'
        : item.state === 'current' ? 'Up to date'
        : inUse ? 'Could not verify the latest version' : 'Checked when you press Check for updates';
      row.root.dataset.tone = op?.state === 'error' ? 'warn' : available && inUse ? 'ready' : 'muted';
      row.button.hidden = (item.state === 'current' || ((engine || !inUse) && !available)) && !running && op?.state !== 'error';
      row.button.disabled = running || waiting || state.restarting;
      row.button.textContent = running ? 'Updating…' : waiting ? 'Waiting…' : op?.state === 'error' ? 'Try again' : 'Update';
      row.detail.textContent = op && !running ? op.message : '';
      row.detail.hidden = !row.detail.textContent;
    }
    cliHint.textContent = state.cliError || (state.restricted ? 'Check and install CLI updates on the computer running Minnow.'
      : items.length ? '' : all.length ? 'None are turned on. Turn one on in Models → Subscriptions.'
        : state.cli ? 'No CLI providers are installed.' : 'Looking for installed CLI providers…');
    cliHint.hidden = !cliHint.textContent;
    unusedGroup.hidden = unusedList.childElementCount === 0;
  }
  return { root, render };
}
