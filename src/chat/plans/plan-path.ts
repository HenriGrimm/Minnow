/** Prefix for plan paths (workspace-relative, forward slashes). */
export const PLANS_PREFIX = 'documentation/plans/';

/** Canonical lowercase prefix for workspace-relative plan roots. */
const PLANS_PREFIX_LOWER = PLANS_PREFIX.toLowerCase();

/**
 * Builds canonical `documentation/plans/...` path or null when not under plans/*.md.
 */
function toCanonicalPlanPath(path: string): string | null {
  const trimmed = path.trim().replace(/\\/g, '/');
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  if (!lower.endsWith('.md')) return null;
  if (!lower.startsWith(PLANS_PREFIX_LOWER)) return null;
  return PLANS_PREFIX + trimmed.slice(PLANS_PREFIX_LOWER.length);
}

/**
 * Returns a normalized persisted path, or undefined when invalid or not an executable plan.
 */
export function normalizePlanPath(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const canonical = toCanonicalPlanPath(raw);
  if (!canonical) return undefined;
  if (canonical.startsWith(`${PLANS_PREFIX}references/`)) return undefined;
  if (canonical.startsWith(`${PLANS_PREFIX}verification/`)) return undefined;
  return canonical;
}

/** True for a Markdown plan path, excluding reference and verification artifacts. */
export function isPlanPath(path: string): boolean {
  return normalizePlanPath(path) !== undefined;
}
