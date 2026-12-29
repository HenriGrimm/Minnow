import '../../styles/models-inline-btn.css';
import '../../styles/models-cli.css';
import '../../styles/settings-controls.css';
import {
  listAgentClis,
  setAgentCliEnabled,
  updateAgentCliSettings,
  verifyAgentCli,
  fetchAgentCliAccountUsage,
  agentCliLoginRequest,
  AGENT_CLI_AUTH_CHANGED_EVENT,
  type AgentCliKind,
  type AgentCliSettingsPatch,
  type AgentCliStatus,
} from '../../models/agent-clis';
import { invalidateProviderCache } from '../../providers/store';
import { createProviderLogoGlyph, providerLogoForId } from '../provider-logo';
import { createSettingsSwitch } from '../settings-switch';
import { el, skeletonRows } from './dom';
import { accountUsageSummary, activeAccountQuotaLimits, createAccountUsageView } from '../cli-account-usage';
import { setModelsRailCount } from './graphite-chrome';
import { createAgentCliSignIn } from '../agent-cli-sign-in';
import { launchApp } from '../../os/router';
import { installDevTool } from '../../api/dev-tools';
import { runCommandInNewTerminal } from '../terminal-command-launcher';

const CLI_ORDER: AgentCliKind[] = ['claude', 'codex', 'cursor', 'antigravity'];
const LOGIN_COMMANDS: Record<AgentCliKind, string> = {
  claude: 'claude auth login',
  codex: 'codex -c cli_auth_credentials_store=file login',
  cursor: 'cursor-agent login',
  antigravity: 'agy login',
};
const INSTALL_COMMANDS: Record<AgentCliKind, string> = {
  claude: 'npm install -g @anthropic-ai/claude-code',
  codex: 'npm install -g @openai/codex',
  cursor: 'curl https://cursor.com/install -fsS | bash',
  antigravity: 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
};
const WINDOWS_INSTALL_COMMANDS: Partial<Record<AgentCliKind, { powershell: string; cmd: string }>> = {
  cursor: {
    powershell: "irm 'https://cursor.com/install?win32=true' | iex",
    cmd: "powershell -NoProfile -ExecutionPolicy Bypass -Command \"irm 'https://cursor.com/install?win32=true' | iex\"",
  },
  antigravity: {
    powershell: 'irm https://antigravity.google/cli/install.ps1 | iex',
    cmd: 'powershell -NoProfile -ExecutionPolicy Bypass -Command "irm https://antigravity.google/cli/install.ps1 | iex"',
  },
};

interface CliPanelDeps {
  login: typeof agentCliLoginRequest;
  usage: typeof fetchAgentCliAccountUsage;
  list: typeof listAgentClis;
  verify: typeof verifyAgentCli;
  setEnabled: typeof setAgentCliEnabled;
  updateSettings: typeof updateAgentCliSettings;
  launchSignIn: (status: AgentCliStatus) => Promise<boolean | void>;
  launchInstall: (status: AgentCliStatus) => Promise<void>;
}

const LOGIN_ARGS: Record<AgentCliKind, string> = {
  claude: 'auth login',
  codex: '-c cli_auth_credentials_store=file login',
  cursor: 'login',
  antigravity: 'login',
};

function isPowerShellShell(shell: string | undefined): boolean {
  return /\b(?:pwsh|powershell)(?:\.exe)?$/i.test(shell ?? '');
}

function isCmdShell(shell: string | undefined): boolean {
  return /\bcmd(?:\.exe)?$/i.test(shell ?? '');
}

function quoteExecutable(path: string, shell: string | undefined): string {
  if (isPowerShellShell(shell)) {
    return `& '${path.replaceAll("'", "''")}'`;
  }
  if (isCmdShell(shell)) {
    return `"${path.replaceAll('"', '""')}"`;
  }
  return `'${path.replaceAll("'", `'"'"'`)}'`;
}

/** Fixed auth argv plus shell-appropriate quoting for a configured executable override. */
export function buildAgentCliLoginCommand(
  status: Pick<AgentCliStatus, 'kind' | 'binPath'>,
  shell?: string,
): string {
  return status.binPath
    ? `${quoteExecutable(status.binPath, shell)} ${LOGIN_ARGS[status.kind]}`
    : LOGIN_COMMANDS[status.kind];
}

/** Vendor install command matched to the destination terminal shell. */
export function buildAgentCliInstallCommand(kind: AgentCliKind, shell?: string): string {
  const windows = WINDOWS_INSTALL_COMMANDS[kind];
  if (!windows) return INSTALL_COMMANDS[kind];
  if (isPowerShellShell(shell)) return windows.powershell;
  if (isCmdShell(shell)) return windows.cmd;
  if (!shell && typeof navigator !== 'undefined' && /windows/i.test(navigator.userAgent)) {
    return windows.powershell;
  }
  return INSTALL_COMMANDS[kind];
}

async function defaultLaunchSignIn(status: AgentCliStatus): Promise<boolean> {
  const result = views.get(status.kind)?.signIn.start();
  render();
  return await result ?? false;
}

