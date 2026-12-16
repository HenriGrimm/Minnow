/**
 * Built-in preview browser settings from config.json → `browser`.
 *
 * There is no origin allowlist: the system permission level decides each
 * navigation (see `src/lib/permissions.mjs`), so every web origin is admitted.
 */

import { pickPatchedFields } from './meta-block-save';

export interface BrowserMeta {
  enabled: boolean;
  allowNavigate: boolean;
  allowedOriginPatterns: string[];
  /** When true, reopen persisted preview tabs on boot (default on). */
  restoreBrowserTabs: boolean;
  /** Keep each chat agent's private browser sign-ins and tabs between runs (default on). */
  rememberAgentSessions: boolean;
}

export const DEFAULT_BROWSER_META: BrowserMeta = {
  enabled: true,
  allowNavigate: true,
  allowedOriginPatterns: ['http://*', 'https://*'],
  restoreBrowserTabs: true,
  rememberAgentSessions: true,
};

let cached: BrowserMeta | null = null;
let metaLoaded = false;
let loadPromise: Promise<BrowserMeta> | null = null;

/** Coerce API payload into a browser config block. */
export function normalizeBrowserMeta(raw: unknown): BrowserMeta {
  if (!raw || typeof raw !== 'object') {
    return {
      ...DEFAULT_BROWSER_META,
      allowedOriginPatterns: [...DEFAULT_BROWSER_META.allowedOriginPatterns],
    };
  }
  const row = raw as Record<string, unknown>;
  const base: BrowserMeta = {
    ...DEFAULT_BROWSER_META,
    allowedOriginPatterns: [...DEFAULT_BROWSER_META.allowedOriginPatterns],
  };
  if (typeof row.enabled === 'boolean') base.enabled = row.enabled;
  if (typeof row.allowNavigate === 'boolean') base.allowNavigate = row.allowNavigate;
  if (typeof row.restoreBrowserTabs === 'boolean') base.restoreBrowserTabs = row.restoreBrowserTabs;
  if (typeof row.rememberAgentSessions === 'boolean') base.rememberAgentSessions = row.rememberAgentSessions;
  return base;
}

/** Load browser prefs from GET /api/config/meta. */
export async function loadBrowserMeta(): Promise<BrowserMeta> {
  if (cached) return cached;
  if (loadPromise) return loadPromise;

  loadPromise = (async (): Promise<BrowserMeta> => {
    try {
      const res = await fetch('/api/config/meta', { cache: 'no-store' });
      if (!res.ok) {
        cached = normalizeBrowserMeta(null);
        return cached;
      }
      const meta = (await res.json()) as { browser?: unknown };
      cached = normalizeBrowserMeta(meta.browser);
      return cached;
    } catch {
      cached = normalizeBrowserMeta(null);
      return cached;
    } finally {
      metaLoaded = true;
      loadPromise = null;
    }
  })();

  return loadPromise;
}

/** Persist partial browser block via PUT /api/config/meta. */
export async function saveBrowserMeta(patch: Partial<BrowserMeta>): Promise<void> {
  const current = await loadBrowserMeta();
  const next: BrowserMeta = {
    enabled: patch.enabled ?? current.enabled,
    allowNavigate: patch.allowNavigate ?? current.allowNavigate,
    allowedOriginPatterns:
      patch.allowedOriginPatterns ?? [...current.allowedOriginPatterns],
    restoreBrowserTabs: patch.restoreBrowserTabs ?? current.restoreBrowserTabs,
    rememberAgentSessions: patch.rememberAgentSessions ?? current.rememberAgentSessions,
  };
  const response = await fetch('/api/config/meta', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    // Only the changed fields: the server merges the rest from what it has.
    body: JSON.stringify({ browser: pickPatchedFields(next, patch) }),
  });
  if (!response.ok) throw new Error('Could not save browser settings');
  cached = next;
}

/** Cached value for settings UI (call loadBrowserMeta during init). */
export function getBrowserMetaCached(): BrowserMeta {
  return cached ?? normalizeBrowserMeta(null);
}

export function isBrowserMetaLoaded(): boolean {
  return metaLoaded;
}

export function invalidateBrowserMetaCache(): void {
  cached = null;
  metaLoaded = false;
  loadPromise = null;
}
