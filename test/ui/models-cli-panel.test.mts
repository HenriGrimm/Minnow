import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { Window } from 'happy-dom';
import type { AgentCliKind, AgentCliStatus } from '../../src/models/agent-clis.ts';
import {
  buildAgentCliInstallCommand,
  buildAgentCliLoginCommand,
  mountCliPanel,
  setCliPanelDepsForTests,
  teardownCliPanel,
} from '../../src/ui/models/cli-panel.ts';

let win: Window;

function cli(kind: AgentCliKind, patch: Partial<AgentCliStatus> = {}): AgentCliStatus {
  const labels = { claude: 'Claude Code', codex: 'Codex CLI', cursor: 'Cursor Agent' };
  return {
    kind,
    providerId: `${kind}-cli`,
    label: labels[kind],
    installed: true,
    authStatus: 'signed-in',
    enabled: false,
    version: '1.2.3',
    binPath: `/usr/local/bin/${kind}`,
    binPathOverride: undefined,
    hasCliToken: false,
    allowUtilityRoles: false,
    maxConcurrent: 1,
    sessionMode: 'replay',
    installCommand: `npm install ${kind}`,
    loginCommand: `${kind} login`,
    updateCommand: `${kind} update`,
    checkedAt: '2026-09-08T12:00:00.000Z',
    verifiedAt: '2026-09-08T12:00:00.000Z',
    ...patch,
  };
}

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('Models CLI panel', () => {
  beforeEach(() => {
    win = new Window({ url: 'http://localhost/#/app/models/clis' });
    globalThis.window = win as unknown as Window & typeof globalThis;
    globalThis.document = win.document as unknown as Document;
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: win.navigator,
    });
    globalThis.HTMLElement = win.HTMLElement as unknown as typeof HTMLElement;
    globalThis.MutationObserver = win.MutationObserver as unknown as typeof MutationObserver;
    globalThis.FormData = win.FormData as unknown as typeof FormData;
    win.document.body.innerHTML = '<section id="modelsSection-clis" class="is-active"></section>';
  });

  afterEach(() => {
    teardownCliPanel();
    setCliPanelDepsForTests(null);
    win.close();
    delete (globalThis as { window?: unknown }).window;
    delete (globalThis as { document?: unknown }).document;
    Reflect.deleteProperty(globalThis, 'navigator');
    delete (globalThis as { HTMLElement?: unknown }).HTMLElement;
    delete (globalThis as { MutationObserver?: unknown }).MutationObserver;
  });

  test('verifies an installed CLI automatically when the panel opens', async () => {
    const verified: AgentCliKind[] = [];
    setCliPanelDepsForTests({
      list: async () => [cli('claude', { authStatus: 'unknown' })],
      verify: async (kind) => {
        verified.push(kind);
        return cli(kind, { authStatus: 'signed-in' });
      },
    });

    await mountCliPanel();
    await tick();
    assert.deepEqual(verified, ['claude']);
    assert.match(document.querySelector('.models-cli-row')?.textContent ?? '', /Signed in/);
  });

  test('a login a chat found refused shows Signed out with Sign in, and Check sign-in asks for a fresh check', async () => {
    const checks: unknown[] = [];
    let lists = 0;
    let current = cli('cursor', { authStatus: 'signed-in' });
    setCliPanelDepsForTests({
      list: async () => { lists += 1; return [current]; },
      verify: async (kind, _signal, options) => { checks.push(options); return cli(kind, { authStatus: 'signed-in' }); },
    });
    await mountCliPanel();
    await tick();
    assert.equal(lists, 1);
    // A chat card announces the sign-out; the open panel re-reads the row.
    current = cli('cursor', { authStatus: 'signed-out', authReason: 'rejected' });
    window.dispatchEvent(new window.CustomEvent('minnow:agent-cli-auth-changed', { detail: { kind: 'cursor' } }) as unknown as Event);
    await tick(); await tick();
    assert.equal(lists, 2);
    const row = document.querySelector('[data-kind="cursor"]')!;
    assert.equal(row.querySelector('.models-cli-card-state')!.textContent, 'Signed out');
    assert.match(row.textContent!, /sign-in expired or was revoked/);
    const buttons = [...row.querySelectorAll<HTMLButtonElement>('button')];
    assert.equal(buttons.find(node => node.textContent === 'Sign in')!.hidden, false);
    const check = buttons.find(node => node.textContent === 'Check sign-in')!;
    assert.ok(check, 'the button says what it does');
    check.click();
    await tick(); await tick();
    assert.deepEqual(checks, [{ recheck: true }]);
    assert.equal(row.querySelector('.models-cli-card-state')!.textContent, 'Signed in');
  });

  test('subscription cards use the same provider logos as the model picker rail', async () => {
    setCliPanelDepsForTests({ list: async () => [cli('claude'), cli('codex'), cli('cursor')] });
    await mountCliPanel();
    const logos = [...document.querySelectorAll<HTMLElement>('.models-cli-logo .mn-provider-glyph')]
      .map(glyph => [glyph.dataset.logo, glyph.style.maskImage]);
    assert.deepEqual(logos, [
      ['claude', 'url("/logos/providers/claude.svg")'],
      ['openai', 'url("/logos/providers/openai.svg")'],
      ['cursor', 'url("/logos/providers/cursor.svg")'],
    ]);
  });

  test('shows the Codex enforcement reason and disables opt-in on an unavailable CLI', async () => {
    const reason = 'Native coding tools are unavailable: permission admission and recovery are not verified.';
    setCliPanelDepsForTests({ list: async () => [cli('codex', {
      nativeCodingTools: false, nativeCodingCapability: { available: false, effective: 'minnow', reason },
    }), cli('claude')] });
    await mountCliPanel();
    const codex = document.querySelector('[data-kind="codex"]')!;
    const info = codex.querySelector<HTMLElement>('[data-native-coding-capability]')!;
    assert.equal(info.textContent, reason);
    assert.equal(info.hidden, false);
    assert.equal(codex.querySelector<HTMLInputElement>('input[name="nativeCodingTools"]')!.disabled, true);
    assert.equal(document.querySelector<HTMLElement>('[data-kind="claude"] [data-native-coding-capability]')!.hidden, true);
  });

  test('native experiment is Codex-only, default-off, labelled and saved as a preference', async () => {
    const changes: unknown[] = [];
    const capable = { available: true, effective: 'minnow' as const, reason: 'Limited verified Windows experiment.' };
    setCliPanelDepsForTests({ list: async () => [cli('codex', { nativeCodingCapability: capable }), cli('claude')],
      updateSettings: async (kind, patch) => { changes.push(patch); return cli(kind, { ...patch, nativeCodingCapability: capable } as any); } });
    await mountCliPanel();
    const input = document.querySelector<HTMLInputElement>('input[name="nativeCodingTools"]')!;
    assert.equal(input.checked, false); assert.equal(input.disabled, false);
    assert.equal(input.getAttribute('role'), 'switch');
    assert.match(input.getAttribute('aria-label')!, /Use Codex native coding tools \(experimental\)/);
    assert.match(document.getElementById(input.getAttribute('aria-describedby')!)!.textContent!, /stops the current reply/);
    assert.equal(document.querySelector('[data-kind="claude"] input[name="nativeCodingTools"]'), null);
    input.checked = true; input.dispatchEvent(new window.Event('change', { bubbles: true })); await tick();
    assert.equal((changes[0] as any).nativeCodingTools, true);
    assert.match(document.querySelector('[data-kind="codex"] .models-cli-save-status')!.textContent!, /Saved/);
  });

  test('failed native preference saves roll back the visible switch and keep an explicit retry', async () => {
    setCliPanelDepsForTests({ list: async () => [cli('codex', { nativeCodingCapability: { available: true, effective: 'minnow', reason: 'Limited experiment.' } })],
      updateSettings: async () => { throw new Error('Profile disk full'); } });
    await mountCliPanel();
    const input = document.querySelector<HTMLInputElement>('input[name="nativeCodingTools"]')!;
    input.checked = true; input.dispatchEvent(new window.Event('change', { bubbles: true })); await tick();
    assert.equal(input.checked, false);
    assert.match(document.body.textContent!, /Could not save: Profile disk full/);
    assert.ok([...document.querySelectorAll<HTMLButtonElement>('button')].some(node => node.textContent === 'Try again' && !node.hidden));
  });

  test('loads quota for every CLI in summaries and details', async () => {
    const reads: AgentCliKind[] = [];
    setCliPanelDepsForTests({
      list: async () => [cli('claude'), cli('codex'), cli('cursor')],
      usage: async (kind) => {
        reads.push(kind);
        return { kind, status: 'ready', plan: 'pro', message: null, retryAt: null,
          fetchedAt: new Date().toISOString(), checkedAt: new Date().toISOString(),
          windows: [{ id: 'week', label: 'Weekly', usedPercent: 34, windowMinutes: 10080, resetsAt: null }] };
      },
    });
    await mountCliPanel();
    await tick();
    assert.deepEqual(reads.sort(), ['claude', 'codex', 'cursor']);
    for (const kind of [...reads]) {
      const row = document.querySelector(`[data-kind="${kind}"]`)!;
      assert.equal(row.querySelector('.models-cli-row__usage')?.textContent, '66% left');
      assert.match(row.querySelector('.cli-account-usage')?.textContent ?? '', /Reset time unavailable/);
      row.querySelector<HTMLButtonElement>('.cli-account-usage__refresh')!.click();
    }
    await tick();
    assert.equal(reads.length, 6);
  });

  test('shows install, authentication, enabled, and CLI-specific setting states', async () => {
    setCliPanelDepsForTests({
      list: async () => [
        cli('claude', { installed: false, authStatus: 'unknown', version: undefined, binPath: undefined }),
        cli('codex', { enabled: true, authStatus: 'token' }),
        cli('cursor', { authStatus: 'signed-out' }),
      ],
    });

    await mountCliPanel();

    const rows = [...document.querySelectorAll<HTMLElement>('.models-cli-row')];
    assert.deepEqual(rows.map((row) => row.dataset.kind), ['claude', 'codex', 'cursor']);
    assert.match(rows[0].textContent ?? '', /Not installed/);
    assert.ok([...rows[0].querySelectorAll('button')].some((button) => button.textContent === 'Install'));
    assert.equal(rows[0].querySelector('.models-cli-install'), null);
    assert.match(rows[1].textContent ?? '', /Using an API key/);
    assert.match(rows[1].textContent ?? '', /Sign in with your ChatGPT account/);
    assert.equal(rows[1].querySelector<HTMLInputElement>('input[aria-label="Enable Codex CLI provider"]')?.checked, true);
    assert.match(rows[2].textContent ?? '', /Signed out/);
    assert.ok(rows[0].querySelector('input[name="maxBudgetUsd"]'));
    assert.equal(rows[2].querySelector('input[name="maxBudgetUsd"]'), null);
    assert.equal(rows[2].querySelector<HTMLInputElement>('input[name="allowUtilityRoles"]')?.checked, false);
    const cursorPath = rows[2].querySelector<HTMLInputElement>('input[name="binPath"]');
    assert.equal(cursorPath?.value, '');
    assert.equal(cursorPath?.placeholder, '/usr/local/bin/cursor');
  });

  test('uses the PowerShell Cursor installer on Windows shells', () => {
    assert.equal(
      buildAgentCliInstallCommand('claude'),
      'npm install -g @anthropic-ai/claude-code',
    );
    assert.equal(
      buildAgentCliInstallCommand('cursor', '/bin/zsh'),
      'curl https://cursor.com/install -fsS | bash',
    );
    assert.equal(
      buildAgentCliInstallCommand('cursor', 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'),
      "irm 'https://cursor.com/install?win32=true' | iex",
    );
    assert.equal(
      buildAgentCliInstallCommand('cursor', 'C:\\Windows\\System32\\cmd.exe'),
      "powershell -NoProfile -ExecutionPolicy Bypass -Command \"irm 'https://cursor.com/install?win32=true' | iex\"",
    );
  });

  test('uses fixed auth argv and safely quotes an executable override for the tab shell', () => {
    assert.equal(buildAgentCliLoginCommand({ kind: 'claude' }), 'claude auth login');
    assert.equal(
      buildAgentCliLoginCommand({ kind: 'codex' }),
      'codex -c cli_auth_credentials_store=file login',
    );
    assert.equal(
      buildAgentCliLoginCommand(
        { kind: 'claude', binPath: "C:\\Tools\\Claude's CLI\\claude.exe" },
        'C:\\Program Files\\PowerShell\\7\\pwsh.exe',
      ),
      "& 'C:\\Tools\\Claude''s CLI\\claude.exe' auth login",
    );
    assert.equal(
      buildAgentCliLoginCommand({ kind: 'cursor', binPath: "/opt/cursor's agent" }, '/bin/zsh'),
      `'${"/opt/cursor's agent".replaceAll("'", `'"'"'`)}' login`,
    );
  });

  test('enables a provider and saves only the supported inline settings', async () => {
    const enableCalls: Array<{ kind: AgentCliKind; enabled: boolean }> = [];
    const settingsCalls: Array<{ kind: AgentCliKind; patch: Record<string, unknown> }> = [];
    setCliPanelDepsForTests({
      list: async () => [cli('claude')],
      setEnabled: async (kind, enabled) => {
        enableCalls.push({ kind, enabled });
        return cli(kind, { enabled });
      },
      updateSettings: async (kind, patch) => {
        settingsCalls.push({ kind, patch });
        return cli(kind, {
          maxConcurrent: patch.maxConcurrent,
          allowUtilityRoles: patch.allowUtilityRoles,
          maxBudgetUsd: patch.maxBudgetUsd ?? undefined,
          contextWindowTokens: patch.contextWindowTokens ?? undefined,
        });
      },
    });
    await mountCliPanel();

    document.querySelector<HTMLInputElement>('input[aria-label="Enable Claude Code provider"]')?.click();
    await tick();
    assert.deepEqual(enableCalls, [{ kind: 'claude', enabled: true }]);

    const form = document.querySelector<HTMLFormElement>('.models-cli-settings__form');
    assert.ok(form);
    form.querySelector<HTMLInputElement>('input[name="binPath"]')!.value = '  /opt/claude  ';
    form.querySelector<HTMLInputElement>('input[name="maxConcurrent"]')!.value = '4';
    form.querySelector<HTMLInputElement>('input[name="maxBudgetUsd"]')!.value = '2';
    form.querySelector<HTMLInputElement>('input[name="maxBudgetUsd"]')!.step = 'any';
    form.querySelector<HTMLInputElement>('input[name="contextWindowTokens"]')!.value = '1000000';
    document.querySelector<HTMLInputElement>('[data-kind="claude"] input[name="allowUtilityRoles"]')!.checked = true;
    // happy-dom incorrectly rejects number inputs with fractional step values.
    form.reportValidity = () => true;
    form.dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }));
    await tick();

    assert.deepEqual(settingsCalls, [{
      kind: 'claude',
      patch: {
        binPath: '/opt/claude',
        maxConcurrent: 4,
        allowUtilityRoles: true,
        maxBudgetUsd: 2,
        contextWindowTokens: 1000000,
      },
    }]);
    const savedForm = document.querySelector<HTMLFormElement>('.models-cli-settings__form')!;
    const context = savedForm.querySelector<HTMLInputElement>('input[name="contextWindowTokens"]')!;
    assert.equal(context.value, '1000000');
    context.value = '';
    savedForm.reportValidity = () => true;
    savedForm.dispatchEvent(new win.Event('submit', { bubbles: true, cancelable: true }));
    await tick();
    assert.equal(settingsCalls.at(-1)!.patch.contextWindowTokens, null);
    assert.equal(document.querySelector<HTMLInputElement>('input[name="contextWindowTokens"]')!.value, '');
  });

  test('auto-saves inline settings when a field changes (MIN-109)', async () => {
    const settingsCalls: Array<{ kind: AgentCliKind; patch: Record<string, unknown> }> = [];
    setCliPanelDepsForTests({
      list: async () => [cli('claude')],
      updateSettings: async (kind, patch) => {
        settingsCalls.push({ kind, patch });
        return cli(kind, { maxConcurrent: patch.maxConcurrent });
      },
    });
    await mountCliPanel();

    const form = document.querySelector<HTMLFormElement>('.models-cli-settings__form');
    assert.ok(form);
    form.reportValidity = () => true;
    const maxConcurrent = form.querySelector<HTMLInputElement>('input[name="maxConcurrent"]')!;
    maxConcurrent.value = '3';
    maxConcurrent.dispatchEvent(new win.Event('change', { bubbles: true }));
    await tick();

    assert.equal(settingsCalls.length, 1);
    assert.equal(settingsCalls[0]!.patch.maxConcurrent, 3);
    assert.match(form.textContent ?? '', /Saved/);
    assert.equal(form.isConnected, true, 'the settings form stays open after saving');
  });

  test('uses expandable connection rows with no save button', async () => {
    setCliPanelDepsForTests({ list: async () => [cli('claude')] });
    await mountCliPanel();
    const details = document.querySelector<HTMLDetailsElement>('.models-cli-settings')!;
    assert.equal(details.open, false);
    assert.ok(details.querySelector('summary .models-cli-logo .mn-provider-glyph'));
    assert.match(details.querySelector('summary')!.textContent!, /Claude Code.*Signed in.*Disabled/);
    assert.equal(details.querySelector('.models-cli-settings__form button[type="submit"]'), null);
    assert.ok(details.querySelector('.models-cli-advanced input[name="binPath"]'));
    assert.equal(details.querySelector('input[role="switch"]')?.getAttribute('aria-label'), 'Enable Claude Code provider');
  });

  test('explains a session fallback in plain words, keeps the raw reason on hover, and updates after a check', async () => {
    const reason = 'Cursor ACP unavailable: Cursor RPC session/load failed (-32601). Using isolated replay.';
    setCliPanelDepsForTests({
      list: async () => [cli('cursor', { fallbackReason: reason })],
      verify: async (kind) => cli(kind, { transport: 'acp', restartResumeSupported: true }),
    });
    await mountCliPanel();
    const row = document.querySelector<HTMLElement>('[data-kind="cursor"]')!;
    assert.match(row.textContent!, /can’t keep a chat open, so Minnow resends the conversation/);
    assert.doesNotMatch(row.textContent!, /ACP|isolated replay|RPC/);
    assert.ok(row.querySelector(`[title="${reason}"]`), 'the CLI’s own reason is on hover');
    row.querySelector<HTMLButtonElement>('.models-cli-row__actions button')!.click();
    await tick();
    assert.doesNotMatch(row.textContent!, /can’t keep a chat open/);
    assert.match(row.textContent!, /Chats pick up where they left off, even after Minnow restarts/);
    assert.equal(row.querySelector(`[title="${reason}"]`), null);
  });

  test('helper tasks are a switch under Enable that says what it costs and links to Routing', async () => {
    const patches: unknown[] = [];
    setCliPanelDepsForTests({
      list: async () => [cli('claude', { allowUtilityRoles: true })],
      updateSettings: async (kind, patch) => { patches.push(patch); return cli(kind, { ...patch } as Partial<AgentCliStatus>); },
    });
    await mountCliPanel();
    const row = document.querySelector<HTMLElement>('[data-kind="claude"]')!;
    const input = row.querySelector<HTMLInputElement>('input[name="allowUtilityRoles"]')!;
    assert.equal(input.getAttribute('role'), 'switch');
    assert.equal(input.closest('.models-cli-advanced'), null, 'not hidden in Advanced settings');
    assert.equal(input.closest('form'), null);
    const helper = input.closest<HTMLElement>('.models-cli-helper')!;
    assert.equal(helper.previousElementSibling, row.querySelector('.models-cli-connection'), 'directly under Enable');
    assert.match(helper.textContent!, /^Chat titles and summaries/);
    assert.match(helper.textContent!, /Uses this subscription and counts toward your plan\. Choose a smaller model for these in Routing →/);
    assert.doesNotMatch(row.textContent!, /On by default|Allow helper tasks|Binary path|Concurrent runs|Not found on PATH|Sign-in unverified/);
    input.checked = false;
    input.dispatchEvent(new win.Event('change', { bubbles: true }));
    await tick();
    assert.equal((patches[0] as { allowUtilityRoles: boolean }).allowUtilityRoles, false);
    [...helper.querySelectorAll('button')].find(button => button.textContent === 'Routing →')!.click();
    assert.equal(window.location.hash, '#/app/models/routing');
    // Let the router finish its own work before the window goes away.
    await new Promise(resolve => setTimeout(resolve, 50));
  });

  test('debounces typing and keeps focus and drafts when another CLI updates', async () => {
    const patches: Record<string, unknown>[] = [];
    setCliPanelDepsForTests({
      list: async () => [cli('claude'), cli('codex')],
      verify: async (kind) => cli(kind),
      updateSettings: async (kind, patch) => {
        patches.push(patch);
        return cli(kind, { maxConcurrent: patch.maxConcurrent });
      },
    });
    await mountCliPanel();
    const input = document.querySelector<HTMLInputElement>('input[name="maxConcurrent"]')!;
    input.focus();
    input.value = '2';
    input.dispatchEvent(new win.Event('input', { bubbles: true }));
    input.value = '3';
    input.dispatchEvent(new win.Event('input', { bubbles: true }));
    assert.equal(patches.length, 0);
    document.querySelector<HTMLButtonElement>('[data-kind="codex"] .models-cli-row__actions button')!.click();
    await tick();
    assert.equal(document.activeElement, input);
    assert.equal(input.value, '3');
    await new Promise((resolve) => setTimeout(resolve, 550));
    assert.equal(patches.length, 1);
    assert.equal(patches[0].maxConcurrent, 3);
    assert.equal(document.activeElement, input);
    assert.equal(document.querySelector('input[name="maxConcurrent"]'), input);
    assert.match(document.querySelector('.models-cli-save-status')!.textContent!, /Saved/);
  });

  test('serializes rapid edits and drains queued changes after leaving the page', async () => {
    const calls: number[] = [];
    let finishFirst!: (status: AgentCliStatus) => void;
    let stored = cli('claude');
    setCliPanelDepsForTests({
      list: async () => [stored],
      updateSettings: async (kind, patch) => {
        calls.push(patch.maxConcurrent!);
        if (calls.length === 1) return new Promise((resolve) => { finishFirst = resolve; });
        stored = cli(kind, { maxConcurrent: patch.maxConcurrent });
        return stored;
      },
    });
    await mountCliPanel();
    const input = document.querySelector<HTMLInputElement>('input[name="maxConcurrent"]')!;
    input.value = '2';
    input.dispatchEvent(new win.Event('change', { bubbles: true }));
    input.value = '4';
    input.dispatchEvent(new win.Event('change', { bubbles: true }));
    assert.deepEqual(calls, [2]);
    assert.equal(input.disabled, false);
    teardownCliPanel();
    finishFirst(cli('claude', { maxConcurrent: 2 }));
    await tick();
    assert.deepEqual(calls, [2, 4]);
    await mountCliPanel();
    assert.equal(document.querySelector<HTMLInputElement>('input[name="maxConcurrent"]')!.value, '4');
  });

  test('keeps invalid drafts and validation feedback when an earlier save completes', async () => {
    let finish!: (status: AgentCliStatus) => void;
    const calls: number[] = [];
    setCliPanelDepsForTests({
      list: async () => [cli('claude')],
      updateSettings: (kind, patch) => {
        calls.push(patch.maxConcurrent!);
        return new Promise((resolve) => { finish = resolve; });
      },
    });
    await mountCliPanel();
    const input = document.querySelector<HTMLInputElement>('input[name="maxConcurrent"]')!;
    input.value = '3';
    input.dispatchEvent(new win.Event('change', { bubbles: true }));
    input.value = '17';
    input.dispatchEvent(new win.Event('change', { bubbles: true }));
    finish(cli('claude', { maxConcurrent: 3 }));
    await tick();
    assert.deepEqual(calls, [3]);
    assert.equal(input.value, '17');
    assert.equal(input.getAttribute('aria-invalid'), 'true');
    assert.equal(document.querySelector<HTMLElement>('.models-cli-save-status')!.dataset.tone, 'error');
    assert.doesNotMatch(document.querySelector('.models-cli-save-status')!.textContent!, /Saved/);
  });

  test('retains failed settings and retries the current draft without replacing the form', async () => {
    const patches: Record<string, unknown>[] = [];
    setCliPanelDepsForTests({
      list: async () => [cli('cursor')],
      updateSettings: async (kind, patch) => {
        patches.push(patch);
        if (patches.length === 1) throw new Error('Connection lost');
        return cli(kind, { maxConcurrent: patch.maxConcurrent });
      },
    });
    await mountCliPanel();
    const form = document.querySelector<HTMLFormElement>('.models-cli-settings__form')!;
    const input = form.querySelector<HTMLInputElement>('input[name="maxConcurrent"]')!;
    input.value = '5';
    input.dispatchEvent(new win.Event('change', { bubbles: true }));
    await tick();
    assert.match(form.textContent!, /Could not save: Connection lost/);
    const retry = [...form.querySelectorAll('button')].find((button) => button.textContent === 'Try again')!;
    assert.equal(retry.hidden, false);
    assert.equal(input.value, '5');
    retry.click();
    await tick();
    assert.equal(patches.length, 2);
    assert.deepEqual(patches[1], patches[0]);
    assert.equal(retry.hidden, true);
    assert.match(form.textContent!, /Saved/);
    assert.equal(document.querySelector('.models-cli-settings__form'), form);
  });

  test('flushes a debounced edit on navigation and ignores its stale UI result', async () => {
    let finish!: (status: AgentCliStatus) => void;
    const calls: number[] = [];
    setCliPanelDepsForTests({
      list: async () => [cli('claude')],
      updateSettings: (kind, patch) => {
        calls.push(patch.maxConcurrent!);
        return new Promise((resolve) => { finish = resolve; });
      },
    });
    await mountCliPanel();
    const input = document.querySelector<HTMLInputElement>('input[name="maxConcurrent"]')!;
    input.value = '6';
    input.dispatchEvent(new win.Event('input', { bubbles: true }));
    assert.deepEqual(calls, []);
    teardownCliPanel();
    assert.deepEqual(calls, [6]);
    setCliPanelDepsForTests({ list: async () => [cli('claude', { maxConcurrent: 8 })] });
    const mounting = mountCliPanel();
    finish(cli('claude', { maxConcurrent: 6 }));
    await mounting;
    await tick();
    assert.equal(document.querySelector<HTMLInputElement>('input[name="maxConcurrent"]')!.value, '8');
    assert.equal(document.querySelector('.models-cli-save-status')!.textContent, 'Changes save automatically.');
  });

  test('verifies completed sign-in without terminal navigation and ignores results after disposal', async () => {
    const signIns: AgentCliKind[] = [];
    let resolveList!: (rows: AgentCliStatus[]) => void;
    setCliPanelDepsForTests({
      list: async () => [cli('cursor', { authStatus: 'signed-out' })],
      launchSignIn: async (status) => { signIns.push(status.kind); return true; },
      verify: async kind => cli(kind, { authStatus: 'signed-in' }),
    });
    await mountCliPanel();
    const signIn = [...document.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent === 'Sign in');
    assert.ok(signIn);
    signIn.click();
    await tick();
    assert.deepEqual(signIns, ['cursor']);
    assert.match(document.body.textContent ?? '', /Cursor Agent is signed in/);
    assert.doesNotMatch(document.body.textContent ?? '', /opened in Terminal/);

    teardownCliPanel();
    setCliPanelDepsForTests({
      list: () => new Promise((resolve) => { resolveList = resolve; }),
    });
    const mounting = mountCliPanel();
    teardownCliPanel();
    resolveList([cli('claude')]);
    await mounting;
    assert.equal(document.querySelector('.models-cli-row'), null);
  });

  test('launches install through the terminal dependency', async () => {
    const installs: AgentCliKind[] = [];
    setCliPanelDepsForTests({
      list: async () => [cli('cursor', { installed: false, authStatus: 'signed-out' })],
      launchInstall: async (status) => { installs.push(status.kind); },
    });
    await mountCliPanel();
    const install = [...document.querySelectorAll<HTMLButtonElement>('button')]
      .find((button) => button.textContent === 'Install');
    assert.ok(install);
    install.click();
    await tick();
    assert.deepEqual(installs, ['cursor']);
    assert.match(document.body.textContent ?? '', /Cursor Agent install started in Terminal/);
  });

  test('onboarding uses inline browser sign-in and updates readiness automatically', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    let complete!: (value: import('../../src/models/agent-clis.ts').AgentCliLogin) => void;
    const requests: string[] = [];
    const changes: string[] = [];
    setCliPanelDepsForTests({
      list: async () => [cli('claude', { authStatus: 'signed-out', enabled: true })],
      verify: async kind => cli(kind, { authStatus: 'signed-in', enabled: true }),
      login: async (_kind, action) => {
        requests.push(action);
        if (action === 'poll') return new Promise(resolve => { complete = resolve; });
        return { id: 'attempt', state: 'waiting', verificationUrl: 'https://claude.ai/oauth/authorize',
          code: null, acceptsCode: true, error: null };
      },
    });
    await mountCliPanel({ container, showCommandInstructions: true,
      onStatusChange: rows => { if (rows[0]) changes.push(rows[0].authStatus); } });
    [...container.querySelectorAll('button')].find(button => button.textContent === 'Sign in')!.click();
    await tick();
    assert.equal(container.querySelector<HTMLElement>('.cli-sign-in')!.hidden, false);
    assert.equal(container.querySelector<HTMLElement>('.models-cli-settings__form')!.hidden, true);
    assert.doesNotMatch(container.querySelector('.models-cli-notice')!.textContent!, /terminal/i);
    complete({ id: 'attempt', state: 'signed-in', verificationUrl: null, code: null, acceptsCode: false, error: null });
    await tick();
    assert.equal(changes.at(-1), 'signed-in');
    assert.equal(container.querySelector<HTMLElement>('.models-cli-settings__form')!.hidden, false);
    assert.deepEqual(requests, ['start', 'poll']);
  });

  test('shows the verified account in the collapsed subscription row', async () => {
    setCliPanelDepsForTests({
      list: async () => [
        cli('claude', { authStatus: 'unknown' }),
        cli('codex', { authStatus: 'token' }),
        cli('cursor', { installed: false }),
      ],
      verify: async kind => cli(kind, { accountEmail: 'builder@example.com' }),
    });
    await mountCliPanel();
    await tick();
    const row = (kind: string) => document.querySelector(`[data-kind="${kind}"]`)!;
    assert.match(row('claude').querySelector('summary')!.textContent!, /builder@example\.com/);
    assert.match(row('codex').querySelector('summary')!.textContent!, /Using an API key/);
    const link = (kind: string) => [...row(kind).querySelectorAll('button')]
      .find(button => button.textContent === 'Software updates')!;
    assert.equal(link('claude').hidden, false);
    assert.equal(link('cursor').hidden, true);
  });

  test('macOS onboarding installs in place, prevents duplicates and verifies automatically', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    let finish!: () => void;
    let installs = 0;
    setCliPanelDepsForTests({
      list: async () => [cli('claude', { installed: false, installable: true, authStatus: 'signed-out' })],
      launchInstall: async () => { installs++; await new Promise<void>(resolve => { finish = resolve; }); },
      verify: async kind => cli(kind, { installable: true, authStatus: 'signed-out' }),
    });
    await mountCliPanel({ container, showCommandInstructions: true, onStatusChange() {} });
    const button = [...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Install')!;
    button.click();
    button.click();
    assert.equal(installs, 1);
    assert.equal(button.disabled, true);
    assert.equal(button.textContent, 'Installing…');
    finish();
    await tick();
    assert.match(container.textContent ?? '', /Claude Code is installed\. Sign in/);
    assert.doesNotMatch(container.textContent ?? '', /Run .* in your terminal/);
    assert.equal([...container.querySelectorAll<HTMLButtonElement>('button')].find(button => button.textContent === 'Sign in')!.hidden, false);
  });

  test('embedded onboarding shows commands without opening the hidden application terminal', async () => {
    let terminalLaunches = 0;
    const states: string[][] = [];
    const container = document.createElement('div');
    document.body.append(container);
    setCliPanelDepsForTests({
      list: async () => [cli('cursor', { installed: false, authStatus: 'signed-out' })],
      launchInstall: async () => { terminalLaunches += 1; },
    });
    await mountCliPanel({ container, showCommandInstructions: true,
      onStatusChange: (rows) => states.push(rows.map((row) => row.providerId)) });
    [...container.querySelectorAll<HTMLButtonElement>('button')].find((button) => button.textContent === 'Install')!.click();
    await tick();
    assert.equal(terminalLaunches, 0);
    assert.match(container.textContent ?? '', /Run .* in your terminal/);
    assert.deepEqual(states.at(-1), ['cursor-cli']);
    teardownCliPanel();
    assert.equal(container.childElementCount, 0);
  });
});
