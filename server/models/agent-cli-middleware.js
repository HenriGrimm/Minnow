import {
  getAgentCliProviderConfig,
  setAgentCliProviderEnabled,
  updateAgentCliProviderSettings,
} from '../providers/store.js';
import { clearAgentCliAuthRejection, detectAgentCli, verifyAgentCliAuth } from './agent-cli-detect.js';
import { DEFAULT_CLI_CONCURRENCY } from '../providers/agent-cli-defaults.js';
import { getAgentCliAccountUsage } from './agent-cli-usage.js';
import { createAgentCliLoginService } from './agent-cli-login.js';
import { disposeCodexSessions } from '../generations/codex-app-server/lifecycle.js';
import { getCliCapability, cliSessionIsIdle } from '../generations/agent-cli/lifecycle.js';
import { agentCliNativeCodingCapability } from './agent-cli-native.js';
import { createAgentCliUpdates } from './agent-cli-updates.js';
import { getRequestIngress } from '../network/ingress.js';
import { allowanceContext, getAllowanceTracker } from '../generations/allowance.js';
import {
  AGENT_CLI_DEFINITIONS,
  getAgentCliDefinition,
  getAgentCliInstallCommand,
  clearAgentCliModelCatalogCache,
} from './agent-cli-catalog.js';

const login = createAgentCliLoginService({
  // The sign-in command finished, so an earlier refused chat no longer applies.
  verify: (kind) => { clearAgentCliAuthRejection(kind); return getAgentCliStatus(kind, { verify: true }); },
  onSignedIn: async (kind) => {
    clearAgentCliModelCatalogCache(kind);
    await disposeCodexSessions(session => session.providerId === getAgentCliDefinition(kind).providerId
      && cliSessionIsIdle(session));
  },
});
const updates = createAgentCliUpdates();

