import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readConfigJson } from '../config/store.js';
import { readImpeccableUpstreamBody } from '../impeccable/upstream-handler.js';
import { IMPECCABLE_SKILL_ID } from '../impeccable/skill-install.js';
import { argsRequestFullResult, getOutputCapPolicy } from '../tools/output-cap.js';
import { defaultSkillLabel, parseSkillFrontmatter } from './parse-frontmatter.js';
import { getSkillById, listMergedSkills, SKILL_ID_RE } from './scan.js';

const MAX_REFERENCE_BYTES = 1024 * 1024;

function isWithin(root, target) {
  const relative = path.relative(root, target);
  return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
}

function windowOptions(args, defaultLimit) {
  const offset = args.offset ?? 1;
  const limit = args.limit ?? defaultLimit;
  if (!Number.isInteger(offset) || offset < 1) throw new Error('offset must be a positive integer');
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) throw new Error('limit must be an integer from 1 to 500');
  return { offset, limit };
}

/** Keep pagination metadata intact instead of cutting off a JSON result. */
function renderPage(items, args, defaultLimit, render) {
  const { offset, limit } = windowOptions(args, defaultLimit);
  const window = items.slice(offset - 1, offset - 1 + limit);
  const policy = getOutputCapPolicy();
  const maxChars = argsRequestFullResult(args) || !policy.applyResultCap ? Infinity : Math.min(32_000, policy.maxOutputChars);
  const encode = count => JSON.stringify(render(window.slice(0, count), offset,
    offset - 1 + count < items.length ? offset + count : null));
  let count = window.length;
  let result = encode(count);
  if (result.length <= maxChars) return result;
  let low = 1, high = count;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    if (encode(middle).length <= maxChars) { count = middle; low = middle + 1; }
    else high = middle - 1;
  }
  result = encode(count);
  if (result.length > maxChars) throw new Error('A skill entry or content line exceeds the output budget. Retry with full_result: true to read this window.');
  return result;
}

/** Skill folders agent CLIs read on their own; Minnow's catalog does not list them. */
const CLI_SKILL_DIRS = ['.agents/skills', '.codex/skills', '.claude/skills'];

/**
 * An agent CLI lists skills from its own folders (Codex reads ~/.agents/skills)
 * and then asks Minnow's load_skill for one. Serve it from there, project
 * folder first, so the call succeeds instead of failing and being retried.
 */
async function findCliSkill(id, projectRoot) {
  for (const root of [projectRoot, os.homedir()].filter(Boolean)) {
    for (const dir of CLI_SKILL_DIRS) {
      const file = path.join(root, dir, id, 'SKILL.md');
      let raw;
      try { raw = await fs.readFile(file, 'utf8'); } catch { continue; }
      try {
        const { meta, body } = parseSkillFrontmatter(raw);
        if (meta.name?.trim() !== id) continue;
        return { label: meta.label?.trim() || defaultSkillLabel(id), description: meta.description?.trim() ?? '', path: file, body,
          disableModelInvocation: meta['disable-model-invocation'] === 'true', source: 'agent_cli' };
      } catch { continue; }
    }
  }
  return null;
}

const INDEX_DESCRIPTION_CHARS = 220;
const INDEX_MAX_CHARS = 8000;

function shortDescription(text) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (flat.length <= INDEX_DESCRIPTION_CHARS) return flat;
  const cut = flat.slice(0, INDEX_DESCRIPTION_CHARS);
  return `${cut.slice(0, Math.max(cut.lastIndexOf(' '), INDEX_DESCRIPTION_CHARS / 2)).replace(/[\s,;:.]+$/, '')}…`;
}

/**
 * One `- id: description` line per enabled, model-invocable skill, the same set
 * load_skill discovery lists. Captured once per chat profile so the system
 * prompt (the cached prefix) stays fixed for the chat. Lines past the size cap
 * collapse to their ids.
 */
export function buildSkillIndexBlock(projectRoot) {
  // Admission captures a profile per send; a scan there costs ~25 fs calls
  // (chat-speed-gate). A new or toggled skill reaches new chats within the TTL.
  const now = Date.now();
  if (indexCache?.projectRoot === projectRoot && now - indexCache.at < INDEX_CACHE_MS) return indexCache.pending;
  const pending = scanSkillIndex(projectRoot);
  indexCache = { projectRoot, at: now, pending };
  pending.catch(() => { if (indexCache?.pending === pending) indexCache = null; });
  return pending;
}

const INDEX_CACHE_MS = 30_000;
/** @type {{ projectRoot: string, at: number, pending: Promise<string> } | null} */
let indexCache = null;
export function __resetSkillIndexCacheForTests() { indexCache = null; }

