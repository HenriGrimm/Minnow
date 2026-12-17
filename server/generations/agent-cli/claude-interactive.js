import fs from 'node:fs/promises';
import path from 'node:path';
import { createServer } from 'node:http';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { claudeCredentialsFile, stopAgentCliGracefully } from './graceful-stop.js';
import { cliHash } from './checkpoints.js';
import { AGENT_CLI_SIGNED_OUT_FAILURE } from './errors.js';
import { detectAgentCli } from '../../models/agent-cli-detect.js';
import { prepareClaudeReasoningMod } from './claude-reasoning-mod.js';

const MAX_TRANSCRIPT = 64 * 1024 * 1024;
const MAX_HOOK = 16 * 1024 * 1024;
// Give a just-written transcript time to settle. Uncommitted calls are retained
// across the handoff; waiting longer can stall on Claude awaiting our result.
const HANDOFF_COMMIT_WAIT_MS = 200;
/** Whitespace-stripped TUI text: the login-method picker, or a `/login` instruction. */
const CLAUDE_SIGNED_OUT_SCREEN = /Selectloginmethod|Notloggedin|Pleaserun\/login|InvalidAPIkey|OAuthtokenhasexpired/i;
export const CLAUDE_SIGNED_OUT_MESSAGE = 'Claude Code is not signed in. Sign in from Models → Subscriptions, then retry.';
const textOf = blocks => (blocks ?? []).filter(b => b.type === 'text').map(b => b.text).join('');
export function supportsClaudeInteractiveVersion(version) {
  const match = /\b(\d+)\.(\d+)\.(\d+)\b/.exec(version ?? '');
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number);
  return major > 2 || major === 2 && (minor > 1 || minor === 1 && patch >= 289);
}

/** Read only owned native logs. A complete stop_reason is the commit boundary,
 * not the arrival of an MCP call (which can precede the end of streaming). */
export function createInteractiveTranscript(files) {
  const cursors = new Map(files.filter(Boolean).map(file => [file, { offset: 0, pending: Buffer.alloc(0) }]));
  const uuids = new Set(), messages = new Map();
  let changed = 0;
  let chain = Promise.resolve();
  async function read() {
    for (const [file, cursor] of cursors) {
      const stat = await fs.lstat(file).catch(e => { if (e.code === 'ENOENT') return null; throw e; });
      if (!stat) continue;
      const parent = await fs.lstat(path.dirname(file));
      if (!parent.isDirectory() || parent.isSymbolicLink()) throw new Error('Claude interactive transcript directory failed verification.');
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_TRANSCRIPT || stat.size < cursor.offset) throw new Error('Claude interactive transcript failed verification.');
      if (stat.size === cursor.offset) continue;
      const handle = await fs.open(file, 'r');
      try {
        const buffer = Buffer.alloc(stat.size - cursor.offset);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, cursor.offset);
        cursor.offset += bytesRead;
        const data = Buffer.concat([cursor.pending, buffer.subarray(0, bytesRead)]);
        const end = data.lastIndexOf(10);
        cursor.pending = data.subarray(end + 1);
        if (cursor.pending.length > MAX_HOOK) throw new Error('Claude transcript record exceeded its size limit.');
        if (end < 0) continue;
        for (const line of data.subarray(0, end).toString('utf8').split('\n').filter(Boolean)) {
          const row = JSON.parse(line);
          if (row.type === 'system' && row.subtype === 'compact_boundary') throw new Error('Context length exceeded: Minnow must compact its recorded context and retry.');
          if (row.type !== 'assistant' || row.isSidechain || row.message?.model === '<synthetic>' || !row.message?.id || !row.uuid || uuids.has(row.uuid)) continue;
          uuids.add(row.uuid);
          if (uuids.size > 100_000) throw new Error('Claude transcript record limit exceeded.');
          const message = messages.get(row.message.id) ?? { ...row.message, content: [], rows: [] };
          message.content.push(...(row.message.content ?? []));
          message.rows.push(row.uuid);
          message.usage = row.message.usage;
          message.stop_reason = row.message.stop_reason;
          messages.set(message.id, message);
          changed = Date.now();
        }
      } finally { await handle.close(); }
    }
    return { messages, stable: Date.now() - changed >= 100 };
  }
  return { read: () => { const next = chain.then(read); chain = next.catch(() => {}); return next; } };
}