async function defaultLaunchInstall(status: AgentCliStatus): Promise<void> {
  if (status.installable && status.kind !== 'antigravity') {
    await installDevTool(status.kind, actionControllers.get(status.kind)!.signal, message => {
      if (mounted) { notice = message; render(); }
    });
    return;
  }
  await runCommandInNewTerminal((profile) => buildAgentCliInstallCommand(status.kind, profile?.shell));
}

const defaultDeps: CliPanelDeps = {
  login: agentCliLoginRequest,
  usage: fetchAgentCliAccountUsage,
  list: listAgentClis,
  verify: verifyAgentCli,
  setEnabled: setAgentCliEnabled,
  updateSettings: updateAgentCliSettings,
  launchSignIn: defaultLaunchSignIn,
  launchInstall: defaultLaunchInstall,
};

let deps = defaultDeps;
let mounted = false;
let mountTarget: HTMLElement | null = null;
let statusListener: ((statuses: readonly AgentCliStatus[]) => void) | null = null;
let showCommandInstructions = false;
/** Setup mounts the panel under its own heading and intro. */
let showHeading = true;
let statuses: AgentCliStatus[] = [];
let loadError = '';
let notice = '';
let loadController: AbortController | null = null;
let loadSequence = 0;
let sectionObserver: MutationObserver | null = null;
const actionControllers = new Map<AgentCliKind, AbortController>();
const actionSequences = new Map<AgentCliKind, number>();
const pending = new Map<AgentCliKind, string>();
const itemErrors = new Map<AgentCliKind, string>();
const openSettings = new Set<AgentCliKind>();
interface CliView {
  signIn: ReturnType<typeof createAgentCliSignIn>;
  dispose: () => void;
  row: HTMLElement;
  update: (status: AgentCliStatus) => void;
  flush: () => void;
  busy: () => boolean;
}
const views = new Map<AgentCliKind, CliView>();
const settingsWrites = new Set<Promise<void>>();

