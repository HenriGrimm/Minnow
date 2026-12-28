/** Codex: one JSONL file per chat in `~/.codex/sessions/<year>/<month>/<day>/rollout-<time>-<session>.jsonl`. */
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { appendRecords, readEdges, readRecords } from './lines.js';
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
  // `codex exec` runs come from scripts.
  return first ? { title: userText(first.payload), cwd: String(meta.cwd ?? ''), automated: meta.source === 'exec' } : null;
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
  let cwd = '', model = '', sessionId = '', pending = false;
  for await (const { timestamp, type, payload, metadata } of readRecords(file)) {
    if (!payload) continue;
    const at = Date.parse(timestamp);
    if (type === 'session_meta') { sessionId ||= String(payload.id ?? ''); cwd ||= String(payload.cwd ?? ''); }
    if (type === 'turn_context') model = payload.model || model;
    // Newer models keep their summary encrypted. Then the messages themselves are all there is.
    if (type === 'compacted' && typeof payload.message === 'string') transcript.summarize(summaryText(payload.message));
    if (type === 'event_msg' && payload.type === 'task_started') pending = true;
    if (type === 'event_msg' && ['task_complete', 'turn_aborted'].includes(payload.type)) pending = false;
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
      if (name === 'execute_command' && source !== name) commands.set(callId, mapped.command);
      transcript.call(callId, name, mapped, at);
    } else if (/_call_output$/.test(payload.type) && !skipped.has(callId)) {
      const { text, exitCode } = readOutput(payload.output);
      const command = commands.get(callId);
      transcript.result(callId, command === undefined ? text : commandResult(command, text, exitCode));
    }
  }
  return { title: (await readTitles()).get(sessionId) ?? '', cwd, model, pending, ...transcript.finish() };
}

const run = (command, args) => new Promise(resolve => {
  execFile(command, args, { timeout: 5000, windowsHide: true }, (error, stdout) => resolve({ code: error ? error.code : 0, stdout: String(stdout ?? '') }));
});

/** Codex holds a lock per open chat. A crash leaves the file behind, so ask who still has it. */
async function isHeld(lock) {
  if (process.platform === 'win32') {
    const { code, stdout } = await run('tasklist', ['/FO', 'CSV', '/NH']);
    return code !== 0 || /"codex[^"]*\.exe"/i.test(stdout);
  }
  const { code, stdout } = await run('lsof', ['-t', lock]);
  // Without lsof there is no telling. Waiting is the side that loses nothing.
  return code === 'ENOENT' || Boolean(stdout.trim());
}

/** Chats that a Codex window has open now. It does not say whether it is working. */
export async function openSessions() {
  const dir = path.join(home(), 'thread-writer-locks'), open = new Map();
  const names = (await fsp.readdir(dir).catch(() => [])).filter(name => /^[0-9a-f]{8}-[0-9a-f-]{27}\.lock$/i.test(name));
  await Promise.all(names.map(async name => { if (await isHeld(path.join(dir, name))) open.set(name.slice(0, -'.lock'.length), {}); }));
  return open;
}

/**
 * Adds turns that happened in Minnow to the end of the chat: once as the model
 * reads them, once as Codex draws them. Existing lines are never touched.
 */
export async function appendTurns(file, sessionId, turns, { size }) {
  let ordinal = null, older = false;
  for await (const record of readRecords(file)) {
    if (Number.isSafeInteger(record.ordinal)) ordinal = record.ordinal;
    if (record.type === 'event_msg' && ['user_message', 'agent_message'].includes(record.payload?.type)) older = true;
  }
  const records = [];
  let turnId = '', startedAt = 0, lastText = '';
  const add = (at, type, payload) => {
    records.push({ timestamp: new Date(at).toISOString(), ...(ordinal === null ? {} : { ordinal: ordinal += 1 }), type, payload });
  };
  const draw = (at, item, message) => older ? add(at, 'event_msg', message)
    : add(at, 'event_msg', { type: 'item_completed', thread_id: sessionId, turn_id: turnId, item, started_at_ms: at, completed_at_ms: at });
  const seconds = at => Math.floor(at / 1000);
  const finish = at => {
    if (turnId) add(at, 'event_msg', { type: 'task_complete', turn_id: turnId, last_agent_message: lastText || null,
      started_at: seconds(startedAt), completed_at: seconds(at), duration_ms: Math.max(0, at - startedAt) });
    turnId = '';
  };
  const start = at => {
    turnId = randomUUID(); startedAt = at; lastText = '';
    add(at, 'event_msg', { type: 'task_started', turn_id: turnId, started_at: seconds(at), model_context_window: null });
  };
  let at = Date.now();
  for (const turn of turns) {
    if (turn.role === 'user') {
      finish(at);
      at = turn.at;
      start(at);
      add(at, 'response_item', { type: 'message', role: 'user', content: [...(turn.text ? [{ type: 'input_text', text: turn.text }] : []),
        ...turn.images.map(url => ({ type: 'input_image', image_url: url }))] });
      draw(at, { type: 'UserMessage', id: randomUUID(), content: [{ type: 'text', text: turn.text, text_elements: [] }] },
        { type: 'user_message', message: turn.text, images: [], local_images: [], text_elements: [] });
      continue;
    }
    at = turn.at;
    if (!turnId) start(at);
    if (turn.text) {
      lastText = turn.text;
      add(at, 'response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: turn.text }] });
      draw(at, { type: 'AgentMessage', id: randomUUID(), content: [{ type: 'Text', text: turn.text }] }, { type: 'agent_message', message: turn.text });
    }
    for (const call of turn.calls) add(at, 'response_item', { type: 'function_call', name: call.name, arguments: JSON.stringify(call.args), call_id: call.id });
    for (const call of turn.calls) add(at, 'response_item', { type: 'function_call_output', call_id: call.id, output: call.result });
  }
  finish(at);
  await appendRecords(file, records, size);
}