/** Real interactive Claude. Model output comes from documented hooks and native
 * transcripts. The terminal is used only for startup and a fixed MCP command. */
const EXIT_WATCH_MS = 2000;
const EXIT_CONFIRM_MS = 5000;
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

export async function openClaudeInteractive(invocation, { bridge, nativeId, configRoot, resumePath, signal, onNativeData = () => {}, onSecret = () => {}, spawnPty, isPidAlive, exitWatchMs = EXIT_WATCH_MS } = {}) {
  signal?.throwIfAborted();
  if (!spawnPty) {
    const detected = await detectAgentCli('claude', { binPath: invocation.display, env: invocation.env });
    if (!supportsClaudeInteractiveVersion(detected.version)) throw new Error('Interactive chat requires Claude Code 2.1.289 or newer. Update Claude Code through Models → Subscriptions and retry.');
  }
  signal?.throwIfAborted();
  const token = randomBytes(32).toString('hex'), secret = Buffer.from(`Bearer ${token}`);
  onSecret(token);
  const projectFile = path.join(configRoot, 'projects', invocation.cwd.replace(/[^a-zA-Z0-9]/g, '-'), `${nativeId}.jsonl`);
  const reader = createInteractiveTranscript([resumePath, projectFile]);
  const old = await reader.read();
  const committed = new Set(old.messages.keys());
  const handedOff = new Set([...old.messages.values()].flatMap(m => m.content.filter(b => b.type === 'tool_use').map(b => b.id)));
  const child = new EventEmitter();
  child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.exitCode = null; child.signalCode = null;
  let terminal, closed = false, failure, expectedCommand, acceptedSubmission, currentPromptId, startupTimer, stopPromise;
  let displayText = '', emittedText = '', committedText = '', lastCommitted;
  // Live reply text runs ahead of the display hook and the transcript, which
  // stay the record: confirmedText is the part of emittedText they delivered.
  let liveText = '', confirmedText = '', livePreview = true;
  const streamedTexts = new Map();
  let output = '', trusted = false, themed = false, noted = false, startupComplete = false;
  bridge.ready.then(ready => { if (ready) startupComplete = true; });
  let inFlight = false, submitted = false;
  let transcriptTimer, transcriptEpoch = 0;
  const reasoningBlocks = new Map();
  const streamedThoughts = new Map();
  let reasoningBytes = 0;
  const deferredCalls = [];
  let outputPaused = false, pendingBytes = 0;
  const pendingOutput = [];
  const batches = new Map();
  const sockets = new Set();
  let resolveDone;
  const done = new Promise(resolve => { resolveDone = resolve; });
  // The real PTY, or a test that supplies its own process table.
  const alive = isPidAlive ?? pidAlive;
  const watchExit = !spawnPty || Boolean(isPidAlive);
  let exitHandled = false, exitWatch;
  function handleExit(event) {
    if (exitHandled) return;
    exitHandled = true;
    clearInterval(exitWatch);
    if (!closed && (!startupComplete || inFlight)) {
      failure ??= new Error(event.lost ? 'Claude interactive session ended without reporting an exit.'
        : startupComplete ? 'Claude interactive session exited before completing its response.'
          : 'Claude interactive session exited during startup. Open Terminal and run claude once to check setup or sign-in, then retry.');
      status(failure.message);
      emit({ type: 'result', is_error: true, error: failure.message });
    }
    child.exitCode = event.exitCode; child.signalCode = event.signal || null;
    child.emit('exit', event.exitCode, child.signalCode); child.emit('close', event.exitCode, child.signalCode);
    resolveDone({ code: event.exitCode, signal: child.signalCode, stderr: failure?.message ?? '' });
    void stop();
  }
  const emit = event => {
    if (closed) return;
    const line = `${JSON.stringify(event)}\n`;
    if (!outputPaused) { child.stdout.write(line); return; }
    pendingBytes += Buffer.byteLength(line);
    if (pendingBytes > MAX_HOOK) throw new Error('Claude pending output exceeded its size limit.');
    pendingOutput.push(line);
  };
  const status = message => { if (!closed) child.stderr.write(`Claude: ${message}\n`); };
  const fail = error => {
    if (failure || closed) return;
    failure = error;
    status(error.message);
    outputPaused = false;
    emit({ type: 'result', is_error: true, error: error.message });
    void stop();
  };
  function stopLivePreview(reason) {
    if (!livePreview) return;
    livePreview = false;
    status(`Reply preview stopped (${reason}); the rest arrives as Claude displays it.`);
  }
  // Live text, the display hook and the transcript each pass the whole reply so
  // far. Only text past what was already shown is emitted, so text reaching
  // Minnow from several of them appears once.
  function emitText(value, { live = false } = {}) {
    if (value.startsWith(emittedText)) {
      const delta = value.slice(emittedText.length);
      if (delta) emit({ type: 'interactive_text', text: delta });
      emittedText = value;
    } else if (!emittedText.startsWith(value)) {
      if (live) { stopLivePreview('it disagreed with the shown reply'); return; }
      // Shown preview text cannot be withdrawn. When only that unconfirmed
      // part disagrees with Claude's record, continue with the record.
      if (emittedText.length <= confirmedText.length || !value.startsWith(confirmedText)) throw new Error('Claude display and native transcript disagree.');
      stopLivePreview('it disagreed with Claude\'s transcript');
      const rest = value.slice(confirmedText.length);
      if (rest) emit({ type: 'interactive_text', text: rest });
      emittedText = value;
    }
    if (!live && value.length > confirmedText.length) confirmedText = value;
  }
  function receiveText(event) {
    if (typeof event.turn_id !== 'string' || !event.turn_id || event.turn_id.length > 128
      || ![event.step_index, event.step_call, event.block_index, event.index].every(value => Number.isSafeInteger(value) && value >= 0)
      || typeof event.text !== 'string') throw new Error('Invalid Claude text event.');
    if (!livePreview || !event.text) return;
    const key = `${event.turn_id}:${event.step_index}:${event.step_call}:${event.block_index}`;
    const stream = streamedTexts.get(key) ?? { next: 0 };
    if (event.index < stream.next) return;
    // A missing or oversized chunk would leave a hole in the preview. The
    // display hook and transcript still deliver the whole reply.
    if (event.index !== stream.next) { stopLivePreview('a chunk was missing'); throw new Error('Claude reply text arrived out of order.'); }
    if (liveText.length + event.text.length > MAX_HOOK || (streamedTexts.size >= 4096 && !streamedTexts.has(key))) {
      stopLivePreview('it exceeded its size limit'); throw new Error('Claude reply text exceeded its size limit.');
    }
    stream.next++;
    streamedTexts.set(key, stream);
    liveText += event.text;
    emitText(liveText, { live: true });
  }
  function emitReasoning(message) {
    if (committed.has(message.id)) return;
    const count = reasoningBlocks.get(message.id) ?? 0;
    const blocks = message.content.filter(b => b.type === 'thinking');
    for (const block of blocks.slice(count)) {
      if (typeof block.thinking !== 'string' || !block.thinking) continue;
      const streamed = [...streamedThoughts.values()].find(thought => !thought.recorded && block.thinking.startsWith(thought.text));
      if (streamed) streamed.recorded = true;
      const text = block.thinking.slice(streamed?.text.length ?? 0);
      if (text) emit({ type: 'interactive_reasoning', text });
    }
    reasoningBlocks.set(message.id, blocks.length);
  }
  function receiveThinking(event) {
    if (event.session_id !== nativeId || path.resolve(event.cwd ?? '') !== path.resolve(invocation.cwd)) throw new Error('Interactive Claude thinking identity mismatch.');
    if (!inFlight) return;
    if (event.text !== undefined) { receiveText(event); return; }
    if (event.tool !== undefined) {
      // Progress of a tool call's streaming input: its name, size and opening only.
      if (typeof event.tool !== 'string' || !event.tool || event.tool.length > 128
        || (event.tool_chars !== undefined && !(Number.isSafeInteger(event.tool_chars) && event.tool_chars >= 0))
        || (event.tool_head !== undefined && (typeof event.tool_head !== 'string' || event.tool_head.length > 512))) throw new Error('Invalid Claude tool progress event.');
      emit({ type: 'interactive_tool', name: event.tool,
        ...(event.tool_chars !== undefined ? { chars: event.tool_chars, head: event.tool_head ?? '' } : {}) });
      return;
    }
    if (typeof event.turn_id !== 'string' || !event.turn_id || event.turn_id.length > 128
      || ![event.step_index, event.block_index, event.index].every(value => Number.isSafeInteger(value) && value >= 0)
      || typeof event.delta !== 'string') throw new Error('Invalid Claude thinking event.');
    if (!event.delta) return;
    const key = `${event.turn_id}:${event.step_index}:${event.block_index}`;
    const thought = streamedThoughts.get(key) ?? { next: 0, text: '', recorded: false };
    if (event.index < thought.next) return;
    if (event.index !== thought.next) throw new Error('Claude thinking stream arrived out of order.');
    reasoningBytes += Buffer.byteLength(event.delta);
    if (reasoningBytes > MAX_TRANSCRIPT || (streamedThoughts.size >= 4096 && !streamedThoughts.has(key))) throw new Error('Claude thinking exceeded its size limit.');
    thought.next++;
    thought.text += event.delta;
    streamedThoughts.set(key, thought);
    if (event.delta) emit({ type: 'interactive_reasoning', text: event.delta });
  }
  async function pollTranscript(epoch) {
    try {
      const snapshot = await reader.read();
      if (closed || !inFlight || epoch !== transcriptEpoch) return;
      for (const message of snapshot.messages.values()) emitReasoning(message);
      if (snapshot.stable) commitAvailable(snapshot);
      transcriptTimer = setTimeout(() => pollTranscript(epoch), 100);
    } catch (error) { fail(error); }
  }
  function commit(message) {
    if (committed.has(message.id)) return;
    emitReasoning(message);
    reasoningBlocks.delete(message.id);
    committed.add(message.id); lastCommitted = message;
    committedText += textOf(message.content); emitText(committedText);
    emit({ type: 'stream_event', event: { type: 'message_start', message: { id: message.id, model: message.model, usage: message.usage } } });
    emit({ type: 'assistant', uuid: message.rows.join(':'), message: { ...message, content: message.content.filter(b => !['text', 'thinking'].includes(b.type)) } });
    emit({ type: 'stream_event', event: { type: 'message_stop' } });
  }
  function matchesCall(block, call) {
    return block.type === 'tool_use' && !handedOff.has(block.id) && block.name === `mcp__minnow__${call.function.name}`
      && cliHash(block.input) === cliHash(JSON.parse(call.function.arguments));
  }
  function claimCall(messages, call) {
    const message = [...messages.values()].find(m => m.stop_reason && m.content.some(b => matchesCall(b, call)));
    if (message) handedOff.add(message.content.find(b => matchesCall(b, call)).id);
    return message;
  }
  function commitAvailable(snapshot) {
    while (deferredCalls.length && claimCall(snapshot.messages, deferredCalls[0])) deferredCalls.shift();
    for (const message of snapshot.messages.values()) if (message.stop_reason) commit(message);
  }
  async function waitFor(predicate, timeout = 15_000) {
    const deadline = Date.now() + timeout;
    while (!closed && !failure && Date.now() < deadline) {
      const snapshot = await reader.read();
      const found = [...snapshot.messages.values()].findLast(m => m.stop_reason && predicate(m));
      if (found && snapshot.stable) { commitAvailable(snapshot); return found; }
      await delay(50);
    }
    throw failure ?? new Error(closed ? 'Interactive Claude session closed.' : 'Claude did not commit its completed response. Update Claude Code and retry.');
  }
  let hookChain = Promise.resolve();
  async function processHook(event) {
    if (event.session_id !== nativeId || path.resolve(event.cwd ?? '') !== path.resolve(invocation.cwd)) throw new Error('Interactive Claude hook identity mismatch.');
    if (event.hook_event_name === 'UserPromptSubmit') {
      emit({ type: 'stream_event', event: { type: 'content_block_start', content_block: { type: 'thinking' } } });
      return;
    }
    if (event.prompt_id && event.prompt_id !== currentPromptId) return;
    if (event.hook_event_name === 'MessageDisplay') {
      if (typeof event.message_id !== 'string' || !Number.isSafeInteger(event.index) || event.index < 0 || typeof event.delta !== 'string') throw new Error('Invalid Claude display event.');
      const batch = batches.get(event.message_id) ?? { next: 0, pending: new Map() };
      batches.set(event.message_id, batch);
      if (event.index < batch.next) return;
      batch.pending.set(event.index, event.delta);
      while (batch.pending.has(batch.next)) { displayText += batch.pending.get(batch.next); batch.pending.delete(batch.next++); }
      if (displayText.length > MAX_HOOK || batches.size > 4096 || batch.pending.size > 4096) throw new Error('Claude display exceeded its size limit.');
      emitText(displayText);
    } else if (event.hook_event_name === 'Stop') {
      const lastText = (event.last_assistant_message ?? '').trim();
      await waitFor(m => (!committed.has(m.id) || m.id === lastCommitted?.id && m.stop_reason !== 'tool_use')
        && (textOf(m.content).trim() === lastText || m.content.findLast(b => b.type === 'text')?.text?.trim() === lastText));
      if (deferredCalls.length) throw new Error('Claude transcript did not contain the pending tool calls.');
      inFlight = false;
      transcriptEpoch++;
      clearTimeout(transcriptTimer);
      emit({ type: 'result', subtype: 'success' });
    } else if (event.hook_event_name === 'StopFailure') {
      if (event.error === 'rate_limit') emit({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected' } });
      throw new Error(`Claude ${event.error ?? 'request failed'}: ${event.error_details ?? event.last_assistant_message ?? ''}`);
    } else if (event.hook_event_name === 'PreCompact') {
      throw new Error('Context length exceeded: Minnow must compact its recorded context and retry.');
    }
  }
  const server = createServer(async (req, res) => {
    const supplied = Buffer.from(String(req.headers.authorization ?? ''));
    if (closed || req.method !== 'POST' || !['/hook', '/thinking'].includes(req.url) || req.headers.origin || supplied.length !== secret.length || !timingSafeEqual(supplied, secret)) { res.writeHead(403).end(); return; }
    try {
      const chunks = []; let size = 0;
      for await (const chunk of req) { size += chunk.length; if (size > MAX_HOOK) { res.writeHead(413).end(); return; } chunks.push(chunk); }
      const event = JSON.parse(Buffer.concat(chunks));
      if (req.url === '/thinking') {
        receiveThinking(event);
        res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
        return;
      }
      if (event.hook_event_name === 'UserPromptSubmit') {
        const sameIdentity = event.session_id === nativeId && typeof event.cwd === 'string'
          && path.resolve(event.cwd) === path.resolve(invocation.cwd);
        const retry = sameIdentity && inFlight && typeof event.prompt_id === 'string' && event.prompt_id.length > 0
          && event.prompt_id === acceptedSubmission?.id && event.prompt === acceptedSubmission.command;
        if (retry) { res.writeHead(200, { 'content-type': 'application/json' }).end('{}'); return; }
        if (!sameIdentity || !expectedCommand || event.prompt !== expectedCommand) {
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ decision: 'block', reason: 'Minnow did not submit this message.' }));
          const reason = !sameIdentity ? 'hook identity mismatch' : expectedCommand ? 'submitted command did not match' : 'no message was pending';
          // Blocking the extra submission is sufficient when no input is queued.
          // Do not discard the active response (or its pending MCP results) just
          // because Claude delivered another submission while it was running.
          if (sameIdentity && !expectedCommand) {
            status(`Blocked an unexpected submission (${reason}).`);
            return;
          }
          fail(new Error(`Interactive Claude attempted an unexpected turn (${reason}).`)); return;
        }
        acceptedSubmission = { id: event.prompt_id, command: expectedCommand };
        currentPromptId = event.prompt_id; expectedCommand = null;
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      hookChain = hookChain.then(() => processHook(event)).catch(fail);
    } catch { if (!res.headersSent) res.writeHead(400).end(); }
  });
  server.requestTimeout = 15_000; server.headersTimeout = 10_000; server.maxHeadersCount = 20;
  server.on('connection', s => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const settingsPath = path.join(invocation.cwd, 'claude-interactive-settings.json');
  const reasoningMod = path.join(invocation.cwd, 'minnow-reasoning');
  try {
    await prepareClaudeReasoningMod(invocation.cwd, {
      url: `http://127.0.0.1:${server.address().port}/thinking`, token, sessionId: nativeId,
    });
    const hook = { type: 'http', url: `http://127.0.0.1:${server.address().port}/hook`, headers: { Authorization: `Bearer ${token}` }, timeout: 5 };
    // The only --settings Claude gets, so the invocation's own settings (Fast) merge in here.
    await fs.writeFile(settingsPath, JSON.stringify({ ...invocation.claudeSettings, promptSuggestionEnabled: false,
      hooks: Object.fromEntries(['UserPromptSubmit', 'MessageDisplay', 'Stop', 'StopFailure', 'PreCompact'].map(name => [name, [{ hooks: [hook] }]])) }), { mode: 0o600 });
    const pty = spawnPty ?? (await import('@lydell/node-pty')).default.spawn;
    signal?.throwIfAborted();
    terminal = pty(invocation.command, [...invocation.args, '--settings', settingsPath, '--plugin-dir', reasoningMod], { cwd: invocation.cwd, env: invocation.env, name: 'xterm-256color', cols: 140, rows: 40 });
    child.pid = terminal.pid; child.kill = signal => { terminal.kill(signal); return true; };
    terminal.onExit(event => handleExit(event));
    // On Windows node-pty can lose onExit: its kill() disposes the console
    // output worker, and its console-list helper crashes ("AttachConsole
    // failed") once the process is already gone. A session whose exit is
    // never reported holds its turn open with nothing running behind it, so
    // the process table is the backstop for the exit event.
    if (watchExit) {
      exitWatch = setInterval(() => {
        if (!alive(child.pid)) handleExit({ exitCode: 1, lost: true });
      }, exitWatchMs);
      exitWatch.unref?.();
    }
    terminal.onData(data => {
      onNativeData(data);
      if (startupComplete || closed) return;
      output = (output + data).slice(-32000);
      const flat = output.replace(/\x1b\[[0-9;?]*[A-Za-z]/g, '').replace(/\s+/g, '');
      // A login screen or a /login prompt means the CLI is signed out. Say so now,
      // in words the auth classification recognizes, instead of a startup timeout.
      if (CLAUDE_SIGNED_OUT_SCREEN.test(flat)) {
        fail(Object.assign(new Error(CLAUDE_SIGNED_OUT_MESSAGE), { failure: { ...AGENT_CLI_SIGNED_OUT_FAILURE } })); return;
      }
      // `claude auth login` does not finish the interactive first-run screens.
      // Keep the selected theme and continue the informational security notice
      // through the native UI. Never fabricate onboarding or authentication state.
      if (!themed && flat.includes('Choosethetextstylethatlooksbestwithyourterminal')) {
        themed = true; status('Finishing first-run display setup.');
        void delay(300).then(() => { if (!closed && !startupComplete) terminal.write('\r\n'); });
      } else if (!noted && flat.includes('Securitynotes:') && flat.includes('https://code.claude.com/docs/en/security') && flat.includes('PressEntertocontinue')) {
        noted = true; status('Claude can make mistakes. Review its actions and use trusted code. https://code.claude.com/docs/en/security');
        void delay(300).then(() => { if (!closed && !startupComplete) terminal.write('\r\n'); });
      }
      // This folder is created by Minnow and contains only its private bridge.
      // Never accept login, model, or other workspace permissions by generic Enter.
      if (!trusted && flat.includes(invocation.cwd.replace(/\s+/g, '')) && flat.includes('Yes,Itrustthisfolder') && flat.includes('No,exit')) {
        trusted = true;
        void delay(200).then(async () => {
          if (closed || startupComplete) return;
          terminal.write('\x1b[B');
          await delay(200);
          if (!closed && !startupComplete) terminal.write('\r\n');
        });
      }
    });
  } catch (error) { await stop(); throw error; }
  async function stop() {
    if (stopPromise) return stopPromise;
    closed = true; transcriptEpoch++; clearTimeout(startupTimer); clearTimeout(transcriptTimer);
    pendingOutput.length = 0; pendingBytes = 0;
    stopPromise = (async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
      if (terminal && child.exitCode == null && child.signalCode == null) {
        // Double Ctrl+C is the TUI's own exit. Letting it exit keeps a login
        // renewal from being cut off mid-write (see graceful-stop.js).
        await stopAgentCliGracefully(child, { graceMs: 3000, credentialsFile: claudeCredentialsFile(invocation.env ?? process.env), request: () => {
          terminal.write('\x03');
          setTimeout(() => {
            if (child.exitCode == null && child.signalCode == null) try { terminal.write('\x03'); } catch { /* Exited. */ }
          }, 200).unref?.();
        } });
        try { terminal.kill(); } catch { /* Already exited. */ }
      }
      // Confirm the exit from the process table when node-pty stays silent,
      // so the session's done (and the turn waiting on it) always settles.
      if (terminal && watchExit && !exitHandled) {
        const deadline = Date.now() + EXIT_CONFIRM_MS;
        while (!exitHandled && Date.now() < deadline && alive(child.pid)) await delay(100);
        if (!exitHandled && !alive(child.pid)) handleExit({ exitCode: 1, lost: true });
      }
      await fs.rm(settingsPath, { force: true });
      await fs.rm(reasoningMod, { recursive: true, force: true, maxRetries: 5 });
    })();
    return stopPromise;
  }
  return { child, done, stop, getStderr: () => failure?.message ?? '',
    get completedText() { return lastCommitted ? textOf(lastCommitted.content) : undefined; },
    pauseOutput() { outputPaused = true; },
    resumeOutput() {
      outputPaused = false;
      const lines = pendingOutput.splice(0); pendingBytes = 0;
      for (const line of lines) if (!closed) child.stdout.write(line);
    },
    async send(content, signal) {
      signal?.throwIfAborted();
      status('Starting interactive session.');
      const available = await Promise.race([bridge.ready, done.then(() => false), new Promise(resolve => { startupTimer = setTimeout(() => resolve(false), 15_000); })]);
      clearTimeout(startupTimer); signal?.throwIfAborted();
      if (!available || closed) {
        const error = failure ?? new Error('Claude interactive startup did not finish. Open Terminal and run claude once to complete any remaining setup or sign-in, then retry.');
        fail(error); throw error;
      }
      await hookChain;
      if (failure || closed) throw failure ?? new Error('Interactive Claude session closed.');
      status('Sending message.');
      displayText = ''; emittedText = ''; committedText = ''; batches.clear(); lastCommitted = null; acceptedSubmission = null;
      streamedThoughts.clear(); reasoningBytes = 0;
      liveText = ''; confirmedText = ''; livePreview = true; streamedTexts.clear();
      expectedCommand = bridge.queuePrompt(content);
      inFlight = true;
      clearTimeout(transcriptTimer);
      const epoch = ++transcriptEpoch;
      transcriptTimer = setTimeout(() => pollTranscript(epoch), 100);
      if (!submitted) await delay(200, undefined, { signal });
      terminal.write(`\x1b[200~${expectedCommand}\x1b[201~`);
      await delay(200, undefined, { signal });
      if (closed) throw new Error('Interactive Claude session closed.');
      terminal.write('\r');
      submitted = true;
    },
    // Native Claude can await an MCP result before persisting its response.
    async beforeHandoff(call) {
      const deadline = Date.now() + HANDOFF_COMMIT_WAIT_MS;
      while (!closed && !failure) {
        const snapshot = await reader.read();
        if (snapshot.stable) {
          commitAvailable(snapshot);
          const message = claimCall(snapshot.messages, call);
          if (message) return message;
        }
        if (Date.now() >= deadline) { deferredCalls.push(call); return null; }
        await delay(50);
      }
      throw failure ?? new Error('Interactive Claude session closed.');
    },
  };
}