function host(): HTMLElement | null {
  return mountTarget ?? document.getElementById('modelsSection-clis');
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function refreshNormalModelPicker(): Promise<void> {
  invalidateProviderCache();
  if (!document.getElementById('modelSelect')) return;
  await (await import('../../api/models')).fetchModels({ refresh: true });
}

function replaceStatus(next: AgentCliStatus): void {
  const index = statuses.findIndex((row) => row.kind === next.kind);
  if (index >= 0) statuses[index] = next;
  else statuses.push(next);
}

function sortedStatuses(): AgentCliStatus[] {
  return [...statuses].sort(
    (a, b) => CLI_ORDER.indexOf(a.kind) - CLI_ORDER.indexOf(b.kind),
  );
}

function authLabel(status: AgentCliStatus): string {
  switch (status.authStatus) {
    case 'signed-in': return 'Signed in';
    case 'token': return 'Using an API key';
    case 'signed-out': return 'Signed out';
    default: return 'Not checked yet';
  }
}

function authTone(status: AgentCliStatus): string {
  if (status.authStatus === 'signed-in' || status.authStatus === 'token') return 'ready';
  if (status.authStatus === 'signed-out') return 'warning';
  return 'neutral';
}

function makeButton(label: string, className = 'models-inline-btn'): HTMLButtonElement {
  const button = el('button', className, label);
  button.type = 'button';
  return button;
}

function setBusy(button: HTMLButtonElement, busy: boolean, busyLabel: string): void {
  button.disabled = busy;
  button.textContent = busy ? busyLabel : button.dataset.label ?? button.textContent;
}

function field(labelText: string, control: HTMLElement, hint?: string): HTMLElement {
  const label = el('label', 'models-cli-field');
  label.append(el('span', 'models-cli-field__label', labelText), control);
  if (hint) label.append(el('span', 'models-cli-field__hint', hint));
  return label;
}

/** Plain words for why a chat could not keep its CLI session; the raw reason goes in a tooltip. */
function sessionNote(reason: string): string {
  return /^Cursor ACP unavailable/i.test(reason)
    ? 'This version of Cursor can’t keep a chat open, so Minnow resends the conversation with each message, which can be slower.'
    : 'Minnow rebuilt the last chat from its history, so its next reply may take a little longer.';
}

function renderSettingsForm(status: AgentCliStatus): {
  form: HTMLFormElement;
  helper: HTMLElement;
  flush: () => void;
  busy: () => boolean;
} {
  const form = el('form', 'models-cli-settings__form');
  const grid = el('div', 'models-cli-settings__grid');
  const binPath = el('input', 'models-cli-input');
  binPath.type = 'text';
  binPath.name = 'binPath';
  binPath.autocomplete = 'off';
  binPath.placeholder = status.binPath || 'Automatic';
  binPath.value = status.binPathOverride ?? '';
  binPath.setAttribute('aria-label', `${status.label} program location`);

  const maxConcurrent = el('input', 'models-cli-input');
  maxConcurrent.type = 'number';
  maxConcurrent.name = 'maxConcurrent';
  maxConcurrent.min = '1';
  maxConcurrent.max = '16';
  maxConcurrent.step = '1';
  maxConcurrent.required = true;
  maxConcurrent.value = String(status.maxConcurrent);

  const contextWindow = el('input', 'models-cli-input');
  contextWindow.type = 'number';
  contextWindow.name = 'contextWindowTokens';
  contextWindow.min = '1000';
  contextWindow.max = '1000000';
  contextWindow.step = '1';
  contextWindow.placeholder = 'Automatic';
  contextWindow.value = status.contextWindowTokens === undefined ? '' : String(status.contextWindowTokens);
  grid.append(
    field('Requests at once', maxConcurrent, 'From 1 to 16. Extra requests wait their turn.'),
    field('Context window (tokens)', contextWindow, status.kind === 'cursor' || status.kind === 'antigravity'
      ? 'Automatic uses the model’s full size. A smaller number makes Minnow shorten long chats sooner.'
      : status.kind === 'claude'
        ? 'Automatic uses the model default. Above 200,000 requires extended context for Sonnet or Opus. Haiku stays at 200,000.'
        : 'Automatic uses the model default. Your Codex model must support a custom window.'),
  );

  let budget: HTMLInputElement | undefined;
  if (status.kind === 'claude') {
    budget = el('input', 'models-cli-input');
    budget.type = 'number';
    budget.name = 'maxBudgetUsd';
    budget.min = '0';
    budget.step = '0.01';
    budget.placeholder = 'No limit';
    budget.value = status.maxBudgetUsd === undefined ? '' : String(status.maxBudgetUsd);
    grid.append(field('Budget per turn (USD)', budget, 'Covers one message and its tool steps. Each new message starts a fresh budget.'));
  }
  form.append(grid);
  let native: HTMLInputElement | undefined;
  let savedNative = status.nativeCodingTools === true;
  if (status.kind === 'codex') {
    const nativeRow = el('div', 'models-cli-field');
    const label = el('label', 'models-cli-field__label', 'Use Codex native coding tools (experimental)');
    const control = createSettingsSwitch({ id: 'codex-native-coding-tools', name: 'nativeCodingTools', checked: savedNative,
      ariaLabel: 'Use Codex native coding tools (experimental)' });
    native = control.input; label.htmlFor = native.id;
    const hint = el('p', 'models-cli-field__hint', 'Let Codex run supported coding tools itself. Minnow permissions still apply. Takes effect from your next message. Changing this while Codex is working stops the current reply.');
    hint.id = 'codex-native-coding-tools-hint'; native.setAttribute('aria-describedby', hint.id);
    native.dataset.nativeCodingSwitch = '';
    native.disabled = status.nativeCodingCapability?.available !== true && !savedNative;
    nativeRow.append(label, control.root, hint); form.append(nativeRow);
  }

  const advanced = el('details', 'models-cli-advanced');
  advanced.open = !status.installed;
  const advancedBody = el('div', 'models-cli-advanced__body');
  advancedBody.append(field('Program location', binPath, 'Leave blank to find it automatically.'));
  advanced.append(el('summary', undefined, 'Advanced settings'), advancedBody);
  form.append(advanced);

  // Helper tasks sit under Enable in the card body, outside the form, and save with it.
  const helper = el('div', 'models-cli-helper');
  const helperId = `${status.kind}-cli-helper-tasks`;
  const helperLabel = el('label', 'models-cli-helper__label', 'Chat titles and summaries');
  const { root: utilityRoot, input: utility } = createSettingsSwitch({ id: helperId, name: 'allowUtilityRoles',
    checked: status.allowUtilityRoles });
  helperLabel.htmlFor = helperId;
  const helperHint = el('p', 'models-cli-field__hint models-cli-helper__hint',
    'Uses this subscription and counts toward your plan. Choose a smaller model for these in ');
  const routing = el('button', 'models-cli-helper__link', 'Routing →');
  routing.type = 'button';
  routing.addEventListener('click', () => launchApp('models', { modelsSection: 'routing' }));
  helperHint.append(routing);
  helperHint.id = `${helperId}-hint`;
  utility.setAttribute('aria-describedby', helperHint.id);
  helper.append(helperLabel, utilityRoot, helperHint);

  const feedback = el('div', 'models-cli-save-feedback');
  const saveStatus = el('p', 'models-cli-save-status', 'Changes save automatically.');
  saveStatus.setAttribute('role', 'status');
  saveStatus.setAttribute('aria-live', 'polite');
  const retry = makeButton('Try again');
  retry.hidden = true;
  feedback.append(saveStatus, retry);
  form.append(feedback);

  const updateSettings = deps.updateSettings;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let saving = false;
  let editRevision = 0;
  let queued: AgentCliSettingsPatch | undefined;
  let failed: AgentCliSettingsPatch | undefined;
  const readPatch = (): AgentCliSettingsPatch => ({
    binPath: binPath.value.trim() || null,
    maxConcurrent: Number(maxConcurrent.value),
    allowUtilityRoles: utility.checked,
    contextWindowTokens: contextWindow.value.trim() ? Number(contextWindow.value) : null,
    ...(budget ? { maxBudgetUsd: budget.value.trim() ? Number(budget.value) : null } : {}),
    ...(native ? { nativeCodingTools: native.checked } : {}),
  });
  let savedKey = JSON.stringify(readPatch());
  const isCurrent = (): boolean => mounted && views.get(status.kind)?.row.contains(form) === true;
  const refreshView = (): void => { if (isCurrent()) render(); };
  const persist = async (): Promise<void> => {
    if (saving || !queued) return;
    const patch = queued;
    const revision = editRevision;
    queued = undefined;
    if (JSON.stringify(patch) === savedKey && !failed) {
      saveStatus.textContent = 'Saved';
      refreshView();
      return;
    }
    saving = true;
    failed = undefined;
    retry.hidden = true;
    saveStatus.dataset.tone = '';
    saveStatus.textContent = 'Saving…';
    refreshView();
    try {
      const next = await updateSettings(status.kind, patch);
      savedKey = JSON.stringify(patch);
      if (native) savedNative = patch.nativeCodingTools === true;
      if (isCurrent()) replaceStatus(next);
      if (revision === editRevision) saveStatus.textContent = 'Saved';
      void refreshNormalModelPicker().catch(() => {});
    } catch (error) {
      failed = patch;
      if (revision === editRevision) {
        if (native) native.checked = savedNative;
        saveStatus.textContent = `Could not save: ${errorMessage(error)}`;
        saveStatus.dataset.tone = 'error';
        retry.hidden = false;
      }
    } finally {
      saving = false;
      refreshView();
      if (queued && !timer) startSave();
    }
  };
  const startSave = (): void => {
    const write = persist();
    settingsWrites.add(write);
    void write.finally(() => settingsWrites.delete(write));
  };
  const flush = (): void => {
    clearTimeout(timer);
    timer = undefined;
    if (!saving && queued) startSave();
  };
  const queue = (immediate: boolean): void => {
    editRevision += 1;
    clearTimeout(timer);
    timer = undefined;
    const controls = [maxConcurrent, contextWindow, ...(budget ? [budget] : [])];
    const invalid = controls.find((input) => !input.validity.valid);
    for (const input of controls) input.setAttribute('aria-invalid', String(!input.validity.valid));
    if (invalid) {
      queued = undefined;
      saveStatus.textContent = invalid.validationMessage || 'Enter a valid value to save this change.';
      saveStatus.dataset.tone = 'error';
      retry.hidden = true;
      refreshView();
      return;
    }
    queued = readPatch();
    saveStatus.dataset.tone = '';
    saveStatus.textContent = 'Changes pending…';
    if (immediate) flush();
    else timer = setTimeout(flush, 500);
    refreshView();
  };
  form.addEventListener('input', () => queue(false));
  form.addEventListener('change', () => queue(true));
  utility.addEventListener('change', () => queue(true));
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    if (form.reportValidity()) queue(true);
  });
  retry.addEventListener('click', () => {
    if (native && failed?.nativeCodingTools !== undefined) native.checked = failed.nativeCodingTools;
    queue(true);
  });
  return { form, helper, flush, busy: () => saving || queued !== undefined || timer !== undefined };
}