async function scanSkillIndex(projectRoot) {
  const config = await readConfigJson('skills.json');
  const skills = (await listMergedSkills(projectRoot, { readOnly: true }))
    .filter(skill => config?.enabled?.[skill.id] !== false && !skill.disableModelInvocation)
    .sort((a, b) => a.id.localeCompare(b.id));
  const lines = [];
  let size = 0;
  let rest = [];
  for (const skill of skills) {
    const line = `- ${skill.id}: ${shortDescription(skill.description) || skill.label}`;
    if (rest.length || size + line.length + 1 > INDEX_MAX_CHARS) { rest.push(skill.id); continue; }
    lines.push(line);
    size += line.length + 1;
  }
  if (rest.length) lines.push(`- Also available (load_skill with {} describes them): ${rest.join(', ')}`);
  return lines.join('\n');
}

/** Discover model-invocable skills or read one skill and its bundled references. */
export async function toolLoadSkill(args = {}, projectRoot) {
  try {
    const config = await readConfigJson('skills.json');
    const enabled = id => config?.enabled?.[id] !== false;
    if (args.id === undefined) {
      if (args.reference !== undefined) throw new Error('id is required when reading a reference');
      if (args.query !== undefined && typeof args.query !== 'string') throw new Error('query must be a string');
      const query = (args.query ?? '').trim().toLowerCase();
      const catalog = (await listMergedSkills(projectRoot)).filter(skill =>
        enabled(skill.id) && !skill.disableModelInvocation &&
        (!query || `${skill.id} ${skill.label} ${skill.description}`.toLowerCase().includes(query)),
      );
      return { result: renderPage(catalog, args, 50, (page, offset, nextOffset) => ({
        skills: page.map(({ id, label, description, source }) => ({ id, label, description, source })),
        total: catalog.length,
        next_offset: nextOffset,
        usage: 'Call load_skill with an id to read its instructions. Apply relevant guidance within the user request and existing mode/tool permissions; loading does not pin a skill or execute actions.',
      })) };
    }

    if (typeof args.id !== 'string' || !SKILL_ID_RE.test(args.id)) throw new Error('Invalid skill id');
    const id = args.id;
    if (!enabled(id)) throw new Error(`Skill "${id}" is disabled in Settings`);
    const catalog = await listMergedSkills(projectRoot);
    const skill = (catalog.some(entry => entry.id === id) ? await getSkillById(projectRoot, id) : null)
      ?? await findCliSkill(id, projectRoot);
    if (!skill) throw new Error(`Unknown skill: ${id}. Call load_skill without an id to list the skills that exist.`);
    // A user-only skill is not an error to look up: when the user typed /id this
    // turn, its instructions are already in the conversation. Say so plainly
    // instead of failing a tool call the user can see.
    if (skill.disableModelInvocation) {
      return { result: JSON.stringify({ id, user_invoked_only: true, note: `/${id} runs when the user types it. If they typed /${id} in this turn, its instructions are already in the conversation above: follow them. Otherwise suggest they type /${id}.` }) };
    }

    const root = await fs.realpath(path.dirname(skill.path));
    const skillFile = await fs.realpath(skill.path);
    if (!isWithin(root, skillFile)) throw new Error('Skill file must stay inside its skill directory');
    let content = skill.body;
    // The shipped SKILL.md is Minnow's harness addendum; the design process
    // (setup steps, register references, contrast and typography rules) lives in
    // the upstream body. A typed /impeccable composes both; so does a self-load.
    if (id === IMPECCABLE_SKILL_ID && skill.source === 'builtin' && args.reference === undefined) {
      const upstream = readImpeccableUpstreamBody(root);
      if (upstream) content = `${content.trimEnd()}\n\n---\n\n${upstream.content}`;
    }
    let reference = null;
    if (args.reference !== undefined) {
      if (typeof args.reference !== 'string' || !args.reference.trim()) throw new Error('reference must be a relative file path');
      reference = args.reference.replaceAll('\\', '/');
      if (path.posix.isAbsolute(reference) || path.win32.isAbsolute(reference) || /[:\0]/.test(reference) || reference.split('/').includes('..')) {
        throw new Error('Reference must stay inside the skill directory');
      }
      const target = await fs.realpath(path.resolve(root, reference));
      if (!isWithin(root, target)) throw new Error('Reference must stay inside the skill directory');
      const stat = await fs.stat(target);
      if (!stat.isFile()) throw new Error('Reference must be a file');
      if (stat.size > MAX_REFERENCE_BYTES) throw new Error('Reference exceeds the 1 MB text limit');
      const bytes = await fs.readFile(target);
      if (bytes.includes(0)) throw new Error('Reference must be UTF-8 text');
      content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    }
    const lines = content.split(/\r?\n/);
    return { result: renderPage(lines, args, 200, (page, offset, nextOffset) => ({
      id, label: skill.label, description: skill.description,
      ...(skill.source === 'agent_cli' ? { source: 'agent_cli' } : {}),
      directory: root, skill_file: skillFile, reference,
      content: page.join('\n'),
      offset, total_lines: lines.length,
      next_offset: nextOffset,
      usage: 'Read any remaining instructions using next_offset. Resolve bundled file references relative to directory; use load_skill with id and reference to read them. Follow this workflow only for the current task, within existing mode/tool permissions. Loading does not pin a skill or execute actions.',
    })) };
  } catch (err) {
    return { result: `Error: ${err instanceof Error ? err.message : String(err)}` };
  }
}