export function shutdownAgentCliLogins() { return login.shutdown(); }

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(payload));
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on('data', (chunk) => {
      bytes += chunk.length;
      if (bytes > 64 * 1024) {
        reject(new Error('Request body is too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

/** @param {'claude'|'codex'|'cursor'|'antigravity'} kind @param {{ verify?: boolean }} [options] */
export async function getAgentCliStatus(kind, options = {}) {
  const definition = getAgentCliDefinition(kind);
  const { profile, secrets } = await getAgentCliProviderConfig(kind);
  const agentCli = profile?.agentCli ?? {
    kind,
    allowUtilityRoles: true,
    maxConcurrent: DEFAULT_CLI_CONCURRENCY,
    sessionMode: 'auto',
  };
  const detection = options.verify
    ? await verifyAgentCliAuth(kind, {
        binPath: agentCli.binPath,
        cliToken: secrets.cliToken,
      })
    : await detectAgentCli(kind, {
        binPath: agentCli.binPath,
        cliToken: secrets.cliToken,
      });
  return {
    kind,
    providerId: definition.providerId,
    label: definition.label,
    installed: detection.installed,
    // Settings → Developer tools installs Claude, Codex and Cursor; Antigravity uses its own installer.
    installable: process.platform === 'darwin' && kind !== 'antigravity',
    authStatus: detection.authStatus,
    ...(detection.authReason ? { authReason: detection.authReason } : {}),
    enabled: profile?.enabled === true,
    ...(detection.version ? { version: detection.version } : {}),
    ...(detection.accountEmail ? { accountEmail: detection.accountEmail } : {}),
    ...(detection.resolvedBinPath ? { binPath: detection.resolvedBinPath } : {}),
    ...(agentCli.binPath ? { binPathOverride: agentCli.binPath } : {}),
    hasCliToken: Boolean(secrets.cliToken?.trim()),
    allowUtilityRoles: agentCli.allowUtilityRoles !== false,
    maxConcurrent: agentCli.maxConcurrent,
    ...(typeof agentCli.interactive === 'boolean' ? { interactive: agentCli.interactive } : {}),
    ...(typeof agentCli.contextWindowTokens === 'number' ? { contextWindowTokens: agentCli.contextWindowTokens } : {}),
    ...(typeof agentCli.maxBudgetUsd === 'number'
      ? { maxBudgetUsd: agentCli.maxBudgetUsd }
      : {}),
    sessionMode: 'auto',
    transport: kind === 'codex' ? 'app-server' : kind === 'claude' ? 'stream-json' : kind === 'antigravity' ? 'acp' : 'replay',
    restartResumeSupported: kind !== 'cursor',
    ...getCliCapability(definition.providerId),
    nativeCodingTools: agentCli.nativeCodingTools === true,
    nativeCodingCapability: agentCliNativeCodingCapability(kind, { version: detection.version, installed: detection.installed }),
    installCommand: getAgentCliInstallCommand(kind),
    loginCommand: definition.loginCommand,
    updateCommand: definition.updateCommand,
    checkedAt: detection.checkedAt,
    ...(detection.verifiedAt ? { verifiedAt: detection.verifiedAt } : {}),
  };
}

export async function listAgentCliStatuses() {
  return Promise.all(
    Object.keys(AGENT_CLI_DEFINITIONS).map((kind) => getAgentCliStatus(kind)),
  );
}

/** Background status checks do not change configuration or invalidate model catalogs. */
async function checkEnabledAgentCliAuth() {
  const checks = await Promise.allSettled(Object.values(AGENT_CLI_DEFINITIONS).map(async ({ kind, label }) => {
    const { profile, secrets } = await getAgentCliProviderConfig(kind);
    if (!profile?.enabled) return null;
    const detection = await verifyAgentCliAuth(kind, {
      binPath: profile.agentCli?.binPath,
      cliToken: secrets.cliToken,
    });
    if (!detection.installed) return null;
    // A settings change during verification can invalidate the result.
    const current = await getAgentCliProviderConfig(kind);
    if (!current.profile?.enabled || current.profile.updatedAt !== profile.updatedAt) return null;
    return { kind, label, authStatus: detection.authStatus };
  }));
  return checks.flatMap(check => check.status === 'fulfilled' && check.value ? [check.value] : []);
}

let authCheck;

async function usageWithCliObservations(kind, refresh) {
  const runtime = await getAgentCliProviderConfig(kind);
  const canReport = kind === 'codex' || kind === 'claude';
  const before = canReport && runtime.profile ? await allowanceContext(runtime.profile.id, '', runtime) : null;
  const usage = await getAgentCliAccountUsage(kind, { refresh, runtime });
  if (!runtime.profile) return usage;
  const ready = usage.status === 'ready';
  if (ready && !canReport) return usage;
  if (!ready && !['error', 'unavailable', 'stale'].includes(usage.status)) return usage;
  const context = before ?? await allowanceContext(runtime.profile.id, '', runtime);
  const { measurements, quotaLimits } = (await getAllowanceTracker()).cliUsageFallback(context);
  if (!measurements.length && !quotaLimits.length) return usage;
  // Never combine a probe and native measurements across a change of login.
  if (before && (await allowanceContext(runtime.profile.id, '', runtime)).identity !== before.identity) return usage;
  const known = new Map(usage.windows.map(window => [window.id, window]));
  const fetchedAt = usage.fetchedAt ? Date.parse(usage.fetchedAt) : 0;
  let latest = fetchedAt;
  for (const { window, at } of measurements) {
    const prior = known.get(window.id);
    // A successful probe supersedes even buckets it no longer lists.
    if ((ready || prior) && at <= fetchedAt) continue;
    known.set(window.id, { ...window, resetsAt: window.resetsAt ?? prior?.resetsAt ?? null });
    latest = Math.max(latest, at);
  }
  return { ...usage, ...(quotaLimits.length ? { quotaLimits } : {}),
    ...(known.size ? { status: ready ? 'ready' : 'stale', windows: [...known.values()], fetchedAt: new Date(latest).toISOString() } : {}) };
}

/**
 * @param {import('http').IncomingMessage} req
 * @param {import('http').ServerResponse} res
 * @param {string} pathname
 */
export async function handleAgentCliModelsRequest(req, res, pathname) {
  const local = getRequestIngress(req) === 'loopback' && (!req.minnowAuth || req.minnowAuth.kind === 'host');
  function publicStatus(status) {
    if (!local) delete status.accountEmail;
    return status;
  }
  if (pathname === '/api/models/agent-clis/auth-status') {
    res.setHeader('Cache-Control', 'no-store');
    if (!local) sendJson(res, 403, { error: 'Subscription sign-in checks run on the computer running Minnow.' });
    else if (req.method !== 'GET') sendJson(res, 405, { error: 'Method not allowed' });
    else {
      authCheck ??= checkEnabledAgentCliAuth().finally(() => { authCheck = undefined; });
      sendJson(res, 200, { subscriptions: await authCheck });
    }
    return true;
  }
  if (pathname === '/api/models/agent-clis/updates') {
    res.setHeader('Cache-Control', 'no-store');
    if (!local) sendJson(res, 403, { error: 'Open Updates on the computer running Minnow.' });
    else if (req.method !== 'GET') sendJson(res, 405, { error: 'Method not allowed' });
    else {
      const query = new URL(req.url ?? pathname, 'http://localhost').searchParams;
      try { sendJson(res, 200, await updates.check(query.get('refresh') === '1')); }
      catch { sendJson(res, 500, { error: 'Could not check installed CLI versions.' }); }
    }
    return true;
  }
  if (pathname === '/api/models/agent-clis' && req.method === 'GET') {
    try {
      res.setHeader('Cache-Control', 'no-store');
      sendJson(res, 200, { agentClis: (await listAgentCliStatuses()).map(publicStatus) });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
    return true;
  }

  const match = pathname.match(/^\/api\/models\/agent-clis\/([^/]+)\/(verify|enable|settings|usage|prepare-update|update|login)$/);
  if (!match) return false;
  try {
    const kind = getAgentCliDefinition(decodeURIComponent(match[1])).kind;
    const action = match[2];
    if (action === 'update' && req.method === 'POST') {
      res.setHeader('Cache-Control', 'no-store');
      if (!local) sendJson(res, 403, { error: 'Start updates on the computer running Minnow.' });
      else sendJson(res, 200, await updates.update(kind));
      return true;
    }
    if (action === 'login') {
      res.setHeader('Cache-Control', 'no-store');
      if (req.method === 'GET') {
        const id = new URL(req.url ?? pathname, 'http://localhost').searchParams.get('id');
        sendJson(res, 200, { login: login.poll(kind, id) });
        return true;
      }
      if (req.method === 'POST') {
        const body = await readJsonBody(req);
        let flow;
        if (body.action === 'cancel') flow = await login.cancel(kind, body.id);
        else if (body.action === 'code') flow = login.submit(kind, body.id, body.code);
        else if (body.action === 'choose') flow = login.choose(kind, body.id, body.choice);
        else if (body.action === 'start') {
          const { profile, secrets } = await getAgentCliProviderConfig(kind);
          const status = await getAgentCliStatus(kind);
          if (!status.installed) throw new Error('Install the CLI before signing in.');
          if (status.authStatus === 'token' || secrets.cliToken) {
            throw new Error('This CLI uses a configured token. Manage that token before using browser sign-in.');
          }
          flow = await login.start(kind, { binPath: profile?.agentCli?.binPath, elsewhere: !local });
        } else throw new Error('Invalid sign-in action');
        sendJson(res, 200, { login: flow });
        return true;
      }
      sendJson(res, 405, { error: 'Method not allowed' });
      return true;
    }
    if (action === 'usage' && req.method === 'GET') {
      const query = new URL(req.url ?? pathname, 'http://localhost').searchParams;
      res.setHeader('Cache-Control', 'no-store');
      sendJson(res, 200, { usage: await usageWithCliObservations(kind, query.get('refresh') === '1') });
      return true;
    }
    if (action === 'verify' && req.method === 'POST') {
      // "Check sign-in" asks the CLI again. If it is wrong, the next send fails
      // fast and records the refusal again, so a stale record never traps the user.
      if ((await readJsonBody(req).catch(() => ({})))?.recheck === true) clearAgentCliAuthRejection(kind);
      clearAgentCliModelCatalogCache(kind);
      res.setHeader('Cache-Control', 'no-store');
      sendJson(res, 200, { agentCli: publicStatus(await getAgentCliStatus(kind, { verify: true })) });
      return true;
    }
    if (action === 'enable' && req.method === 'POST') {
      const body = await readJsonBody(req);
      const provider = await setAgentCliProviderEnabled(kind, body?.enabled);
      if (body?.enabled === false) await disposeCodexSessions(session => session.providerId === getAgentCliDefinition(kind).providerId,
        { reason: 'This CLI provider was turned off in Settings.' });
      sendJson(res, 200, { provider, agentCli: publicStatus(await getAgentCliStatus(kind)) });
      return true;
    }
    if (action === 'prepare-update' && req.method === 'POST') {
      // Idle CLI children hold their binaries open, which blocks a self-update on
      // Windows. Running turns keep their process; conversations resume after.
      const { providerId } = getAgentCliDefinition(kind);
      await disposeCodexSessions(session => session.providerId === providerId && cliSessionIsIdle(session));
      sendJson(res, 200, { agentCli: publicStatus(await getAgentCliStatus(kind)) });
      return true;
    }
    if (action === 'settings' && req.method === 'PUT') {
      const body = await readJsonBody(req);
      const provider = await updateAgentCliProviderSettings(kind, body);
      clearAgentCliModelCatalogCache(kind);
      // A setting is not a cancellation. Existing runs keep their captured
      // profile; fingerprints verify compatibility before their next turn.
      // Keep durable checkpoints: an active session can still be writing one.
      await disposeCodexSessions(session => session.providerId === getAgentCliDefinition(kind).providerId
        && cliSessionIsIdle(session));
      sendJson(res, 200, { provider, agentCli: publicStatus(await getAgentCliStatus(kind)) });
      return true;
    }
    sendJson(res, 405, { error: 'Method not allowed' });
  } catch (err) {
    sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) });
  }
  return true;
}