function renderCli(status: AgentCliStatus): CliView {
  const row = el('article', 'models-cli-row');
  row.dataset.kind = status.kind;
  const details = el('details', 'models-cli-settings');
  details.open = openSettings.has(status.kind);
  details.addEventListener('toggle', () => {
    if (details.open) openSettings.add(status.kind);
    else openSettings.delete(status.kind);
  });
  const summary = el('summary', 'models-cli-row__head');
  const logo = el('span', 'models-cli-logo');
  logo.setAttribute('aria-hidden', 'true');
  // The same provider logo as the model picker's rail.
  const logoId = providerLogoForId(status.providerId, status.label);
  if (logoId) logo.append(createProviderLogoGlyph(logoId, 'mn-provider-glyph models-cli-logo__glyph'));
  else logo.textContent = status.label.charAt(0);
  const identity = el('span', 'models-cli-row__identity');
  const title = el('span', 'models-cli-row__title', status.label);
  const metadata = el('span', 'models-cli-row__meta');
  identity.append(title, metadata);
  const enabledState = el('span', 'models-cli-row__state');
  const usageSummary = el('span', 'models-cli-row__usage');
  const cardState = el('span', 'models-cli-card-state');
  const cardPath = el('span', 'models-cli-card-path');
  const cardUsage = el('span', 'models-cli-card-usage');
  const allowance = el('span', 'models-cli-card-usage__label', 'Usage');
  const percentage = el('span', 'models-cli-card-usage__value', '—');
  const meter = el('span', 'models-cli-card-usage__meter');
  meter.setAttribute('aria-hidden', 'true');
  cardUsage.append(allowance, percentage, meter);
  const actionLabel = el('span', 'models-cli-card-action');
  const usage = createAccountUsageView(status.kind, {
    request: (kind, options) => deps.usage(kind, options),
    // A host mount (onboarding) is visible while attached; the Models section only while active.
    visible: () => row.isConnected && (mountTarget !== null || host()?.classList.contains('is-active') === true),
    onChange: (snapshot) => {
      usageSummary.textContent = accountUsageSummary(snapshot);
      const windows = snapshot && ['ready', 'stale'].includes(snapshot.status) ? snapshot.windows : [];
      const window = windows.reduce<typeof windows[number] | undefined>(
        (highest, item) => !highest || item.usedPercent > highest.usedPercent ? item : highest, undefined,
      );
      const used = window ? Math.min(100, Math.max(0, window.usedPercent)) : 0;
      const limitReached = activeAccountQuotaLimits(snapshot).length > 0;
      allowance.textContent = window ? `${window.label}${snapshot?.status === 'stale' ? ' · last known' : ''}` : 'Usage';
      percentage.textContent = limitReached ? 'Limit reached' : window ? `${Math.round(used)}% used` : '—';
      meter.style.setProperty('--cli-used', `${used}%`);
      meter.dataset.tone = used >= 90 ? 'danger' : used >= 70 ? 'warning' : 'normal';
    },
  });
  const chevron = el('span', 'models-cli-chevron');
  chevron.setAttribute('aria-hidden', 'true');
  summary.append(logo, identity, usageSummary, enabledState, chevron, cardState, cardPath, cardUsage, actionLabel);
  const body = el('div', 'models-cli-card-body');
  const connection = el('div', 'models-cli-connection');
  const badges = el('div', 'models-cli-connection__status');
  const installed = el('span', 'models-cli-badge');
  const auth = el('span', 'models-cli-badge');
  badges.append(installed, auth);
  const actions = el('div', 'models-cli-row__actions');
  const enableLabel = el('div', 'models-cli-enable');
  const enableText = el('span');
  const { root: enableRoot, input: enable } = createSettingsSwitch({
    ariaLabel: `Enable ${status.label} provider`,
    checked: status.enabled,
  });
  enableLabel.append(enableText, enableRoot);
  enable.addEventListener('change', () => {
    const next = enable.checked;
    void runAction(status.kind, next ? 'Enabling' : 'Disabling',
      (signal) => deps.setEnabled(status.kind, next, signal), true);
  });
  const verify = makeButton('Check sign-in');
  verify.dataset.label = 'Check sign-in';
  verify.addEventListener('click', () => {
    // An explicit check also forgets a refusal a chat recorded, so a wrong one never sticks.
    void runAction(status.kind, 'Verifying', (signal) => deps.verify(status.kind, signal, { recheck: true }));
  });
  const install = makeButton('Install', 'models-inline-btn is-primary');
  install.addEventListener('click', () => void launchInstall(status.kind));
  const signIn = makeButton('Sign in', 'models-inline-btn is-primary');
  signIn.addEventListener('click', () => void launchSignIn(status.kind));
  const updateCli = makeButton('Software updates');
  updateCli.addEventListener('click', () => launchApp('settings', { settingsSection: 'updates' }));
  actions.append(verify, updateCli, install, signIn, enableLabel);
  connection.append(badges, actions);
  const info = el('p', 'models-cli-field__hint');
  const nativeInfo = el('p', 'models-cli-field__hint');
  nativeInfo.dataset.nativeCodingCapability = '';
  const path = el('p', 'models-cli-path');
  const error = el('p', 'models-cli-row__error');
  error.setAttribute('role', 'alert');
  const settings = renderSettingsForm(status);
  const signInView = createAgentCliSignIn(status.kind, status.label, {
    request: deps.login, retry: () => void launchSignIn(status.kind),
  });
  body.append(connection, settings.helper, signInView.root, info, nativeInfo, path, error, settings.form);
  signInView.root.after(usage.root);
  details.append(summary, body);
  row.append(details);

  const update = (next: AgentCliStatus): void => {
    const signingIn = pending.get(next.kind) === 'Signing in';
    usageSummary.hidden = !next.installed || signingIn;
    usage.root.hidden = !next.installed || signingIn;
    connection.hidden = signingIn;
    settings.form.hidden = signingIn;
    settings.helper.hidden = signingIn || !next.installed;
    info.hidden = signingIn;
    nativeInfo.textContent = next.kind === 'codex' ? next.nativeCodingCapability?.reason
      ?? 'Codex uses Minnow’s tools in this version of Minnow.' : '';
    nativeInfo.hidden = signingIn || next.kind !== 'codex';
    if (next.installed && row.isConnected && !signingIn) usage.start();
    else usage.stop();
    const busy = pending.has(next.kind) || settings.busy() || Boolean(loadController);
    const account = next.accountEmail || (next.authStatus === 'signed-in' ? 'Account email unavailable' : '');
    metadata.textContent = next.installed
      ? [next.accountEmail || authLabel(next), next.version].filter(Boolean).join(' · ')
      : 'Not installed';
    enabledState.textContent = next.enabled ? 'Enabled' : 'Disabled';
    enabledState.dataset.enabled = String(next.enabled);
    installed.textContent = next.installed ? 'Installed' : 'Not installed';
    auth.textContent = next.accountEmail ? `Signed in as ${next.accountEmail}`
      : account ? 'Signed in · email unavailable' : authLabel(next);
    auth.className = `models-cli-badge models-cli-badge--${authTone(next)}`;
    auth.hidden = !next.installed;
    cardState.textContent = next.installed ? authLabel(next) : 'Not installed';
    cardState.dataset.tone = next.installed ? authTone(next) : 'muted';
    cardPath.textContent = next.installed ? [account, next.version].filter(Boolean).join(' · ') : 'Not installed on this computer';
    cardPath.title = cardPath.textContent;
    cardUsage.hidden = !next.installed;
    actionLabel.textContent = next.installed ? 'Account usage and settings' : 'How to install';
    enable.checked = next.enabled;
    enable.disabled = busy || !next.installed;
    enableText.textContent = next.enabled ? 'Enabled' : 'Enable provider';
    setBusy(verify, pending.get(next.kind) === 'Verifying', 'Checking…');
    verify.disabled = busy || !next.installed;
    verify.hidden = !next.installed;
    updateCli.hidden = !next.installed || showCommandInstructions;
    updateCli.disabled = busy;
    install.hidden = next.installed;
    install.disabled = busy;
    install.textContent = pending.get(next.kind) === 'Installing' ? 'Installing…'
      : pending.get(next.kind) === 'Opening terminal' ? 'Opening…' : 'Install';
    signIn.hidden = !next.installed || next.authStatus === 'signed-in' || next.authStatus === 'token'
      || !signInView.root.hidden;
    signIn.disabled = busy;
    for (const input of [...settings.form.querySelectorAll('input'), ...settings.helper.querySelectorAll('input')]) {
      input.disabled = pending.has(next.kind) || Boolean(loadController) ||
        input.dataset.nativeCodingSwitch !== undefined && next.nativeCodingCapability?.available !== true && !input.checked;
    }
    path.textContent = next.binPath ?? '';
    path.hidden = !next.binPath || signingIn;
    path.title = next.binPath ?? '';
    const sessionHint = next.fallbackReason ? sessionNote(next.fallbackReason)
      : next.kind === 'cursor' && next.transport !== 'acp'
        ? 'On older Cursor versions, Minnow resends the conversation with each message, which can be slower.'
        : 'Chats pick up where they left off, even after Minnow restarts.';
    info.textContent = next.installed && next.authReason === 'rejected'
      ? `${next.label} turned down your last message because its sign-in expired or was revoked. Sign in again to keep using it.`
      : !next.installed
      ? next.installable
        ? 'Install here. Minnow sets up missing Node.js, npm and Git for you; approve Apple’s installer if prompted.'
        : 'Install in Terminal, then scan again. You can also set its program location in Advanced settings.'
      : next.kind === 'codex'
        ? `Sign in with your ChatGPT account to use Codex in Minnow. ${sessionHint}`
        : next.kind === 'antigravity'
          ? `Sign in with the Google account that has your Google AI plan. Chats use its Antigravity quota. ${sessionHint}`
          : sessionHint;
    // The CLI's own reason stays available, but only on hover.
    if (next.fallbackReason && next.installed && next.authReason !== 'rejected') info.title = next.fallbackReason;
    else info.removeAttribute('title');
    error.textContent = itemErrors.get(next.kind) ?? '';
    error.hidden = !error.textContent;
  };
  update(status);
  return { row, signIn: signInView, update, flush: settings.flush, busy: settings.busy,
    dispose: () => { usage.stop(); signInView.dispose(); } };
}

