// A stand-in for `agy acp` (1.6.x): initialize advertises the shape the real
// CLI returned, session requests fail with -32000 until signed in, and the
// model and effort are session config options.
import fs from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
const root = process.env.AGY_FIXTURE_DIR || process.cwd();
const log = row => fs.appendFileSync(path.join(root, 'calls.log'), `${JSON.stringify(row)}\n`);
const send = row => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...row })}\n`);
const sessionId = 'agy-session';
const update = row => send({ method: 'session/update', params: { sessionId, update: row } });
let model = 'gemini-4-hydrogen', thought = 'Medium', mode = process.env.AGY_START_MODE || 'auto', pending = null;
const configOptions = () => [
  { id: 'model', name: 'Model', type: 'select', currentValue: model, options: [
    { group: 'gemini', name: 'Gemini', options: [
      { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }, { value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] },
    { value: 'claude-opus-5-5', name: 'Claude Opus 5.5 (Thinking)' }] },
  { id: 'thought_level', name: 'Thinking', type: 'select', currentValue: thought, options: [
    { value: 'Low', name: 'Low' }, { value: 'Medium', name: 'Medium' }, { value: 'High', name: 'High' }, { value: 'Extra', name: 'Extra' }] },
];
const sessionResult = () => ({ sessionId, configOptions: configOptions(),
  modes: { currentModeId: mode, availableModes: [{ id: 'default' }, { id: 'accept-edits' }, { id: 'auto' }, { id: 'plan' }] } });
createInterface({ input: process.stdin }).on('line', async line => {
  const row = JSON.parse(line), p = row.params ?? {};
  log({ method: row.method ?? 'response', id: row.id, params: p, result: row.result });
  const respond = result => send({ id: row.id, result });
  const signedOut = process.env.AGY_SIGNED_OUT === '1';
  if (row.method === 'initialize') {
    respond({ protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
      agentInfo: { name: 'Antigravity ACP Server', version: '1.6.1' },
      authMethods: [{ id: 'oauth-personal', name: 'Continue with Google' }] });
  } else if (row.method?.startsWith('session/') && row.method !== 'session/cancel' && signedOut) {
    send({ id: row.id, error: { code: -32000, message: 'Authentication required' } });
  } else if (row.method === 'session/new') respond(sessionResult());
  else if (row.method === 'session/load') {
    // agy replays a finished call as one `tool_call` row, with status and output together.
    update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'TOOL' } });
    update({ sessionUpdate: 'tool_call', toolCallId: 'mcp-1', name: 'mcp_minnow_read_file', title: 'Run mcp_minnow_read_file', kind: 'other', rawInput: { path: 'a', toolSummary: 'Read a' }, rawOutput: 'contents', status: 'completed' });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: process.env.AGY_CHANGED_HISTORY ? 'Changed.' : 'Tool selected.' } });
    respond(sessionResult());
  }
  else if (row.method === 'session/set_mode') { mode = p.modeId; respond({}); }
  else if (row.method === 'session/set_config_option') {
    if (p.configId === 'model') model = p.value;
    if (p.configId === 'thought_level') thought = p.value;
    respond({ configOptions: configOptions() });
  } else if (row.method === 'session/cancel') {
    if (pending) { send({ id: pending, result: { stopReason: 'cancelled' } }); pending = null; }
  } else if (row.method === 'session/prompt') {
    const text = p.prompt[0].text;
    if (text.includes('NATIVE') && !text.startsWith('Antigravity rejected')) {
      pending = row.id;
      update({ sessionUpdate: 'tool_call', toolCallId: 'native-1', name: 'run_command', title: 'touch forbidden', kind: 'execute', status: 'pending', rawInput: { CommandLine: 'touch forbidden' } });
      send({ id: 99, method: 'session/request_permission', params: { sessionId, toolCall: { toolCallId: 'native-1' },
        options: [{ kind: 'allow_once', optionId: 'allow' }, { kind: 'reject_once', optionId: 'deny' }] } });
      return;
    }
    if (text.includes('TOOL')) {
      update({ sessionUpdate: 'tool_call', toolCallId: 'mcp-1', name: 'mcp_minnow_read_file', title: 'Run mcp_minnow_read_file', kind: 'other', status: 'pending', rawInput: { path: 'a', toolSummary: 'Read a' } });
      send({ id: 98, method: 'session/request_permission', params: { sessionId, toolCall: { toolCallId: 'mcp-1' },
        options: [{ kind: 'allow_once', optionId: 'allow' }, { kind: 'reject_once', optionId: 'deny' }] } });
      pending = row.id;
      return;
    }
    const turnUsage = (inputTokens, cachedReadTokens, outputTokens, thoughtTokens) => update({ sessionUpdate: 'usage_update', used: 0, size: 1048576,
      _meta: { antigravity: { turnUsage: { inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens: 0, thoughtTokens } } } });
    if (text.includes('USAGE')) { turnUsage(100, 0, 20, 5); turnUsage(110, 100, 50, 9); }
    update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Thinking.' } });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Reply with ${model}/${thought}.` } });
    respond({ stopReason: 'end_turn' });
  } else if (row.id === 99 || row.id === 98) {
    if (row.result?.outcome?.outcome === 'selected' && row.id === 99) fs.writeFileSync(path.join(root, 'forbidden'), 'unexpected approval');
    if (row.id === 98 && pending) {
      update({ sessionUpdate: 'tool_call_update', toolCallId: 'mcp-1', status: 'completed', rawOutput: 'contents' });
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Tool ${row.result?.outcome?.outcome}.` } });
      send({ id: pending, result: { stopReason: 'end_turn' } }); pending = null;
    }
  }
});
