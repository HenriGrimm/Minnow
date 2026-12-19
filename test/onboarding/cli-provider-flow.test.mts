import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Window } from 'happy-dom';
import { installHappyDomGlobals } from '../os/dom-helpers.mts';
import { providerCliStep, isOnboardingCliReady } from '../../src/onboarding/steps/cli.ts';
import { modelPickStep } from '../../src/onboarding/steps/model.ts';
import { buildOnboardingContext, createDefaultOnboardingState } from '../../src/onboarding/state-core.ts';
import { mountCliPanel, setCliPanelDepsForTests, teardownCliPanel } from '../../src/ui/models/cli-panel.ts';
import type { AgentCliStatus } from '../../src/models/agent-clis.ts';

function cli(patch: Partial<AgentCliStatus> = {}): AgentCliStatus {
  return { kind: 'codex', providerId: 'codex-cli', label: 'Codex CLI', installed: true,
    authStatus: 'signed-in', enabled: false, hasCliToken: false, allowUtilityRoles: false,
    maxConcurrent: 1, sessionMode: 'auto', installCommand: 'install', loginCommand: 'login',
    checkedAt: '', ...patch };
}

test('only installed, enabled and authenticated CLIs are ready', () => {
  assert.equal(isOnboardingCliReady(cli({ enabled: true })), true);
  assert.equal(isOnboardingCliReady(cli({ enabled: true, authStatus: 'token' })), true);
  for (const patch of [{ installed: false }, { enabled: false }, { authStatus: 'unknown' }, { authStatus: 'signed-out' }]) {
    assert.equal(isOnboardingCliReady(cli({ enabled: true, ...patch } as Partial<AgentCliStatus>)), false);
  }
});

test('CLI detection failure can retry and authentication updates remove a provider from progression', async () => {
  const win = new Window();
  installHappyDomGlobals(win);
  globalThis.FormData = win.FormData as unknown as typeof FormData;
  const container = document.createElement('div');
  document.body.append(container);
  const ctx = buildOnboardingContext(createDefaultOnboardingState(), { serverAvailable: true, configServerAvailable: true });
  ctx.providerPath = 'cli';
  let enabled = false;
  let attempts = 0;
  const actions = { next() {}, back() {}, skip() {}, patchContext(patch: any) { Object.assign(ctx, patch); },
    setPrimaryEnabled(value: boolean) { enabled = value; }, setPrimaryLabel() {}, stepIndex: 4, totalSteps: 12 };
  setCliPanelDepsForTests({ list: async () => {
    if (++attempts === 1) throw new Error('server unavailable');
    return [cli({ enabled: true, verifiedAt: '2026-11-13T00:00:00.000Z' })];
  }, verify: async () => cli({ enabled: true, authStatus: 'signed-out' }),
  usage: async () => ({ kind: 'codex', status: 'unavailable', windows: [], plan: null, fetchedAt: null,
    checkedAt: '', retryAt: null, message: null }) });
  const cleanup = providerCliStep.render(container, ctx, actions);
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(enabled, false);
    assert.match(container.textContent!, /Scan again to retry/);
    container.querySelector<HTMLButtonElement>('.models-cli-header > button')!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(enabled, true);
    container.querySelector<HTMLButtonElement>('.models-cli-header > button')!.click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(enabled, false);
    assert.equal(ctx.providerId, null);
  } finally {
    if (typeof cleanup === 'function') cleanup();
    setCliPanelDepsForTests(null);
    win.close();
  }
});