function render(): void {
  statusListener?.(statuses);
  setModelsRailCount('clis', statuses.length);
  const mount = host();
  if (!mount || !mounted) return;
  if (!mount.querySelector('.models-cli-header')) {
    mount.replaceChildren();
    const header = el('div', 'models-cli-header');
    const heading = el('div');
    if (showHeading) {
      heading.append(
        el('h2', undefined, 'Subscriptions'),
        el('p', 'models-lead', 'Use your existing Claude Code, Codex, Cursor, or Antigravity account in Minnow.'),
      );
    }
    const scan = makeButton('Scan again');
    scan.addEventListener('click', () => void scanAll());
    header.append(heading, scan);
    const live = el('div', 'models-cli-notice');
    live.setAttribute('role', 'status');
    live.setAttribute('aria-live', 'polite');
    mount.append(header, live, el('div', 'models-cli-list'));
  }
  const scan = mount.querySelector<HTMLButtonElement>('.models-cli-header > button')!;
  scan.textContent = loadController ? 'Scanning…' : statuses.length ? 'Scan again' : 'Scan for CLIs';
  scan.disabled = Boolean(loadController) || pending.size > 0 || [...views.values()].some((view) => view.busy());
  const live = mount.querySelector<HTMLElement>('.models-cli-notice')!;
  live.classList.toggle('is-error', Boolean(loadError));
  live.setAttribute('role', loadError ? 'alert' : 'status');
  live.textContent = loadError || notice;
  live.hidden = !live.textContent;
  const list = mount.querySelector<HTMLElement>('.models-cli-list')!;
  if (!statuses.length) {
    list.replaceChildren(loadController ? skeletonRows(3) : el('p', 'models-cli-empty', loadError
      ? 'Could not load CLI status. Scan again to retry.'
      : 'No supported CLIs were reported by the tool server. Scan again to check.'));
    return;
  }
  if (!views.size) list.replaceChildren();
  for (const status of sortedStatuses()) {
    let view = views.get(status.kind);
    if (!view) {
      view = renderCli(status);
      views.set(status.kind, view);
      list.append(view.row);
    }
    view.update(status);
  }
}

