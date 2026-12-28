/** Claude Code: one JSONL file per chat in `~/.claude/projects/<folder>/<session>.jsonl`. */
import { randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { appendRecords, readEdges, readRecords } from './lines.js';
import { commandResult, createTranscriptBuilder, relativePath } from './transcript.js';

const SESSION_FILE = /^[0-9a-f]{8}-[0-9a-f-]{27}\.jsonl$/i;
/** Lists the agent keeps for itself. Their state is not a message, and Minnow has its own. */
const SKIPPED_TOOLS = new Set(['TodoWrite', 'TodoRead', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'ToolSearch']);

/** How the turns Minnow adds are marked, and how Minnow's own tools are named there. */
const FROM_MINNOW = 'minnow', TOOL_PREFIX = 'mcp__minnow__';

const configRoot = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
const root = () => path.join(configRoot(), 'projects');

export async function listFiles() {
  const folders = await fsp.readdir(root(), { withFileTypes: true }).catch(() => []);
  const lists = await Promise.all(folders.filter(entry => entry.isDirectory()).map(async folder => {
    const dir = path.join(root(), folder.name);
    const names = await fsp.readdir(dir).catch(() => []);
    return names.filter(name => SESSION_FILE.test(name)).map(name => ({ sessionId: name.slice(0, -'.jsonl'.length), file: path.join(dir, name) }));
  }));
  return lists.flat();
}

export const recognizes = record => typeof record.sessionId === 'string' && typeof record.type === 'string';

function blocks(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return Array.isArray(content) ? content.filter(block => block && typeof block === 'object') : [];
}

const tag = (text, name) => new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(text)?.[1].trim() ?? '';

/** What the person typed, without the notes Claude Code adds around it. */
export function typedText(raw) {
  const text = raw.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
  if (text.startsWith('<command-')) return [tag(text, 'command-name'), tag(text, 'command-args')].filter(Boolean).join(' ');
  if (text.startsWith('<bash-input>')) return `!${tag(text, 'bash-input')}`;
  if (/^(?:<local-command-|<bash-std|<task-notification>|\[Request interrupted by user|Caveat: The messages below were generated)/.test(text)) return '';
  return text;
}

function isTyped(record) {
  return record.type === 'user' && !record.isSidechain && !record.isMeta && !record.isCompactSummary && !record.isVisibleInTranscriptOnly;
}

function userText(record) {
  return blocks(record.message?.content).map(block => {
    if (block.type === 'text') return typedText(String(block.text ?? ''));
    return block.type === 'image' ? '[Image not imported]' : block.type === 'document' ? '[File not imported]' : '';
  }).filter(Boolean).join('\n\n');
}

export async function describe(file, size) {
  const { head, tail } = await readEdges(file, size);
  const records = [...head, ...tail];
  const latest = pick => { for (let i = records.length - 1; i >= 0; i -= 1) { const value = pick(records[i]); if (value) return value; } return ''; };
  const first = head.find(record => isTyped(record) && userText(record));
  if (!first && !tail.some(record => isTyped(record) && userText(record))) return null;
  return {
    title: latest(record => record.type === 'custom-title' && record.customTitle)
      || latest(record => record.type === 'ai-title' && record.aiTitle)
      || latest(record => record.type === 'summary' && record.summary)
      || (first ? userText(first) : latest(record => isTyped(record) && userText(record))),
    // Where the chat was started: `cd` inside a chat does not make it belong to another project.
    cwd: records.find(record => typeof record.cwd === 'string')?.cwd ?? '',
    // A script ran it, not a person: `claude -p` and the SDKs.
    automated: /^sdk/.test(head.find(record => record.type === 'user' && record.entrypoint)?.entrypoint ?? ''),
  };
}

function toolCall(name, input = {}, cwd) {
  const file = relativePath(input.file_path, cwd);
  switch (name) {
    case 'Bash': case 'PowerShell': return ['execute_command', { command: String(input.command ?? '') }];
    case 'Read': return ['read_file', { path: file }];
    case 'Write': return ['save_file', { path: file, content: input.content }];
    case 'Edit': return ['replace_text_in_file', { path: file, search: input.old_string, replace: input.new_string }];
    case 'Glob': return ['find_files', { pattern: input.pattern, ...(input.path ? { path: relativePath(input.path, cwd) } : {}) }];
    case 'Grep': return ['grep', { pattern: input.pattern, ...(input.path ? { path: relativePath(input.path, cwd) } : {}), ...(input.glob ? { glob: input.glob } : {}) }];
    case 'WebFetch': return ['fetch_web_content', { url: input.url }];
    case 'WebSearch': return ['web_search', { query: input.query }];
    default: return [name.startsWith(TOOL_PREFIX) ? name.slice(TOOL_PREFIX.length) : name, input];
  }
}

const resultText = content => blocks(content).map(block => block.type === 'text' ? String(block.text ?? '') : block.type === 'image' ? '[Image not imported]' : '').filter(Boolean).join('\n');

/**
 * The file keeps every branch: editing an earlier message starts a new one and
 * leaves the old in place. Walk back from the end to find the one in use.
 */
function currentBranch(records) {
  const byId = new Map(records.map((record, index) => [record.uuid, index]));
  const kept = new Set();
  let index = records.findLastIndex(record => record.message);
  while (index >= 0 && !kept.has(index)) {
    kept.add(index);
    const { parent } = records[index];
    if (!parent) break;
    // A parent that is not in the file was cleaned up; what came before it is still the same chat.
    index = byId.get(parent) ?? index - 1;
  }
  // An open Claude Code window does not see what Minnow added, and goes on from
  // before it. Those turns are still part of the chat.
  records.forEach((record, at) => { if (record.fromMinnow && !kept.has(at) && kept.has(byId.get(record.parent))) kept.add(at); });
  const replies = new Set(), calls = new Set();
  for (const at of kept) if (records[at].type === 'assistant' && records[at].message?.id) replies.add(records[at].message.id);
  // Calls made at the same time hang off the walked line, one record each.
  return records.filter((record, at) => {
    if (!record.message) return false;
    const parts = blocks(record.message.content);
    const keep = kept.has(at) || record.type === 'assistant' && replies.has(record.message.id)
      || record.type === 'user' && parts.some(block => block.type === 'tool_result' && calls.has(block.tool_use_id));
    if (keep && record.type === 'assistant') for (const block of parts) if (block.type === 'tool_use') calls.add(block.id);
    return keep;
  });
}

export async function read(file) {
  const records = [];
  let cwd = '', model = '', title = '', generated = '';
  for await (const record of readRecords(file)) {
    if (record.type === 'custom-title' && record.customTitle) title = record.customTitle;
    if (record.type === 'ai-title' && record.aiTitle) generated = record.aiTitle;
    if (!record.uuid || record.isSidechain) continue;
    cwd ||= typeof record.cwd === 'string' ? record.cwd : '';
    const spoken = (record.type === 'user' || record.type === 'assistant') && record.message;
    // Other records only carry the chain from one message to the next.
    records.push({ uuid: record.uuid, parent: record.parentUuid ?? record.logicalParentUuid ?? null, type: record.type,
      fromMinnow: record.entrypoint === FROM_MINNOW,
      ...(spoken ? { message: record.message, timestamp: record.timestamp, isMeta: record.isMeta, isCompactSummary: record.isCompactSummary,
        isVisibleInTranscriptOnly: record.isVisibleInTranscriptOnly, isApiErrorMessage: record.isApiErrorMessage } : {}) });
  }
  const transcript = createTranscriptBuilder(), skipped = new Set(), commands = new Map();
  const branch = currentBranch(records);
  for (const record of branch) {
    const at = Date.parse(record.timestamp);
    if (record.isCompactSummary) { transcript.summarize(blocks(record.message.content).map(block => block.text ?? '').join('\n')); continue; }
    if (record.type === 'user') {
      for (const block of blocks(record.message.content)) {
        if (block.type !== 'tool_result' || skipped.has(block.tool_use_id)) continue;
        const text = resultText(block.content), command = commands.get(block.tool_use_id);
        const exit = /^Exit code (\d+)\n?/.exec(text);
        transcript.result(block.tool_use_id, command === undefined ? text
          : commandResult(command, exit ? text.slice(exit[0].length) : text, exit ? exit[1] : block.is_error ? 1 : 0));
      }
      if (isTyped(record)) transcript.user(userText(record), at);
      continue;
    }
    if (record.isApiErrorMessage || record.message.model === '<synthetic>') continue;
    model = record.message.model || model;
    for (const block of blocks(record.message.content)) {
      if (block.type === 'text') transcript.assistant(String(block.text ?? ''), at, record.message.id);
      if (block.type !== 'tool_use') continue;
      if (SKIPPED_TOOLS.has(block.name)) { skipped.add(block.id); continue; }
      const [name, args] = toolCall(String(block.name ?? 'tool'), block.input ?? {}, cwd);
      if (name === 'execute_command' && !block.name.startsWith(TOOL_PREFIX)) commands.set(block.id, args.command);
      transcript.call(block.id, name, args, at, record.message.id);
    }
  }
  return { title: title || generated, cwd, model, pending: isUnanswered(branch.at(-1)), ...transcript.finish() };
}

/** The file ends in the middle of a turn: Claude still owes a reply. */
function isUnanswered(record) {
  if (!record || record.isApiErrorMessage || record.isCompactSummary) return false;
  if (record.type === 'assistant') return !['end_turn', 'stop_sequence', 'max_tokens', 'refusal'].includes(record.message.stop_reason);
  const parts = blocks(record.message.content);
  return !record.isMeta && (parts.some(block => block.type === 'tool_result') || Boolean(userText(record)));
}

const isAlive = pid => { try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; } };

/** Chats that a Claude Code window has open now: session → whether it is working. */
export async function openSessions() {
  const dir = path.join(configRoot(), 'sessions'), open = new Map();
  const names = await fsp.readdir(dir).catch(() => []);
  await Promise.all(names.filter(name => /^\d+\.json$/.test(name)).map(async name => {
    try {
      const entry = JSON.parse(await fsp.readFile(path.join(dir, name), 'utf8'));
      if (typeof entry.sessionId !== 'string' || !Number.isInteger(entry.pid) || !isAlive(entry.pid)) return;
      const working = entry.status !== undefined && entry.status !== 'idle';
      open.set(entry.sessionId, { working: working || open.get(entry.sessionId)?.working === true });
    } catch { /* Being written, or already gone. */ }
  }));
  return open;
}

const imageBlock = url => {
  const match = /^data:(image\/[\w.+-]+);base64,(.+)$/s.exec(url);
  return match ? { type: 'image', source: { type: 'base64', media_type: match[1], data: match[2] } } : null;
};

/**
 * Adds turns that happened in Minnow to the end of the chat, so Claude Code
 * continues from them. Existing lines are never touched.
 */
export async function appendTurns(file, sessionId, turns, { size, model }) {
  let parent = null, near = {}, template = {}, lastModel = '', pointsAtLeaf = false;
  for await (const record of readRecords(file)) {
    if (record.type === 'last-prompt') pointsAtLeaf = true;
    if (!record.uuid || record.isSidechain) continue;
    parent = record.uuid;
    if (record.cwd) near = { cwd: record.cwd, version: record.version, gitBranch: record.gitBranch };
    if (record.type === 'assistant' && record.message?.model && record.message.model !== '<synthetic>') {
      lastModel = record.message.model;
      if (record.message.usage) template = { usage: record.message.usage };
    }
  }
  if (!parent) throw new Error('The chat has no messages to continue from.');
  const records = [];
  const add = (type, message, at) => {
    const uuid = randomUUID();
    records.push({ parentUuid: parent, isSidechain: false, type, message, uuid, timestamp: new Date(at).toISOString(),
      userType: 'external', entrypoint: FROM_MINNOW, ...near, sessionId });
    parent = uuid;
  };
  let prompt = '';
  for (const turn of turns) {
    if (turn.role === 'user') {
      prompt = turn.text;
      const images = turn.images.map(imageBlock).filter(Boolean);
      add('user', { role: 'user', content: images.length ? [...(turn.text ? [{ type: 'text', text: turn.text }] : []), ...images] : turn.text }, turn.at);
      continue;
    }
    const id = `msg_minnow_${randomUUID().replaceAll('-', '')}`;
    const content = [...(turn.text ? [{ type: 'text', text: turn.text }] : []),
      ...turn.calls.map(call => ({ type: 'tool_use', id: call.id, name: `${TOOL_PREFIX}${call.name}`.slice(0, 64), input: call.args }))];
    for (const block of content) {
      add('assistant', { id, type: 'message', role: 'assistant', model: lastModel || model, content: [block],
        stop_reason: turn.calls.length ? 'tool_use' : 'end_turn', stop_sequence: null,
        usage: template.usage ?? { input_tokens: 0, output_tokens: 0 } }, turn.at);
    }
    for (const call of turn.calls) add('user', { role: 'user', content: [{ type: 'tool_result', tool_use_id: call.id, content: call.result }] }, turn.at);
  }
  if (pointsAtLeaf) records.push({ type: 'last-prompt', lastPrompt: prompt.slice(0, 200), leafUuid: parent, sessionId });
  await appendRecords(file, records, size);
}
