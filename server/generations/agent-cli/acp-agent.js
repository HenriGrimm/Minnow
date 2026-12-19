import { PassThrough } from 'node:stream';
import { createCliRpc } from './rpc.js';
import { cliHash } from './checkpoints.js';

const MAX_NATIVE_TOOL_RECOVERIES = 2;

/** Text, or the text and image blocks `buildAgentCliPrompt` returns, as ACP content. */
function acpContent(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return content.map(part => part.type === 'image'
    ? { type: 'image', mimeType: part.source.media_type, data: part.source.data } : { type: 'text', text: part.text });
}

/**
 * One ACP agent session whose only tools are Minnow's, reached through the
 * MCP bridge. Output rows use the stream-json shape the agent translator reads.
 *
 * `profile` holds what differs between agents:
 * - `name`: product name used in diagnostics ("Cursor", "Antigravity").
 * - `clientCapabilitiesMeta`: optional `_meta` for `clientCapabilities`.
 * - `authenticate(rpc, { init, signal })`: optional sign-in step after `initialize`.
 *   Throw with `acpAuthenticateFailed: true` when it is the login that failed.
 * - `permissionAllowed(params, names)`: true only for an exposed Minnow MCP tool.
 * - `unnamedMcpCall(update)`: true for a tool row that names its tool later.
 * - `prepareSession(rpc, { sessionId, result, invocation, signal })`: confirm or
 *   select the model (and effort) once a session is created or loaded.
 * - `usage(update)`: optional; token usage of one model request, from a `usage_update`.
 * - `mapError(error)`: optional rewrite of a preflight RPC error (sign-in messages).
 */