async function load(): Promise<void> {
  loadController?.abort();
  const controller = new AbortController();
  loadController = controller;
  const sequence = ++loadSequence;
  loadError = '';
  notice = '';
  render();
  try {
    while (settingsWrites.size) {
      await Promise.allSettled([...settingsWrites]);
      if (!mounted || controller.signal.aborted || sequence !== loadSequence) return;
    }
    const next = await deps.list(controller.signal);
    if (!mounted || controller.signal.aborted || sequence !== loadSequence) return;
    statuses = next;
  } catch (error) {
    if (controller.signal.aborted || sequence !== loadSequence) return;
    loadError = errorMessage(error);
  } finally {
    if (sequence === loadSequence) loadController = null;
    render();
    if (!loadError && mounted && sequence === loadSequence
      && statuses.some((status) => status.installed && (status.authStatus === 'unknown' ||
        (status.authStatus === 'signed-in' && !status.accountEmail && !status.verifiedAt)))) {
      void scanAll(true);
    }
  }
}

async function scanAll(onlyUnverified = false): Promise<void> {
  if (pending.size > 0 || [...views.values()].some((view) => view.busy())) return;
  if (!statuses.length) {
    await load();
    return;
  }
  loadController?.abort();
  const controller = new AbortController();
  loadController = controller;
  const sequence = ++loadSequence;
  loadError = '';
  notice = '';
  render();
  const candidates = sortedStatuses().filter((status) =>
    !onlyUnverified || (status.installed && (status.authStatus === 'unknown' ||
      (status.authStatus === 'signed-in' && !status.accountEmail && !status.verifiedAt))));
  const results = await Promise.allSettled(
    candidates.map((status) => deps.verify(status.kind, controller.signal)),
  );
  if (!mounted || controller.signal.aborted || sequence !== loadSequence) return;
  let failures = 0;
  for (const result of results) {
    if (result.status === 'fulfilled') replaceStatus(result.value);
    else failures += 1;
  }
  void refreshNormalModelPicker().catch(() => {});
  notice = failures ? `Scan finished with ${failures} ${failures === 1 ? 'error' : 'errors'}.` : 'Subscriptions are up to date.';
  if (sequence === loadSequence) loadController = null;
  render();
}

