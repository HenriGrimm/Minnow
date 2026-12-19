/** Fired on window when a chat found a subscription signed out; open Subscriptions panels re-read it. */
export const AGENT_CLI_AUTH_CHANGED_EVENT = 'minnow:agent-cli-auth-changed';

export type AgentCliKind = 'claude' | 'codex' | 'cursor' | 'antigravity';

export type AgentCliAuthStatus = 'signed-in' | 'token' | 'unknown' | 'signed-out';

// Keep only the fact that sign-in was verified, never account or credential data.
const knownSignIns = new Set<AgentCliKind>();
const signInKey = (kind: AgentCliKind) => `minnow.subscription.signedIn.v1:${kind}`;

export function rememberAgentCliSignIn(kind: AgentCliKind): void {
  knownSignIns.add(kind);
  try { window.localStorage.setItem(signInKey(kind), '1'); } catch {}
}

export function hasAgentCliSignedIn(kind: AgentCliKind): boolean {
  if (knownSignIns.has(kind)) return true;
  try { return window.localStorage.getItem(signInKey(kind)) === '1'; } catch { return false; }
}

export interface AgentCliLogin {
  id: string;
  state: 'starting' | 'waiting' | 'verifying' | 'signed-in' | 'failed' | 'cancelled';
  verificationUrl: string | null;
  code: string | null;
  acceptsCode: boolean;
  /** Account plans the CLI asks the user to pick from after browser approval. */
  choices?: Array<{ id: string; label: string }> | null;
  error: string | null;
}

export async function agentCliLoginRequest(
  kind: AgentCliKind,
  action: 'start' | 'poll' | 'cancel' | 'code' | 'choose',
  options: { id?: string; code?: string; choice?: string; signal?: AbortSignal } = {},
): Promise<AgentCliLogin> {
  const body = await requestJson<{ login: AgentCliLogin }>(
    `${cliUrl(kind, 'login')}${action === 'poll' ? `?id=${encodeURIComponent(options.id ?? '')}` : ''}`,
    { method: action === 'poll' ? 'GET' : 'POST', cache: 'no-store', signal: options.signal,
      ...(action === 'poll' ? {} : { headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, id: options.id, code: options.code, choice: options.choice }) }) },
  );
  return body.login;
}

export interface AgentCliUsageWindow {
  id: string;
  label: string;
  usedPercent: number;
  windowMinutes: number | null;
  resetsAt: string | null;
}

export interface AgentCliAccountUsage {
  kind: AgentCliKind;
  status: 'ready' | 'stale' | 'signed-out' | 'unsupported' | 'unavailable' | 'error';
  windows: AgentCliUsageWindow[];
  plan: string | null;
  credits?: { unlimited: boolean; balance: string | null };
  fetchedAt: string | null;
  checkedAt: string;
  retryAt: string | null;
  quotaLimits?: { label: string | null; resetsAt: string | null }[];
  message: string | null;
}

export const AGENT_CLI_USAGE_NAMES: Record<AgentCliKind, string> = { claude: 'Claude', codex: 'Codex', cursor: 'Cursor', antigravity: 'Antigravity' };

export function agentCliUsageKind(providerId: string | undefined): AgentCliKind | null {
  return providerId === 'codex-cli' ? 'codex' : providerId === 'claude-code-cli' ? 'claude'
    : providerId === 'cursor-agent-cli' ? 'cursor' : providerId === 'antigravity-cli' ? 'antigravity' : null;
}

export interface AgentCliStatus {
  kind: AgentCliKind;
  providerId: string;
  label: string;
  installed: boolean;
  installable?: boolean;
  authStatus: AgentCliAuthStatus;
  /** `rejected`: the CLI refused a chat for its login, so this account needs a new sign-in. */
  authReason?: 'rejected';
  accountEmail?: string;
  enabled: boolean;
  version?: string;
  binPath?: string;
  binPathOverride?: string;
  hasCliToken: boolean;
  allowUtilityRoles: boolean;
  maxConcurrent: number;
  maxBudgetUsd?: number;
  contextWindowTokens?: number;
  sessionMode: 'auto' | 'replay';
  interactive?: boolean;
  transport?: 'app-server' | 'stream-json' | 'claude-interactive' | 'acp' | 'replay';
  restartResumeSupported?: boolean;
  fallbackReason?: string;
  nativeCodingTools?: boolean;
  nativeCodingCapability?: { available: boolean; effective: 'minnow'; reason: string };
  installCommand: string;
  loginCommand: string;
  updateCommand: string;
  checkedAt: string;
  verifiedAt?: string;
}

export interface AgentCliSettingsPatch {
  nativeCodingTools?: boolean;
  interactive?: boolean;
  binPath?: string | null;
  allowUtilityRoles?: boolean;
  maxConcurrent?: number;
  maxBudgetUsd?: number | null;
  contextWindowTokens?: number | null;
}

