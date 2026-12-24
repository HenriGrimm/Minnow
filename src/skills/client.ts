/**
 * Fetch skills catalog from server; fall back to built-in manifest when offline.
 */

import { isLocalServerAvailable } from '../tools/config';
import builtinManifest from './builtin-manifest.json';
import { isSkillEnabled } from './config';
import { mergeSkillLists } from './loader';
import { parseSlashCommand, type ParsedSlashCommand } from './parse-slash';
import type { SkillDetail, SkillListItem } from './types';

/** Vite expands these literal globs at build time. Node tests read the files directly. */
async function loadBuiltinSkillRaw(id: string): Promise<string | null> {
  if (import.meta.env?.MODE) {
    const modules = import.meta.glob<string>('./*/SKILL.md', { query: '?raw', import: 'default' });
    return modules[`./${id}/SKILL.md`]?.() ?? null;
  }

  if (typeof process !== 'undefined' && process.env.MINNOW_TEST === '1') {
    const { readFile } = await import('node:fs/promises');
    const { dirname, join } = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const skillPath = join(dirname(fileURLToPath(import.meta.url)), id, 'SKILL.md');
    try {
      return await readFile(skillPath, 'utf8');
    } catch {
      return null;
    }
  }

  return null;
}

interface SkillsListResponse {
  skills: SkillListItem[];
}

interface SkillDetailResponse {
  skill: SkillDetail;
}

let skillCatalog: SkillListItem[] | undefined;
const detailCache = new Map<string, SkillDetail>();

/** Built-in list from generated manifest (dev without server). */
function getBuiltinListFromManifest(): SkillListItem[] {
  const manifest = builtinManifest as { skills: SkillListItem[] };
  return manifest.skills.map((s) => ({ ...s, source: 'builtin' as const }));
}

/** Catalog rows that are enabled in settings (default: enabled). */
function filterEnabledSkills(skills: readonly SkillListItem[]): SkillListItem[] {
  return skills.filter((skill) => isSkillEnabled(skill.id));
}

/** Current merged catalog (built-in + user when server available). */
export function getSkillCatalog(): readonly SkillListItem[] {
  return filterEnabledSkills(getAllSkillCatalog());
}

/** Full catalog including disabled skills (settings UI). */
/** Turn clamp a skill applies (`access:` front matter), or null. */
export function getSkillTurnClamp(id: string | null | undefined): 'read-only' | 'plans' | 'lead' | null {
  if (!id) return null;
  const row = getAllSkillCatalog().find((s) => s.id === id) ?? getBuiltinListFromManifest().find((s) => s.id === id);
  return row?.access === 'read-only' || row?.access === 'plans' || row?.access === 'lead' ? row.access : null;
}

export function getAllSkillCatalog(): readonly SkillListItem[] {
  return skillCatalog ??= getBuiltinListFromManifest();
}

/** Refresh catalog from GET /api/skills or manifest-only fallback. */
export async function refreshSkillCatalog(): Promise<void> {
  detailCache.clear();

  const builtin = getBuiltinListFromManifest();

  if (!isLocalServerAvailable()) {
    skillCatalog = mergeSkillLists(builtin, []);
    return;
  }

  try {
    const res = await fetch('/api/skills');
    if (!res.ok) {
      skillCatalog = mergeSkillLists(builtin, []);
      return;
    }
    const data = (await res.json()) as SkillsListResponse;
    skillCatalog = Array.isArray(data.skills) ? data.skills : mergeSkillLists(builtin, []);
  } catch {
    skillCatalog = mergeSkillLists(builtin, []);
  }
}

/**
 * The skill a message invokes. A `/word` that names no skill is ordinary text.
 * The catalog is read again before deciding that, so a skill added since it was
 * loaded still runs.
 */
export async function parseSkillInvocation(text: string): Promise<ParsedSlashCommand> {
  const isKnown = (id: string) => getAllSkillCatalog().some((skill) => skill.id === id);
  const typed = parseSlashCommand(text).skillId;
  if (typed && !isKnown(typed)) await refreshSkillCatalog();
  return parseSlashCommand(text, isKnown);
}

/** Fetch full skill body by id (cached). */
export async function fetchSkillById(id: string): Promise<SkillDetail | null> {
  const cached = detailCache.get(id);
  if (cached && !id.startsWith('plugin-')) return cached;

  const inCatalog = getAllSkillCatalog().find((s) => s.id === id);
  if (!inCatalog || !isSkillEnabled(id)) return null;

  if (!isLocalServerAvailable()) {
    if (inCatalog.source !== 'builtin') {
      return null;
    }
    const raw = await loadBuiltinSkillRaw(id);
    if (!raw) return null;
    try {
      const { parseSkillFrontmatter, defaultSkillLabel } = await import('./parse-frontmatter');
      const { meta, body } = parseSkillFrontmatter(raw);
      const detail: SkillDetail = {
        id,
        label: meta.label?.trim() || defaultSkillLabel(id),
        description: meta.description.trim(),
        source: 'builtin',
        disableModelInvocation: meta['disable-model-invocation'] === 'true',
        ...(meta.access === 'read-only' || meta.access === 'plans' || meta.access === 'lead' ? { access: meta.access } : {}),
        ...(meta.goal?.trim() ? { goal: meta.goal.trim().slice(0, 4000) } : {}),
        body,
        raw,
      };
      detailCache.set(id, detail);
      return detail;
    } catch {
      return null;
    }
  }

  try {
    const res = await fetch(`/api/skills/${encodeURIComponent(id)}`);
    if (!res.ok) return null;
    const data = (await res.json()) as SkillDetailResponse;
    if (!data.skill?.body) return null;
    detailCache.set(id, data.skill);
    return data.skill;
  } catch {
    return null;
  }
}

/** Resolve active skill for send (null if unknown). */
export async function resolveActiveSkill(skillId: string): Promise<SkillDetail | null> {
  return fetchSkillById(skillId);
}