async function runAction(
  kind: AgentCliKind,
  label: string,
  action: (signal: AbortSignal) => Promise<AgentCliStatus>,
  refreshPickers = false,
): Promise<void> {
  if (loadController || pending.has(kind) || views.get(kind)?.busy()) return;
  actionControllers.get(kind)?.abort();
  const controller = new AbortController();
  actionControllers.set(kind, controller);
  const sequence = (actionSequences.get(kind) ?? 0) + 1;
  actionSequences.set(kind, sequence);
  pending.set(kind, label);
  itemErrors.delete(kind);
  render();
  try {
    const next = await action(controller.signal);
    if (!mounted || controller.signal.aborted || actionSequences.get(kind) !== sequence) return;
    replaceStatus(next);
    if (refreshPickers) void refreshNormalModelPicker().catch(() => {});
    notice = `${next.label}: ${label === 'Verifying' ? 'sign-in checked' : 'settings updated'}.`;
  } catch (error) {
    if (controller.signal.aborted || actionSequences.get(kind) !== sequence) return;
    itemErrors.set(kind, errorMessage(error));
  } finally {
    if (actionSequences.get(kind) === sequence) {
      pending.delete(kind);
      actionControllers.delete(kind);
      render();
    }
  }
}

async function launchSignIn(kind: AgentCliKind): Promise<void> {
  if (loadController || pending.has(kind) || views.get(kind)?.busy()) return;
  itemErrors.delete(kind);
  notice = '';
  pending.set(kind, 'Signing in');
  const view = views.get(kind);
  const controller = new AbortController();
  actionControllers.set(kind, controller);
  render();
  try {
    const status = statuses.find((row) => row.kind === kind);
    if (!status) throw new Error('CLI status is unavailable. Scan again and retry.');
    const connected = await deps.launchSignIn(status);
    if (!mounted || views.get(kind) !== view || controller.signal.aborted) return;
    if (connected) {
      const next = await deps.verify(kind, controller.signal, { recheck: true });
      if (!mounted || views.get(kind) !== view || controller.signal.aborted) return;
      replaceStatus(next);
      notice = `${status.label} is signed in. ${next.enabled ? 'Your account is ready to use.' : 'Enable the provider to use it in Minnow.'}`;
      void refreshNormalModelPicker().catch(() => {});
    }
  } catch (error) {
    if (!controller.signal.aborted) itemErrors.set(kind, errorMessage(error));
  } finally {
    if (actionControllers.get(kind) === controller) {
      actionControllers.delete(kind);
      pending.delete(kind);
      render();
    }
  }
}

