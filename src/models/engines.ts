/**
 * Client for inference engines: which one runs a model, what it still needs, and
 * setting it up. The server decides (server/models/engine-resolver.js); nothing
 * here picks an engine.
 */

import { StreamEventSource as EventSource } from '../api/stream-event-source';
import { withSessionToken } from '../api/session-token.ts';
import type { EngineChoice } from './engine-ids.mjs';
import type { ModelDownloadFormat } from './api-client';

export type LocalEngine = Exclude<EngineChoice, 'auto'>;

export interface EnginePart {
  kind: 'runtime' | 'assistant';
  engine: LocalEngine;
  label: string;
  bytes: number | null;
  repo?: string;
}

/** What the installed Splash release says about a model family. */
export interface SplashFacts {
  unusable?: string[];
  kv_formats?: string[];
  activations?: string;
  context_tokens?: number;
  max_context_tokens?: number;
  vision?: boolean;
  experts?: boolean;
  recurrent_state?: boolean;
  draft_repo?: string;
}

export interface EngineResolution {
  engine: LocalEngine | null;
  requested: EngineChoice;
  requestedBy: 'load' | 'model' | 'default' | null;
  ready: boolean;
  code: string;
  reason: string;
  missing: EnginePart[];
  alternative: { engine: LocalEngine; ready: boolean; reason: string } | null;
  offer: { engine: 'splash'; family: string; verified: boolean; missing: EnginePart[] } | null;
  splash: {
    state: 'supported' | 'unsupported' | 'unavailable' | 'unchecked';
    reason: string | null;
    family: string | null;
    vision: boolean;
    visionNote: string | null;
    weightBytes: number | null;
    budgetBytes: number | null;
    assistantBytes: number | null;
    facts: SplashFacts | null;
  };
}

export interface SplashStatus {
  supported: boolean;
  reason: string | null;
  installed: boolean;
  damaged: boolean;
  damage: string | null;
  version: string | null;
  previousVersion: string | null;
  pinnedVersion: string;
  sizeBytes: number;
  downloadBytes: number;
  families: string[];
  job: { phase: 'installing' | 'completed' | 'failed'; percent: number; message: string; error: string | null } | null;
}

export interface EnginesOverview {
  default: EngineChoice;
  splash: SplashStatus;
  /** Only engines this computer can run. */
  engines: Array<{ id: LocalEngine; label: string; installed: boolean; version: string | null }>;
}

export interface DownloadPlan {
  filename?: string;
  engine: LocalEngine | null;
  compatibility: 'verified' | 'expected' | 'fallback' | 'unsupported';
  reason: string;
  family: string | null;
  modelBytes: number | null;
  assistantBytes: number;
  runtimeBytes: number;
  totalBytes: number | null;
  freeBytes: number | null;
  memoryBytes: number | null;
  fitsMemory: boolean | null;
  assistantRepo: string | null;
  note: string | null;
}

export interface EngineSetupJob {
  id: string;
  phase: 'running' | 'completed' | 'failed';
  message: string;
  receivedBytes: number;
  totalBytes: number;
  error: string | null;
}

/** An engine was installed, removed or chosen: every saved resolution is out of date. */
export const ENGINES_CHANGED_EVENT = 'minnow:engines-changed';

export function notifyEnginesChanged(): void {
  window.dispatchEvent(new window.CustomEvent(ENGINES_CHANGED_EVENT));
}

async function request<T>(url: string, init?: { method: string; body?: unknown; signal?: AbortSignal }): Promise<T> {
  const res = await fetch(url, {
    method: init?.method ?? 'GET',
    signal: init?.signal,
    ...(init?.body !== undefined ? { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(init.body) } : {}),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error(data?.error || `Request failed (HTTP ${res.status})`);
  return data as T;
}

export function fetchEngines(): Promise<EnginesOverview> {
  return request('/api/models/engines');
}

export function setDefaultEngine(engine: EngineChoice): Promise<EnginesOverview> {
  return request('/api/models/engines/default', { method: 'PUT', body: { engine } });
}

/** Models that could not be resolved are left out. */
export async function resolveModelEngines(libraryIds: string[]): Promise<Record<string, EngineResolution>> {
  if (!libraryIds.length) return {};
  const { engines } = await request<{ engines: Record<string, EngineResolution | { error: string }> }>(
    '/api/models/engines/resolve', { method: 'POST', body: { libraryIds } });
  return Object.fromEntries(Object.entries(engines).filter((row): row is [string, EngineResolution] => !('error' in row[1])));
}

export function resolveModelEngine(libraryId: string, engine?: EngineChoice): Promise<EngineResolution> {
  return request('/api/models/engines/resolve', { method: 'POST', body: { libraryId, ...(engine ? { engine } : {}) } });
}

/** Names of the parts a person agrees to when they accept `parts`. */
export function approvalFor(parts: EnginePart[]): string[] {
  return [...new Set(parts.map((part) => (part.kind === 'assistant' ? 'assistant' : part.engine)))];
}

export function setUpModelEngine(libraryId: string, parts: string[], engine?: EngineChoice): Promise<EngineResolution> {
  return request('/api/models/engines/setup', { method: 'POST', body: { libraryId, parts, ...(engine ? { engine } : {}) } });
}

export function cancelEngineSetup(libraryId: string): Promise<{ ok: boolean }> {
  return request('/api/models/engines/setup/cancel', { method: 'POST', body: { libraryId } });
}

export function subscribeEngineSetup(onEvent: (job: EngineSetupJob) => void): () => void {
  const source = new EventSource(withSessionToken('/api/models/engines/setup/stream'));
  source.onmessage = (msg) => {
    try {
      onEvent(JSON.parse(msg.data) as EngineSetupJob);
    } catch {}
  };
  return () => source.close();
}

export type SplashAction = 'install' | 'repair' | 'rollback' | 'uninstall' | 'recheck';

export function runSplashAction(action: SplashAction): Promise<SplashStatus> {
  return request(`/api/models/engines/splash/${action}`, { method: 'POST', body: {} });
}

export function fetchSplashNotices(): Promise<{ version: string; license: string; notices: string }> {
  return request('/api/models/engines/splash/notices');
}

export function fetchDownloadPlan(
  target: { repoId: string; filename?: string; format: ModelDownloadFormat },
  signal?: AbortSignal,
): Promise<DownloadPlan> {
  const query = new URLSearchParams({ repo: target.repoId, format: target.format });
  if (target.filename) query.set('file', target.filename);
  return request(`/api/models/download-plan?${query}`, { method: 'GET', signal });
}
