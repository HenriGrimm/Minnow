import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { cliHash } from './checkpoints.js';
import { resolveAgentCliBin, agentCliBinKind } from './resolve-bin.js';
import { getEffectiveWorkspaceRoot } from '../../runtime/path-access.js';
import { cliAccountIdentity } from './auth-identity.js';

function configRoot() { return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'); }
function nativeInputText(content, session) {
  if (typeof content === 'string') return content;
  return (content ?? []).filter((part, index, parts) => {
    if (part.type !== 'text') return false;
    // Interactive MCP prompts append an attribution for each imported image.
    // Only ignore the native annotation immediately following an image in this
    // session's own project folder; ordinary user text still compares exactly.
    if (session.transport !== 'claude-interactive' || parts[index - 1]?.type !== 'image') return true;
    const match = /^\[Image: source: ([^\r\n]+)\]$/.exec(part.text ?? '');
    if (!match) return true;
    const owned = path.resolve(session.identity.configRoot, 'projects', session.tempDir.replace(/[^a-zA-Z0-9]/g, '-'));
    return !path.resolve(match[1]).startsWith(owned + path.sep);
  }).map(part => part.text).join('');
}
export async function agentCliIdentity(settings, secrets = {}) {
  const kind = settings.kind === 'cursor-agent' ? 'cursor' : settings.kind;
  const bin = await resolveAgentCliBin({ kind: agentCliBinKind(kind), binPath: settings.binPath });
  const stat = await fs.stat(bin.command).catch(() => ({}));
  // Antigravity keeps its Google login in the OS keyring: there is no file to fingerprint.
  const authFiles = kind === 'antigravity' ? [] : kind === 'claude'
    ? [path.join(configRoot(), '.credentials.json'), path.join(configRoot(), '.claude.json'), path.join(os.homedir(), '.claude.json')]
    : [path.join(process.env.CURSOR_CONFIG_DIR || path.join(os.homedir(), '.cursor'), 'auth.json')];
  const auth = await Promise.all(authFiles.map(async file => {
    const data = await fs.readFile(file).catch(error => { if (error.code === 'ENOENT') return ''; throw error; });
    // Claude updates telemetry/preferences in .claude.json on ordinary turns.
    if (file.endsWith('.claude.json') && data.length) {
      try { return JSON.stringify(JSON.parse(data).oauthAccount ?? null); } catch { return ''; }
    }
    return cliAccountIdentity(data);
  }));
  const envAuth = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CURSOR_API_KEY', 'CURSOR_AUTH_TOKEN']
    .map(key => process.env[key] || '');
  // Claude OAuth access tokens are opaque. Its account metadata supplies the
  // stable identity when available; refresh must not invalidate every turn.
  if (kind === 'claude' && auth.slice(1).some(value => {
    try { const account = JSON.parse(value); return account?.accountUuid || account?.userId; } catch { return false; }
  })) auth[0] = 'oauth-account-metadata';
  return { workspace: getEffectiveWorkspaceRoot(), binary: [bin.command, bin.argsPrefix, stat.size, stat.mtimeMs],
    settings, account: cliHash([...auth.map(cliHash), secrets, envAuth]), configRoot: kind === 'claude' ? configRoot() : undefined };
}

/** Native transcripts remain opaque; never synthesize or modify their records. */
export async function snapshotClaudeSession(session, { allowClosed = false } = {}) {
  const projects = path.join(session.identity.configRoot, 'projects');
  const expectedKey = session.tempDir.replace(/[^a-zA-Z0-9]/g, '-');
  const projectFile = path.join(projects, expectedKey, `${session.nativeId}.jsonl`);
  const destination = path.join(session.cacheDir, `${session.nativeId}.jsonl`);
  const text = content => typeof content === 'string' ? content : (content ?? []).filter(part => part.type === 'text').map(part => part.text).join('');
  let data;
  let file;
  let reason = 'Native transcript has not been written; restart will rebuild.';
  const deadline = Date.now() + 2000;
  do {
    if (session.closed && !allowClosed) return null;
    for (const source of session.resume ? [session.resumePath, projectFile].filter(Boolean) : [projectFile]) {
      const parent = await fs.lstat(path.dirname(source)).catch(() => null);
      const stat = await fs.lstat(source).catch(() => null);
      if (parent?.isDirectory() && !parent.isSymbolicLink() && stat?.isFile() && !stat.isSymbolicLink() && stat.size <= 64 * 1024 * 1024) {
        const candidate = await fs.readFile(source);
        const prefix = session.nativeVerifiedPrefix;
        // Some CLI versions leave the resume seed untouched and append only
        // to their project log. That exact seed is stale, not tampered with.
        if (source === session.resumePath && prefix && candidate.length < prefix.bytes
          && cliHash(candidate) === session.resume?.nativeDigest) continue;
        if (prefix && (candidate.length < prefix.bytes || cliHash(candidate.subarray(0, prefix.bytes)) !== prefix.digest)) {
          session.reason = 'Native conversation history changed; restart will rebuild.';
          return null;
        }
        try {
          // Pending-call verification only needs the newly appended records.
          // Keep hashing the opaque prefix, but avoid reparsing a long build's
          // entire transcript at every tool boundary.
          const unread = session.pendingSnapshotCalls?.length && prefix ? candidate.subarray(prefix.bytes) : candidate;
          let rows = unread.toString('utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
          if (session.pendingSnapshotCalls?.length) {
            // Claude can execute one native message's MCP calls serially. Later
            // handoffs then refer to tool_use rows already in the saved prefix.
            if (prefix && !rows.some(row => row.type === 'assistant' && row.message?.id === session.completedNativeMessageId)) {
              rows = candidate.toString('utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
            }
            const nativeCalls = rows.filter(row => row.type === 'assistant' && row.message?.id === session.completedNativeMessageId)
              .flatMap(row => row.message.content ?? []).filter(part => part.type === 'tool_use');
            const uniqueCalls = [...new Map(nativeCalls.map(call => [call.id, call])).values()];
            // Independent MCP requests can reach the bridge out of order.
            const unmatched = [...uniqueCalls];
            // Undispatched native calls have never reached Minnow execution.
            // Only the handed-off subset is marked completed during recovery.
            if (uniqueCalls.length >= session.pendingSnapshotCalls.length && session.pendingSnapshotCalls.every(call => {
              try {
                const index = unmatched.findIndex(native => native.name === `mcp__minnow__${call.function.name}`
                  && cliHash(native.input) === cliHash(JSON.parse(call.function.arguments)));
                if (index < 0) return false;
                unmatched.splice(index, 1);
                return true;
              } catch { return false; }
            })) { data = candidate; file = source; break; }
            reason = 'Native transcript has not committed the tool handoff; restart will rebuild.';
            continue;
          }
          const assistant = rows.findLast(row => row.type === 'assistant' && row.message?.content?.some(part => part.type === 'text'));
          const assistantText = assistant ? rows.filter(row => row.type === 'assistant' && row.message?.id === assistant.message.id)
            .map(row => text(row.message.content)).join('') : '';
          const user = rows.findLast(row => row.type === 'user' && (typeof row.message?.content === 'string'
            || Array.isArray(row.message?.content) && row.message.content.some(part => part.type === 'text' || part.type === 'image')));
          if (assistant && user && (!session.completedNativeMessageId || assistant.message.id === session.completedNativeMessageId)
            && assistantText === session.completedText
            && nativeInputText(user.message.content, session) === text(session.lastNativeInput)) { data = candidate; file = source; break; }
          reason = !assistant || !user ? 'Native transcript is missing the completed exchange; restart will rebuild.'
            : assistantText !== session.completedText ? 'Native transcript has not committed the final response; restart will rebuild.'
              : 'Native transcript has not committed the latest input; restart will rebuild.';
        } catch { /* A buffered native write can leave the final JSONL row incomplete. */ }
      }
    }
    if (data) break;
    await new Promise(resolve => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  if (!data || session.closed && !allowClosed) { session.reason = reason; return null; }
  if (file !== destination) {
    await fs.writeFile(`${destination}.tmp`, data, { mode: 0o600 });
    await fs.rename(`${destination}.tmp`, destination);
  }
  session.nativeSource = file;
  const digest = cliHash(data);
  session.nativeVerifiedPrefix = { bytes: data.length, digest };
  return digest;
}
export async function verifyClaudeContinuation(session) {
  if (!session.nativeSource || !session.nativeVerifiedPrefix) return false;
  const stat = await fs.lstat(session.nativeSource).catch(() => null);
  if (!stat?.isFile() || stat.isSymbolicLink() || stat.size > 64 * 1024 * 1024) return false;
  const data = await fs.readFile(session.nativeSource).catch(() => null);
  const prefix = session.nativeVerifiedPrefix;
  return Boolean(data && data.length >= prefix.bytes && cliHash(data.subarray(0, prefix.bytes)) === prefix.digest);
}
export async function verifyClaudeSnapshot(record) {
  if (!record?.nativeDigest || !/^[a-f0-9-]{36}$/i.test(record.nativeId)) return false;
  const file = path.join(record.dir, `${record.nativeId}.jsonl`);
  const stat = await fs.lstat(file).catch(() => null);
  if (!stat?.isFile() || stat.isSymbolicLink() || stat.size > 64 * 1024 * 1024) return false;
  return cliHash(await fs.readFile(file)) === record.nativeDigest;
}
export async function removeOwnedClaudeTranscript(session) {
  if (!session.nativeSource || !session.identity?.configRoot || !/^[a-f0-9-]{36}$/i.test(session.nativeId)) return;
  const projects = path.resolve(session.identity.configRoot, 'projects');
  const project = path.join(projects, session.tempDir.replace(/[^a-zA-Z0-9]/g, '-'));
  const parent = path.dirname(path.resolve(session.nativeSource));
  if (parent === project && path.basename(session.nativeSource) === `${session.nativeId}.jsonl`) await fs.rm(session.nativeSource, { force: true });
  if (session.transport === 'claude-interactive') {
    const assets = path.join(project, session.nativeId);
    const stat = await fs.lstat(assets).catch(() => null);
    const projectStat = await fs.lstat(project).catch(() => null);
    if (path.dirname(assets) === project && projectStat?.isDirectory() && !projectStat.isSymbolicLink() && stat?.isDirectory() && !stat.isSymbolicLink()) {
      await fs.rm(assets, { recursive: true, force: true, maxRetries: 5 });
    }
  }
}