interface AgentCliResponse {
  agentCli: AgentCliStatus;
}

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  const body = (await response.json().catch(() => ({}))) as T & { error?: string };
  if (!response.ok) {
    throw new Error(body.error?.trim() || `Agent CLI request failed (${response.status})`);
  }
  return body;
}

function cliUrl(kind: AgentCliKind, action: string): string {
  return `/api/models/agent-clis/${encodeURIComponent(kind)}/${action}`;
}

export async function fetchAgentCliAccountUsage(
  kind: AgentCliKind,
  options: { refresh?: boolean; signal?: AbortSignal } = {},
): Promise<AgentCliAccountUsage> {
  const body = await requestJson<{ usage: AgentCliAccountUsage }>(
    `${cliUrl(kind, 'usage')}${options.refresh ? '?refresh=1' : ''}`,
    { cache: 'no-store', signal: options.signal },
  );
  return body.usage;
}

export async function listAgentClis(signal?: AbortSignal): Promise<AgentCliStatus[]> {
  const body = await requestJson<{ agentClis?: AgentCliStatus[] }>('/api/models/agent-clis', {
    cache: 'no-store',
    signal,
  });
  const statuses = body.agentClis ?? [];
  for (const status of statuses) {
    if (status.authStatus === 'signed-in') rememberAgentCliSignIn(status.kind);
  }
  return statuses;
}

export type EnabledSubscriptionAuth = Pick<AgentCliStatus, 'kind' | 'label' | 'authStatus'>;

export async function checkEnabledSubscriptionAuth(signal?: AbortSignal): Promise<EnabledSubscriptionAuth[]> {
  const body = await requestJson<{ subscriptions: EnabledSubscriptionAuth[] }>('/api/models/agent-clis/auth-status', {
    cache: 'no-store',
    signal,
  });
  return body.subscriptions ?? [];
}

export interface AgentCliUpdateItem {
  kind: AgentCliKind;
  label: string;
  installedVersion: string | null;
  latestVersion: string | null;
  state: 'available' | 'current' | 'unavailable';
  /** False when installed but not turned on in Minnow: listed quietly, never counted. */
  enabled?: boolean;
}

export interface AgentCliUpdateCheck { items: AgentCliUpdateItem[]; checkedAt: number; installing?: AgentCliKind[] }

export async function checkAgentCliUpdates(refresh: boolean): Promise<AgentCliUpdateCheck | null> {
  const response = await fetch(`/api/models/agent-clis/updates${refresh ? '?refresh=1' : ''}`, {
    cache: 'no-store', signal: AbortSignal.timeout(20_000),
  });
  if (response.status === 403) return null;
  if (!response.ok) throw new Error('Could not check CLI updates.');
  return response.json();
}

export function installAgentCliUpdate(kind: AgentCliKind): Promise<{ installedVersion: string }> {
  return requestJson(cliUrl(kind, 'update'), { method: 'POST' });
}

/**
 * Ask the CLI for its sign-in state. `recheck` is the user's "Check sign-in" (or a
 * finished sign-in): it also lifts a refusal recorded from an earlier chat.
 */
export async function verifyAgentCli(
  kind: AgentCliKind,
  signal?: AbortSignal,
  options: { recheck?: boolean } = {},
): Promise<AgentCliStatus> {
  const body = await requestJson<AgentCliResponse>(cliUrl(kind, 'verify'), {
    method: 'POST',
    ...(options.recheck ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ recheck: true }) } : {}),
    signal,
  });
  if (body.agentCli?.authStatus === 'signed-in') rememberAgentCliSignIn(kind);
  return body.agentCli;
}

/** Close idle Minnow-owned CLI processes so the vendor updater can replace their files. */
export async function prepareAgentCliUpdate(
  kind: AgentCliKind,
  signal?: AbortSignal,
): Promise<AgentCliStatus> {
  const body = await requestJson<AgentCliResponse>(cliUrl(kind, 'prepare-update'), {
    method: 'POST',
    signal,
  });
  return body.agentCli;
}

export async function setAgentCliEnabled(
  kind: AgentCliKind,
  enabled: boolean,
  signal?: AbortSignal,
): Promise<AgentCliStatus> {
  const body = await requestJson<AgentCliResponse>(cliUrl(kind, 'enable'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ enabled }),
    signal,
  });
  return body.agentCli;
}

export async function updateAgentCliSettings(
  kind: AgentCliKind,
  settings: AgentCliSettingsPatch,
  signal?: AbortSignal,
): Promise<AgentCliStatus> {
  const body = await requestJson<AgentCliResponse>(cliUrl(kind, 'settings'), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(settings),
    signal,
  });
  return body.agentCli;
}