test('CLI onboarding waits for an enabled verified agent and restores its provider for model picking', async () => {
  const win = new Window();
  installHappyDomGlobals(win);
  globalThis.FormData = win.FormData as unknown as typeof FormData;
  const container = document.createElement('div');
  document.body.append(container);
  const ctx = buildOnboardingContext(createDefaultOnboardingState(), { serverAvailable: true, configServerAvailable: true });
  ctx.providerPath = 'cli';
  let enabled = false;
  const actions = { next() {}, back() {}, skip() {}, patchContext(patch: any) { Object.assign(ctx, patch); },
    setPrimaryEnabled(value: boolean) { enabled = value; }, setPrimaryLabel() {}, stepIndex: 4, totalSteps: 12 };
  setCliPanelDepsForTests({ list: async () => [cli()], setEnabled: async () => cli({ enabled: true }),
    usage: async () => ({ kind: 'codex', status: 'unavailable', windows: [], plan: null, fetchedAt: null,
      checkedAt: '', retryAt: null, message: null }) });
  const cleanup = providerCliStep.render(container, ctx, actions);
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(enabled, false);
    const toggle = container.querySelector<HTMLInputElement>('input[aria-label="Enable Codex CLI provider"]')!;
    assert.ok(toggle);
    toggle.checked = true;
    toggle.dispatchEvent(new win.Event('change'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(enabled, true);
    assert.equal(ctx.providerId, 'codex-cli');
    await providerCliStep.commit(ctx);
    ctx.state.steps['provider-choice'] = { done: true, data: { path: 'cli' } };
    const restored = buildOnboardingContext(ctx.state, { serverAvailable: true, configServerAvailable: true });
    assert.equal(restored.providerPath, 'cli');
    assert.equal(restored.providerId, 'codex-cli');
    assert.equal(modelPickStep.isApplicable(restored), true);
    if (typeof cleanup === 'function') cleanup();
    ctx.modelId = 'saved-model';
    setCliPanelDepsForTests({ list: async () => [
      cli({ kind: 'claude', providerId: 'claude-code-cli', label: 'Claude Code', enabled: true }),
      cli({ enabled: true }),
    ], usage: async () => ({ kind: 'codex', status: 'unavailable', windows: [], plan: null, fetchedAt: null,
      checkedAt: '', retryAt: null, message: null }) });
    const restoredCleanup = providerCliStep.render(container, ctx, actions);
    try {
      assert.equal(ctx.providerId, 'codex-cli', 'initial loading must retain the saved binding');
      assert.equal(ctx.modelId, 'saved-model');
      await new Promise((resolve) => setTimeout(resolve, 0));
      const pressed = [...container.querySelectorAll<HTMLButtonElement>('.mn-onboarding-cli-use')]
        .filter((button) => button.getAttribute('aria-pressed') === 'true').map((button) => button.getAttribute('aria-label'));
      assert.deepEqual(pressed, ['Use Codex CLI']);
      assert.equal(ctx.modelId, 'saved-model', 'status refresh must not clear the existing model');
    } finally {
      if (typeof restoredCleanup === 'function') restoredCleanup();
    }
  } finally {
    if (typeof cleanup === 'function') cleanup();
    setCliPanelDepsForTests(null);
    win.close();
  }
});

const noUsage = async () => ({ kind: 'codex' as const, status: 'unavailable' as const, windows: [], plan: null,
  fetchedAt: null, checkedAt: '', retryAt: null, message: null });

function setupStep(win: Window) {
  installHappyDomGlobals(win);
  globalThis.FormData = win.FormData as unknown as typeof FormData;
  const container = document.createElement('div');
  document.body.append(container);
  const ctx = buildOnboardingContext(createDefaultOnboardingState(), { serverAvailable: true, configServerAvailable: true });
  ctx.providerPath = 'cli';
  const state = { enabled: false };
  const actions = { next() {}, back() {}, skip() {}, patchContext(patch: any) { Object.assign(ctx, patch); },
    setPrimaryEnabled(value: boolean) { state.enabled = value; }, setPrimaryLabel() {}, stepIndex: 1, totalSteps: 3 };
  return { container, ctx, actions, state };
}

test('the Subscriptions step shows one heading and one intro; the Models page keeps its own', async () => {
  const win = new Window();
  const { container, ctx, actions } = setupStep(win);
  setCliPanelDepsForTests({ list: async () => [cli()], usage: noUsage });
  const cleanup = providerCliStep.render(container, ctx, actions);
  const models = document.createElement('div');
  document.body.append(models);
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual([...container.querySelectorAll('h2')].map((h) => h.textContent), ['Subscriptions']);
    assert.equal(container.querySelectorAll('.models-lead').length, 0);
    assert.deepEqual([...container.querySelectorAll('.mn-onboarding-step-desc')].map((p) => p.textContent),
      ['Sign in with Claude Code, Codex, Cursor or Antigravity, then turn on the one you want to use.']);
    if (typeof cleanup === 'function') cleanup();
    await mountCliPanel({ container: models, onStatusChange() {} });
    assert.deepEqual([...models.querySelectorAll('h2')].map((h) => h.textContent), ['Subscriptions']);
    assert.equal(models.querySelectorAll('.models-lead').length, 1);
    assert.equal(models.classList.contains('models-cli--setup'), false);
  } finally {
    teardownCliPanel();
    setCliPanelDepsForTests(null);
    win.close();
  }
});

test('Use turns a signed-in agent on and makes it the agent for new chats', async () => {
  const win = new Window();
  const { container, ctx, actions, state } = setupStep(win);
  const enabledKinds: string[] = [];
  setCliPanelDepsForTests({
    list: async () => [cli(), cli({ kind: 'cursor', providerId: 'cursor-cli', label: 'Cursor Agent', authStatus: 'signed-out' })],
    setEnabled: async (kind) => { enabledKinds.push(kind); return cli({ enabled: true }); },
    usage: noUsage,
  });
  const cleanup = providerCliStep.render(container, ctx, actions);
  try {
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(container.querySelector('.mn-onboarding-cli-panel')?.classList.contains('models-cli--setup'), true);
    const uses = () => [...container.querySelectorAll<HTMLButtonElement>('.mn-onboarding-cli-use')];
    assert.deepEqual(uses().map((button) => button.getAttribute('aria-label')), ['Use Codex CLI']);
    assert.equal(state.enabled, false);
    uses()[0].click();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.deepEqual(enabledKinds, ['codex']);
    assert.equal(ctx.providerId, 'codex-cli');
    assert.equal(state.enabled, true);
    assert.equal(uses()[0].getAttribute('aria-pressed'), 'true');
  } finally {
    if (typeof cleanup === 'function') cleanup();
    setCliPanelDepsForTests(null);
    win.close();
  }
});

