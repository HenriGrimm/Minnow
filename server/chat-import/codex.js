/** Codex: one JSONL file per chat in `~/.codex/sessions/<year>/<month>/<day>/rollout-<time>-<session>.jsonl`. */
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readEdges, readRecords } from './lines.js';
import { commandResult, createTranscriptBuilder, relativePath } from './transcript.js';

const ROLLOUT = /^rollout-.*-([0-9a-f]{8}-[0-9a-f-]{27})\.jsonl(?:\.zst)?$/i;
const SKIPPED_TOOLS = new Set(['update_plan', 'tool_search']);

const home = () => process.env.CODEX_HOME || path.join(os.homedir(), '.codex');

export async function listFiles() {
  const found = new Map();
  for (const folder of ['sessions', 'archived_sessions']) {
    const names = await fsp.readdir(path.join(home(), folder), { recursive: true }).catch(() => []);
    for (const name of names) {
      const sessionId = ROLLOUT.exec(path.basename(name))?.[1];
      if (sessionId && !found.has(sessionId)) found.set(sessionId, { sessionId, file: path.join(home(), folder, name) });
    }
  }
  return [...found.values()];
}

/** Names the person or Codex gave to chats, by session. The latest line for a chat wins. */
export async function readTitles() {
  const titles = new Map();
  try {
    for await (const row of readRecords(path.join(home(), 'session_index.jsonl'))) if (row.id && row.thread_name) titles.set(row.id, String(row.thread_name));
  } catch { /* Older versions have no index. */ }
  return titles;
}

export const recognizes = record => record.type === 'session_meta' && Boolean(record.payload);

const textOf = content => typeof content === 'string' ? content : (Array.isArray(content) ? content : []).map(item => {
  if (typeof item?.text === 'string') return item.text;
  return item?.type === 'input_image' ? '[Image not imported]' : '';
}).filter(Boolean).join('\n\n');

/** What the person typed, without the notes Codex sends as if they had. */
export function typedText(raw) {
  const text = raw.trim();
  if (/^# AGENTS\.md instructions/.test(text)) return '';
  const wrapper = /^<([a-zA-Z_]+)[^>]*>/.exec(text)?.[1];
  if (wrapper && text.endsWith(`</${wrapper}>`)) return '';
  const request = /^# Context from my IDE setup:[\s\S]*?\n## My request for Codex:\s*\n?([\s\S]*)$/.exec(text);
  return request ? request[1].trim() : text;
}

/** Each part of the message on its own: a note and the person's words can share one. */
const userText = payload => typeof payload.content === 'string' ? typedText(payload.content)
  : (payload.content ?? []).map(item => typedText(textOf([item]))).filter(Boolean).join('\n\n');

const isUser = record => record.type === 'response_item' && record.payload?.type === 'message' && record.payload.role === 'user';

export async function describe(file, size) {
  const { head } = await readEdges(file, size);
  const meta = head.find(recognizes)?.payload;
  // Agents that another chat started belong to that chat.
  if (!meta || meta.source && typeof meta.source === 'object' && meta.source.subagent) return null;
  const first = head.find(record => isUser(record) && userText(record.payload));
  return first ? { title: userText(first.payload), cwd: String(meta.cwd ?? '') } : null;
}

function parseArguments(raw) {
  if (raw && typeof raw === 'object') return raw;
  try { const value = JSON.parse(raw); return value && typeof value === 'object' && !Array.isArray(value) ? value : { input: value }; }
  catch { return raw ? { input: String(raw) } : {}; }
}

/** `["bash", "-lc", "npm test"]` is `npm test` to a person. */
function commandText(command) {
  if (!Array.isArray(command)) return String(command ?? '');
  return command.length === 3 && /^-\w*c$|^-Command$/i.test(command[1]) ? String(command[2]) : command.join(' ');
}

function toolCall(name, args, cwd) {
  if (name === 'exec_command') return ['execute_command', { command: commandText(args.cmd) }];
  if (['shell', 'shell_command', 'local_shell', 'container.exec'].includes(name)) return ['execute_command', { command: commandText(args.command) }];
  if (name === 'apply_patch') return ['apply_patch', { patch: String(args.input ?? args.patch ?? '') }];
  if (name === 'view_image') return ['read_file', { path: relativePath(args.path, cwd) }];
  return [name, args];
}

function readOutput(raw) {
  let text = typeof raw === 'string' ? raw : textOf(raw?.content ?? raw), exitCode;
  if (text.startsWith('{')) {
    try {
      const value = JSON.parse(text);
      if (typeof value.output === 'string') { text = value.output; exitCode = value.metadata?.exit_code; }
    } catch { /* The output itself starts with a brace. */ }
  }
  const header = /^(?:Chunk ID: [^\n]*\n)?(?:Exit code: (\d+)\n)?(?:Wall time: [^\n]*\n)?(?:Process [^\n]*\n)*(?:(?:Original token count|Total output lines): [^\n]*\n)*Output:\n/.exec(text);
  if (header) {
    exitCode ??= header[1] ?? /exited with code (-?\d+)/.exec(header[0])?.[1];
    text = text.slice(header[0].length);
  }
  return { text, exitCode: Number(exitCode ?? 0) };
}

/** The summary itself, without the note to the next model that Codex puts in front. */
const summaryText = message => message.replace(/^Another language model started to solve this problem[\s\S]*?own analysis:\s*/, '');

export async function read(file) {
  const transcript = createTranscriptBuilder(), skipped = new Set(), commands = new Map();
  let cwd = '', model = '', sessionId = '';
  for await (const { timestamp, type, payload, metadata } of readRecords(file)) {
    if (!payload) continue;
    const at = Date.parse(timestamp);
    if (type === 'session_meta') { sessionId ||= String(payload.id ?? ''); cwd ||= String(payload.cwd ?? ''); }
    if (type === 'turn_context') model = payload.model || model;
    // Newer models keep their summary encrypted. Then the messages themselves are all there is.
    if (type === 'compacted' && typeof payload.message === 'string') transcript.summarize(summaryText(payload.message));
    if (type === 'event_msg' && payload.type === 'thread_rolled_back') transcript.dropTurns(Number(payload.num_turns) || 0);
    if (type !== 'response_item' || metadata?.compaction_output) continue;
    const callId = payload.call_id ?? payload.id;
    if (payload.type === 'message') {
      if (payload.role === 'user') transcript.user(userText(payload), at);
      if (payload.role === 'assistant') transcript.assistant(textOf(payload.content), at);
    } else if (['function_call', 'custom_tool_call', 'local_shell_call'].includes(payload.type)) {
      const source = payload.type === 'local_shell_call' ? 'local_shell' : String(payload.name ?? 'tool');
      if (SKIPPED_TOOLS.has(source)) { skipped.add(callId); continue; }
      const args = payload.type === 'function_call' ? parseArguments(payload.arguments) : payload.type === 'local_shell_call' ? payload.action ?? {} : { input: payload.input };
      const [name, mapped] = toolCall(source, args, cwd);
      if (name === 'execute_command') commands.set(callId, mapped.command);
      transcript.call(callId, name, mapped, at);
    } else if (/_call_output$/.test(payload.type) && !skipped.has(callId)) {
      const { text, exitCode } = readOutput(payload.output);
      const command = commands.get(callId);
      transcript.result(callId, command === undefined ? text : commandResult(command, text, exitCode));
    }
  }
  return { title: (await readTitles()).get(sessionId) ?? '', cwd, model, ...transcript.finish() };
}