async function launchInstall(kind: AgentCliKind): Promise<void> {
  if (loadController || pending.has(kind) || views.get(kind)?.busy()) return;
  itemErrors.delete(kind);
  notice = '';
  const controller = new AbortController();
  actionControllers.set(kind, controller);
  const view = views.get(kind);
  pending.set(kind, statuses.find(row => row.kind === kind)?.installable ? 'Installing' : 'Opening terminal');
  render();
  try {
    const status = statuses.find((row) => row.kind === kind);
    if (!status) throw new Error('CLI status is unavailable. Scan again and retry.');
    if (status.installable) {
      await deps.launchInstall(status);
      if (!mounted || controller.signal.aborted || views.get(kind) !== view) return;
      const next = await deps.verify(kind, controller.signal);
      if (!mounted || controller.signal.aborted || views.get(kind) !== view) return;
      if (!next.installed) throw new Error('Installation finished but the CLI was not detected. Retry setup.');
      replaceStatus(next);
      notice = `${next.label} is installed. Sign in to connect your account.`;
      return;
    }
    if (showCommandInstructions) {
      const shell = /windows/i.test(navigator.userAgent) ? 'powershell' : undefined;
      notice = `Run ${buildAgentCliInstallCommand(status.kind, shell)} in your terminal. When it finishes, scan again here.`;
      return;
    }
    await deps.launchInstall(status);
    notice = `${status.label} install started in Terminal. When it finishes, return and scan again.`;
  } catch (error) {
    if (!controller.signal.aborted) itemErrors.set(kind, errorMessage(error));
  } finally {
    if (actionControllers.get(kind) === controller) {
      actionControllers.delete(kind);
      pending.delete(kind);
      render();
    }
  }
}

export async function mountCliPanel(options?: {
  container: HTMLElement;
  onStatusChange: (statuses: readonly AgentCliStatus[]) => void;
  showCommandInstructions?: boolean;
  /** False when the host already shows its own heading and intro. */
  heading?: boolean;
  /** 'setup' opens every row and keeps only what signing in needs. */
  variant?: 'setup';
}): Promise<void> {
  if (options) {
    if (mounted) teardownCliPanel();
    mountTarget = options.container;
    statusListener = options.onStatusChange;
    showCommandInstructions = options.showCommandInstructions ?? false;
    showHeading = options.heading ?? true;
    // Setup's compact rows: open, keeping only sign-in and install (onboarding-cli.css).
    const setup = options.variant === 'setup';
    mountTarget.classList.toggle('models-cli--setup', setup);
    if (setup) for (const kind of CLI_ORDER) openSettings.add(kind);
  }
  const mount = host();
  if (!mount) return;
  if (mounted) {
    render();
    return;
  }
  mounted = true;
  sectionObserver?.disconnect();
  if (!options) {
    sectionObserver = new MutationObserver(() => {
      if (!mount.classList.contains('is-active')) teardownCliPanel();
    });
    sectionObserver.observe(mount, { attributes: true, attributeFilter: ['class'] });
  }
  window.addEventListener(AGENT_CLI_AUTH_CHANGED_EVENT, onAuthChanged);
  render();
  await load();
}

/** A chat found a subscription signed out: re-read its row unless the user is mid-action. */
function onAuthChanged(): void {
  if (!mounted || loadController || pending.size > 0 || [...views.values()].some((view) => view.busy())) return;
  void load();
}

export function teardownCliPanel(): void {
  window.removeEventListener(AGENT_CLI_AUTH_CHANGED_EVENT, onAuthChanged);
  for (const view of views.values()) { view.flush(); view.dispose(); }
  mounted = false;
  loadSequence += 1;
  loadController?.abort();
  loadController = null;
  sectionObserver?.disconnect();
  sectionObserver = null;
  for (const controller of actionControllers.values()) controller.abort();
  actionControllers.clear();
  actionSequences.clear();
  pending.clear();
  itemErrors.clear();
  openSettings.clear();
  views.clear();
  host()?.replaceChildren();
  mountTarget?.classList.remove('models-cli--setup');
  mountTarget = null;
  statusListener = null;
  showCommandInstructions = false;
  showHeading = true;
  statuses = [];
  notice = '';
  loadError = '';
}

/**
 * Turn a CLI on for a host's own control (setup's "Use Claude Code"), through
 * the same action as the row's switch so the panel stays in step.
 * Resolves true once the CLI is on; a failure shows on its row.
 */
export async function enableCliFromHost(kind: AgentCliKind): Promise<boolean> {
  await runAction(kind, 'Enabling', (signal) => deps.setEnabled(kind, true, signal), true);
  return statuses.find((status) => status.kind === kind)?.enabled === true;
}

export function setCliPanelDepsForTests(overrides: Partial<CliPanelDeps> | null): void {
  deps = overrides ? { ...defaultDeps, ...overrides } : defaultDeps;
}