export async function openAcpAgent(invocation, profile, { tools = [], saved, onNativeData, signal } = {}) {
  const name = profile.name;
  const names = new Set(tools.map(row => row.name));
  const output = new PassThrough();
  let sessionId, loading = false, started = false, stopping = false, failure, resolveDone, activePrompt;
  let ledger = [], ledgerBytes = 0;
  const done = new Promise(resolve => { resolveDone = resolve; });
  const emit = row => output.write(`${JSON.stringify(row)}\n`);
  const rpc = createCliRpc({ ...invocation, argsPrefix: [] }, { name: `${name} ACP`, jsonrpc: true, onRequest: async row => {
    if (row.method === 'session/request_permission' && row.params?.sessionId === sessionId) {
      const call = row.params.toolCall;
      const known = ledger.findLast(entry => entry.toolId === call?.toolCallId);
      const identity = { name: known?.name, title: known?.title, rawInput: known?.input, ...call };
      if (!stopping && !activePrompt?.rejection && profile.permissionAllowed({ toolCall: identity }, names)) {
        const allow = row.params.options?.find(option => option.kind === 'allow_once');
        if (allow) { await rpc.respond(row.id, { outcome: { outcome: 'selected', optionId: allow.optionId } }); return; }
      }
      // Cancellation must also resolve outstanding permissions. Never select
      // an allow option for a native call, even when no reject option exists.
      if (!stopping && !activePrompt?.rejection) rejectNativeTool(identity);
      await rpc.respond(row.id, { outcome: { outcome: 'cancelled' } });
      return;
    }
    await rpc.respond(row.id, null, { code: -32601, message: 'Only exposed Minnow tools are allowed.' });
    fail(new Error(`${name} requested an unsupported blocking extension (${row.method}).`));
  } });
  rpc.child.stdout.on('data', chunk => onNativeData?.(chunk));
  rpc.child.once('close', code => { output.end(); resolveDone({ code: code ?? 1, stderr: failure?.message ?? '' }); });
  rpc.child.once('error', error => { failure = error; resolveDone({ code: 1, stderr: error.message }); });
  function fail(error) {
    if (failure) return;
    failure = error;
    emit({ type: 'error', message: error.message });
    void rpc.close().catch(() => {});
  }
  rpc.onFailure(error => { if (started) fail(error); });
  function rejectNativeTool(call) {
    const label = [call?.title, call?.name, call?.rawInput?.toolName, call?.kind]
      .find(value => typeof value === 'string' && value.trim()) ?? 'unknown tool';
    const toolName = JSON.stringify(label.replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 160));
    const message = `${name} rejected unexposed native tool ${toolName}. Only exposed Minnow MCP tools are allowed.`;
    if (!activePrompt) { fail(new Error(message)); return; }
    if (activePrompt.rejection || stopping) return;
    activePrompt.rejection = message;
    onNativeData?.(Buffer.from(`[Minnow] ${message}\n`));
    // ACP tool_call is a notification, not an execution request we can answer.
    // Stop this prompt, wait for its response, then correct within this session.
    activePrompt.cancellation = rpc.notify('session/cancel', { sessionId });
    void activePrompt.cancellation.catch(fail);
  }
  async function prompt(content, sendSignal) {
    let blocks = acpContent(content);
    for (let recoveries = 0; !stopping && !failure && !sendSignal?.aborted; recoveries++) {
      const turn = {};
      activePrompt = turn;
      record({ role: 'user', text: blocks.filter(block => block.type === 'text').map(block => block.text).join('') });
      profile.startPrompt?.();
      let result;
      try {
        result = await rpc.request('session/prompt', { sessionId, prompt: blocks }, { signal: sendSignal, timeoutMs: 0 });
      } catch (error) {
        // Some agents acknowledge cancellation with the JSON-RPC cancelled
        // error rather than a PromptResponse. Other failures remain terminal.
        if (!turn.rejection || !error.message.includes('(-32800)')) {
          throw turn.rejection ? new Error(`${turn.rejection} ${error.message}`) : (profile.mapError?.(error) ?? error);
        }
      } finally { if (activePrompt === turn) activePrompt = null; }
      if (stopping || failure || sendSignal?.aborted) return;
      if (turn.rejection) {
        await turn.cancellation;
        if (recoveries >= MAX_NATIVE_TOOL_RECOVERIES) {
          throw new Error(`${turn.rejection} ${name} exceeded ${MAX_NATIVE_TOOL_RECOVERIES} recovery attempts.`);
        }
        blocks = acpContent(`${turn.rejection}\nContinue the original task using only the advertised tools from the minnow MCP server. Do not use native ${name} tools. Keep completed work and tool results; do not repeat successful calls.`);
        continue;
      }
      if (result.stopReason !== 'end_turn') throw new Error(`${name} prompt stopped (${result.stopReason}).`);
      emit({ type: 'result', subtype: 'success' });
      return;
    }
  }
  function record(row) {
    ledgerBytes += Buffer.byteLength(JSON.stringify(row));
    if (ledgerBytes > 8 * 1024 * 1024) throw new Error(`${name} native history exceeded its verification limit.`);
    const last = ledger.at(-1);
    if (row.role && row.role === last?.role) last.text += row.text;
    else if (row.toolId) {
      const previous = ledger.findLast(entry => entry.toolId === row.toolId);
      if (previous) Object.assign(previous, row); else ledger.push(row);
    } else ledger.push(row);
  }
  // Fixed field order: a live call learns its status before its output, while a
  // loaded one reports both in one row. The order must not change the digest.
  function digest() {
    return cliHash(ledger.map(({ role, text, title, kind, input, status, output }) =>
      role ? { role, text } : { title, kind, input, status, output }));
  }
  rpc.subscribe(row => {
    if (row.method !== 'session/update') return;
    const p = row.params ?? {}, u = p.update ?? {};
    if (!loading && p.sessionId !== sessionId) return;
    try {
      const type = u.sessionUpdate;
      if (type === 'user_message_chunk') {
        if (loading && u.content?.type === 'text') record({ role: 'user', text: u.content.text });
      } else if (type === 'agent_message_chunk') {
        if (u.content?.type !== 'text') throw new Error(`Unsupported ${name} response content.`);
        record({ role: 'assistant', text: u.content.text });
        if (!loading && started && !activePrompt?.rejection) emit({ type: 'assistant', message: { content: [{ type: 'text', text: u.content.text }] } });
      } else if (type === 'agent_thought_chunk') {
        if (!loading && started && u.content?.type === 'text') emit({ type: 'thinking', text: u.content.text });
      } else if (type === 'usage_update') {
        const usage = !loading && started ? profile.usage?.(u) : null;
        if (usage) emit({ type: 'usage', usage });
      } else if (type === 'tool_call' || type === 'tool_call_update') {
        // Check every identity the agent reports, not only the first row: an
        // MCP placeholder can stay unnamed until a later tool_call_update.
        const identifies = type === 'tool_call' || u.title != null || u.rawInput != null;
        if (!loading && identifies && !profile.permissionAllowed({ toolCall: u }, names) && !profile.unnamedMcpCall(u)) {
          rejectNativeTool(u);
        }
        const known = ledger.findLast(entry => entry.toolId === u.toolCallId);
        record({ ...(known ?? {}), toolId: u.toolCallId, ...(u.name ? { name: u.name } : {}), ...(u.title ? { title: u.title } : {}),
          ...(u.kind ? { kind: u.kind } : {}), ...(u.rawInput != null ? { input: u.rawInput } : {}),
          ...(u.rawOutput != null ? { output: u.rawOutput } : {}), ...(u.status ? { status: u.status } : {}) });
      }
    } catch (error) { fail(error); }
  });
  try {
    const init = await rpc.request('initialize', { protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false,
        ...(profile.clientCapabilitiesMeta ? { _meta: profile.clientCapabilitiesMeta } : {}) },
      clientInfo: { name: 'minnow', version: '1' } }, { signal });
    if (init.protocolVersion !== 1 || init.agentCapabilities?.loadSession !== true) throw new Error(`${name} ACP does not support verified session loading.`);
    await profile.authenticate?.(rpc, { init, signal });
    // ACP sessions must receive the bridge explicitly. Project MCP discovery
    // can finish after the first prompt, leaving the model with no Minnow tools.
    const params = { cwd: invocation.cwd, mcpServers: invocation.mcpServers ?? [] };
    const prepare = (id, result) => profile.prepareSession(rpc, { sessionId: id, result, invocation, signal });
    let method = 'new';
    if (saved) {
      loading = true;
      try {
        const loaded = await rpc.request('session/load', { ...params, sessionId: saved.nativeId }, { signal });
        loading = false;
        await prepare(saved.nativeId, loaded);
        if (failure || digest() !== saved.nativeDigest) throw new Error(`${name} saved history failed verification.`);
        sessionId = saved.nativeId; method = 'resumed';
      } catch (error) {
        // A login refused while loading fails a new session the same way.
        if (profile.mapError?.(error)) throw profile.mapError(error);
        ledger = []; ledgerBytes = 0; method = 'rebuilt';
      } finally { loading = false; }
    }
    if (!sessionId) {
      let created;
      try { created = await rpc.request('session/new', params, { signal }); }
      catch (error) { throw profile.mapError?.(error) ?? error; }
      if (typeof created?.sessionId !== 'string' || !created.sessionId || created.sessionId.length > 512) throw new Error(`${name} ACP returned an invalid session ID.`);
      await prepare(created.sessionId, created);
      sessionId = created.sessionId;
      // An agent can persist a session only after its first prompt, so an empty
      // session may not load back. A later failed load rebuilds instead.
      if (failure) throw failure;
    }
    return {
      child: { stdout: output, stderr: rpc.child.stderr, get pid() { return rpc.child.pid; },
        get exitCode() { return rpc.child.exitCode; }, get signalCode() { return rpc.child.signalCode; } },
      done, nativeId: sessionId, method, digest, rpc,
      async send(text, sendSignal) {
        if (failure) throw failure;
        started = true;
        void prompt(text, sendSignal).catch(error => { if (!stopping && !sendSignal?.aborted) fail(error); });
      },
      async stop() {
        stopping = true;
        if (started) await rpc.notify('session/cancel', { sessionId }).catch(() => {});
        await rpc.close();
      },
    };
  } catch (error) {
    try { await rpc.close(); }
    catch {
      // Do not start another transport while this preflight child still
      // owns its private configuration and bridge files.
      if (rpc.child.pid && rpc.child.exitCode == null && rpc.child.signalCode == null) {
        error.cliTerminationUnconfirmed = true;
        error.cliProcessRun = { child: rpc.child, done, stop: () => rpc.close() };
      }
    }
    throw error;
  }
}
