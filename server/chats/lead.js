/**
 * The workspace Lead: one ordinary chat per project that starts other chats,
 * hears back when they finish or need the user, and relays.
 *
 * Storage is three additive tables in sessions.db:
 *   chat_leads        project → its Lead chat (one each)
 *   chat_watches      a chat the Lead started → the Lead, with the authority it
 *                     was created under (policy ceiling and checkout identity)
 *   chat_lead_events  "this chat finished / needs you" notes waiting to wake the Lead
 *
 * A watch is the Lead's standing grant for that one chat: the person approved
 * creating it (or runs in Full access), so later reads, follow-ups and stops
 * from the Lead do not ask again. The grant never widens: a follow-up is still
 * checked against the Lead's live policy and the watch's saved ceiling.
 */
import { createHash } from 'node:crypto';
import { ChatContractError } from './contracts.js';
import { assertCallerCanTarget, createChatCaller, projectChatPolicyToWorkspace } from './caller.js';
import { createChatPolicy, assertChatPolicyWithinCeiling, assertChatToolAllowed } from './policy.js';
import { readChatActivity } from './activity.js';
import { leadImageLinks } from './lead-images.js';
import { checkoutKey } from './checkout-identity.js';
import { rebindChatWorkspacePolicy } from './workspace-preparation.js';
import { readGitBinding } from './worktree-binding.js';

export { initChatLeadSchema, readChatLeadProjection } from './lead-schema.js';

export const LEAD_LIMITS = Object.freeze({
  /** Chats the Lead may have working at once. */
  maxWorkingChats: 10,
  /** Updates that may wake the Lead between two of the person's messages. */
  maxWakesBetweenMessages: 20,
  /** Updates folded into one wake. */
  maxEventsPerWake: 12,
});

const ACTIVE_EXECUTIONS = new Set(['queued', 'waiting_for_host', 'waiting_for_model', 'loading_model', 'running', 'waiting',
  'waiting_for_agents', 'waiting_for_input', 'waiting_for_approval', 'stopping']);
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 40);
const parse = (value, fallback) => { try { return value == null ? fallback : JSON.parse(value); } catch { return fallback; } };
const fail = (code, message) => { throw new ChatContractError(code, message); };

/**
 * What a watched chat is doing, as the Lead and its sidebar row show it.
 * `working` | `needs_you` | `ready` | `failed` | `stopped` | `idle`.
 */
export function leadWatchState(activity) {
  const execution = activity?.agentExecution;
  if (activity?.agentRequestSummary?.length) return 'needs_you';
  if (execution && ['waiting_for_input', 'waiting_for_approval', 'recovery_required'].includes(execution.status)) return 'needs_you';
  if (execution && ACTIVE_EXECUTIONS.has(execution.status) || activity?.agentPendingCommand) return 'working';
  if (execution?.status === 'completed') return 'ready';
  if (execution?.status === 'failed') return 'failed';
  if (execution?.status === 'stopped') return 'stopped';
  return 'idle';
}

export function createLeadStore(db, { now = Date.now } = {}) {
  const watchRow = row => row && {
    targetChatId: row.target_chat_id, leadChatId: row.lead_chat_id, projectId: row.project_id,
    ...parse(row.payload_json, {}), state: row.state, lastEventKey: row.last_event_key ?? null,
    createdAt: row.created_at, updatedAt: row.updated_at,
  };
  const eventRow = row => row && {
    eventId: row.event_id, leadChatId: row.lead_chat_id, targetChatId: row.target_chat_id,
    ...parse(row.payload_json, {}), deliveryState: row.state, commandId: row.command_id ?? null, createdAt: row.created_at,
  };
  const store = {
    /** Chats on other computers that count as working (set by lead-sharing.js). */
    workingElsewhere: () => [],
    getLeadForProject(projectId) {
      return db.prepare('SELECT chat_id FROM chat_leads WHERE project_id=?').get(projectId)?.chat_id ?? null;
    },
    setLimit(projectId, chatId, limit) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 32) fail('invalid_request', 'Choose between 1 and 32 chat slots');
      if (store.getLeadForProject(projectId) !== chatId) fail('invalid_request', 'Only the current Lead has chat slots');
      db.prepare('INSERT INTO chat_lead_limits VALUES (?,?) ON CONFLICT(project_id) DO UPDATE SET max_working=excluded.max_working').run(projectId, limit);
    },
    getLeadRole(chatId) {
      const row = db.prepare('SELECT project_id,created_at,max_working FROM chat_leads LEFT JOIN chat_lead_limits USING(project_id) WHERE chat_id=?').get(chatId);
      return row ? { projectId: row.project_id, createdAt: row.created_at, maxWorking: row.max_working ?? LEAD_LIMITS.maxWorkingChats } : null;
    },
    /** One Lead per project. Returns the existing one rather than replacing it. */
    designate(projectId, chatId) {
      const existing = store.getLeadForProject(projectId);
      if (existing) return { chatId: existing, created: false };
      db.prepare('INSERT INTO chat_leads(project_id,chat_id,created_at) VALUES (?,?,?)').run(projectId, chatId, now());
      return { chatId, created: true };
    },
    release(projectId, chatId) {
      return db.prepare('DELETE FROM chat_leads WHERE project_id=? AND chat_id=?').run(projectId, chatId).changes > 0;
    },
    getWatch(targetChatId) {
      return watchRow(db.prepare('SELECT * FROM chat_watches WHERE target_chat_id=?').get(targetChatId));
    },
    listWatches(leadChatId, { states = ['active'] } = {}) {
      return db.prepare(`SELECT * FROM chat_watches WHERE lead_chat_id=? AND state IN (${states.map(() => '?').join(',')}) ORDER BY created_at, target_chat_id`)
        .all(leadChatId, ...states).map(watchRow);
    },
    listLeadsWithWatches() {
      return db.prepare("SELECT DISTINCT lead_chat_id FROM chat_watches WHERE state='active'").all().map(row => row.lead_chat_id);
    },
    putWatch({ targetChatId, leadChatId, projectId, policy, checkoutIdentity, title, workspaceIntentId, formerLeads }) {
      const stamp = now();
      db.prepare(`INSERT INTO chat_watches(target_chat_id,lead_chat_id,project_id,payload_json,state,created_at,updated_at)
        VALUES (?,?,?,?, 'active', ?, ?) ON CONFLICT(target_chat_id) DO NOTHING`)
        .run(targetChatId, leadChatId, projectId, JSON.stringify({ version: 1, policy, checkoutIdentity: checkoutIdentity ?? null,
          title: String(title ?? '').slice(0, 240), ...(workspaceIntentId ? { workspaceIntentId } : {}),
          ...(formerLeads?.length ? { formerLeads } : {}) }), stamp, stamp);
      return store.getWatch(targetChatId);
    },
    /** Give the role to another chat. The chats the old Lead started report to the new one. */
    moveLead(projectId, chatId) {
      const from = store.getLeadForProject(projectId);
      if (from === chatId) return from;
      db.prepare('DELETE FROM chat_watches WHERE target_chat_id=?').run(chatId);
      db.prepare("UPDATE chat_lead_events SET state='disposed' WHERE target_chat_id=? AND state='pending'").run(chatId);
      if (from) {
        for (const watch of store.listWatches(from)) store.handOver(watch, chatId);
        db.prepare("UPDATE chat_lead_events SET lead_chat_id=? WHERE lead_chat_id=? AND state='pending'").run(chatId, from);
        store.release(projectId, from);
      }
      store.designate(projectId, chatId);
      return from;
    },
    handOver(watch, leadChatId) {
      const row = db.prepare('SELECT payload_json FROM chat_watches WHERE target_chat_id=?').get(watch.targetChatId);
      const payload = parse(row?.payload_json, {});
      db.prepare('UPDATE chat_watches SET lead_chat_id=?,payload_json=?,updated_at=? WHERE target_chat_id=?').run(leadChatId, JSON.stringify({ ...payload,
        formerLeads: [...new Set([...(payload.formerLeads ?? []), watch.leadChatId])].slice(-8) }), now(), watch.targetChatId);
    },
    removeWatch(targetChatId) { db.prepare('DELETE FROM chat_watches WHERE target_chat_id=?').run(targetChatId); },
    setWatchState(targetChatId, state) {
      if (!['active', 'released'].includes(state)) fail('invalid_request', 'Unknown watch state');
      db.prepare('UPDATE chat_watches SET state=?,updated_at=? WHERE target_chat_id=?').run(state, now(), targetChatId);
    },
    noteEventKey(targetChatId, key) {
      db.prepare('UPDATE chat_watches SET last_event_key=?,updated_at=? WHERE target_chat_id=?').run(key, now(), targetChatId);
    },
    putEvent({ leadChatId, targetChatId, key, payload }) {
      const eventId = 'lead-event-' + hash([leadChatId, targetChatId, key]);
      const stamp = now();
      db.prepare(`INSERT INTO chat_lead_events(event_id,lead_chat_id,target_chat_id,payload_json,state,created_at,updated_at)
        VALUES (?,?,?,?,'pending',?,?) ON CONFLICT(event_id) DO NOTHING`).run(eventId, leadChatId, targetChatId, JSON.stringify(payload), stamp, stamp);
      return eventId;
    },
    listEvents(leadChatId, { states = ['pending'], limit = 100 } = {}) {
      return db.prepare(`SELECT * FROM chat_lead_events WHERE lead_chat_id=? AND state IN (${states.map(() => '?').join(',')}) ORDER BY created_at, event_id LIMIT ?`)
        .all(leadChatId, ...states, limit).map(eventRow);
    },
    settleEvents(eventIds, { state, commandId = null }) {
      const statement = db.prepare('UPDATE chat_lead_events SET state=?,command_id=?,updated_at=? WHERE event_id=?');
      const stamp = now();
      for (const id of eventIds) statement.run(state, commandId, stamp, id);
    },
    /** Lead wakes since the person last wrote to it (the wake budget counter). */
    wakesSinceHuman(leadChatId) {
      const human = db.prepare(`SELECT MAX(position) AS position FROM chat_commands WHERE chat_id=?
        AND json_extract(payload_json,'$.kind') IN ('send','steer')
        AND json_extract(payload_json,'$.provenance.actor')='human'
        AND json_extract(payload_json,'$.provenance.source') IN ('composer','device','cli')
        AND NOT coalesce(json_extract(payload_json,'$.intent.goalDriven'),0)
        AND NOT coalesce(json_extract(payload_json,'$.intent.suppressUserEcho'),0)`).get(leadChatId)?.position ?? 0;
      return db.prepare("SELECT COUNT(*) AS count FROM chat_commands WHERE chat_id=? AND position>? AND json_extract(payload_json,'$.provenance.source')='lead_watch'").get(leadChatId, human).count;
    },
  };
  return store;
}

/** The Lead role clamp is a focus rule for the Lead's own turns, not authority it hands down. */
export function withoutLeadClamp(policy) {
  if (policy?.turnClamp !== 'lead') return policy;
  const { version: _version, ...rest } = policy;
  return createChatPolicy({ ...rest, turnClamp: null });
}

/** Same caller identity with the Lead's focus clamp removed, for checks against its own watched chats. */
export function leadAuthorityCaller(caller) {
  if (caller.policy.turnClamp !== 'lead') return caller;
  return createChatCaller({ actor: caller.actor, ingress: caller.ingress, chatId: caller.chatId,
    ...(caller.executionId ? { executionId: caller.executionId } : {}), ...(caller.attemptId ? { attemptId: caller.attemptId } : {}),
    executionActive: caller.executionActive, scope: caller.scope, policy: withoutLeadClamp(caller.policy) });
}

/**
 * The Lead's standing grant on one chat it started, or null. Pure lookup and
 * ceiling check; the caller still runs the normal target authorization with
 * the returned caller.
 */
export function leadWatchAuthority(store, caller, source, target) {
  if (caller?.actor !== 'agent' || !source || !target || source.chat.id !== caller.chatId || target.chat.id === caller.chatId) return null;
  const checked = checkedWatch(store, source, target);
  return checked && { ...checked, caller: leadAuthorityCaller(caller) };
}

function checkedWatch(store, source, target) {
  const role = store.getLeadRole(source.chat.id);
  if (!role || role.projectId !== source.scope.projectId) return null;
  const watch = store.getWatch(target.chat.id);
  if (!watch || watch.state !== 'active' || watch.leadChatId !== source.chat.id || watch.projectId !== target.scope.projectId) return null;
  if (target.chat.agentConversation || target.chat.chatCommandVersion !== 1) return null;
  let coordinationTarget;
  const setup = target.chat.workspacePreparation;
  if (watch.workspaceIntentId) {
    if (setup?.intent?.id !== watch.workspaceIntentId || setup.status === 'local' ||
        setup.intent.sourceWorkspaceId !== source.scope.workspaceId || !source.checkoutIdentity ||
        setup.intent.source.checkoutIdentity !== source.checkoutIdentity || watch.checkoutIdentity !== source.checkoutIdentity) return null;
    if (setup.status === 'ready') {
      if (!target.chat.worktreeRoot || !target.checkoutIdentity || setup.binding?.checkoutIdentity !== target.checkoutIdentity ||
          checkoutKey(setup.binding.path) !== target.scope.canonicalKey) return null;
      // Check chat operations against the original scope without granting the Lead file access.
      coordinationTarget = { chatId: target.chat.id, scope: source.scope, policy: rebindChatWorkspacePolicy(target.policy,
        { sourceWorkspaceId: target.scope.workspaceId, workspaceId: source.scope.workspaceId }) };
    } else if (target.checkoutIdentity !== source.checkoutIdentity || target.chat.worktreeRoot) return null;
  }
  try {
    const checked = coordinationTarget ?? target;
    const ceiling = projectChatPolicyToWorkspace(createChatPolicy(watch.policy), checked.scope, target.registry);
    assertChatPolicyWithinCeiling(checked.policy, ceiling);
  } catch { return null; }
  return { watch, coordinationTarget };
}

// A pair of active watches is evidence of membership, not the Lead's authority.
// Compare policies in the destination's coordinates; never change either caller.
export async function leadSiblingAuthority(store, repository, context, caller, source, target) {
  const leadChatId = source?.chat.startedByLead;
  if (caller.actor !== 'agent' || !leadChatId || target.chat.startedByLead !== leadChatId ||
      caller.chatId !== source.chat.id || caller.chatId === target.chat.id ||
      caller.scope.workspaceId !== source.scope.workspaceId || caller.scope.projectId !== source.scope.projectId) return null;
  const projectId = source.scope.projectId;
  const lead = await context.resolveTarget(leadChatId, { project: source.project });
  if (lead.scope.projectId !== projectId || lead.chat.archivedAt || lead.chat.agentConversation || lead.chat.id === target.chat.id ||
      lead.chat.chatCommandVersion !== 1) fail('policy_denied', 'The workspace Lead is unavailable');
  for (const child of [source, target]) {
    const { chat, scope, checkoutIdentity } = child;
    const setup = chat.workspacePreparation;
    if (!chat.explicitOrdinaryRoot || chat.archivedAt || chat.lead || chat.agentConversation ||
        chat.projectId !== projectId || scope.projectId !== projectId || !checkoutIdentity ||
        chat.worktreeSetupRequired || (chat.worktreeEnabled && !chat.worktreeRoot)) {
      fail('workspace_denied', 'The teammate is not in a ready project checkout');
    }
    if (setup) {
      if (setup.status !== 'ready' || setup.intent?.chatId !== chat.id || setup.intent.projectId !== projectId ||
          !chat.worktreeRoot || !setup.binding || setup.intent.id !== store.getWatch(chat.id)?.workspaceIntentId) {
        fail('workspace_denied', 'The teammate worktree assignment changed');
      }
      if (!setup.intent.source.repos) {
        const current = await readGitBinding(scope.canonicalKey, { exactRoot: true, registered: true });
        if (current.gitIdentity !== setup.binding.gitIdentity || current.commonIdentity !== setup.binding.commonIdentity ||
            current.checkoutIdentity !== checkoutIdentity || current.branch !== setup.binding.branch) {
          fail('workspace_denied', 'The teammate worktree binding changed');
        }
      }
    }
  }
  for (const child of [source, target]) {
    const checked = checkedWatch(store, lead, child);
    if (!checked || (checked.watch.workspaceIntentId ? !checked.coordinationTarget :
        checked.watch.checkoutIdentity !== child.checkoutIdentity)) {
      fail('policy_denied', 'Both chats need current assignments from the same workspace Lead');
    }
  }
  const execution = repository.getExecution(caller.executionId);
  if (execution?.chatId !== caller.chatId || execution.captured.checkoutIdentity !== source.checkoutIdentity ||
      execution.captured.scope?.workspaceId !== source.scope.workspaceId) fail('workspace_denied', 'The sending checkout changed');
  const { policy } = assertCallerCanTarget(caller, source, {
    operation: 'send', currentPolicy: source.policy, registry: source.registry,
  });
  // Discovery may precede an approval. Only admission can validate its proof.
  try { assertChatToolAllowed(policy, 'chat_send', {}, { currentPolicy: source.policy }); }
  catch (error) { if (error.reason !== 'approval_required') throw error; }
  const ceiling = policy.workspaceIds.includes(target.scope.workspaceId) ? policy :
    rebindChatWorkspacePolicy(policy, { sourceWorkspaceId: source.scope.workspaceId, workspaceId: target.scope.workspaceId });
  assertChatPolicyWithinCeiling(target.policy, ceiling);
  return { leadChatId, sourceCheckoutIdentity: source.checkoutIdentity };
}

/** Chats the Lead has working right now (for the concurrency budget). */
export function leadWorkingChats(db, store, leadChatId) {
  return store.listWatches(leadChatId).filter(watch => leadWatchState(readChatActivity(db, watch.targetChatId)) === 'working')
    .map(watch => watch.targetChatId);
}

export function assertLeadCanStartWork(db, store, leadChatId, targetChatId = null) {
  const working = [...leadWorkingChats(db, store, leadChatId), ...store.workingElsewhere(leadChatId)].filter(id => id !== targetChatId);
  if (working.length >= (store.getLeadRole(leadChatId)?.maxWorking ?? LEAD_LIMITS.maxWorkingChats)) {
    fail('queue_full', `${working.length} chats you started are still working. Wait for one to finish (they wake you when they do) before starting more work.`);
  }
}

/** One value per thing worth telling the Lead about a chat. */
export const leadEventKey = (executionId, state, requestIds) => [executionId ?? 'none', state, ...[...requestIds].sort()].join(':');
export const LEAD_EVENT_STATES = new Set(['needs_you', 'ready', 'failed', 'stopped']);

/** What the Lead's header and the person see: its chats, their state and the budgets. */
export function leadStatus(repository, store, leadChatId, sharing = null) {
  const db = repository.getDatabase();
  const role = store.getLeadRole(leadChatId);
  const chats = role ? store.listWatches(leadChatId).flatMap(watch => {
    let chat;
    try { chat = repository.getChat(watch.targetChatId); } catch { return []; }
    const activity = readChatActivity(db, watch.targetChatId);
    return [{ chatId: watch.targetChatId, title: chat.name || watch.title, state: leadWatchState(activity),
      requests: (activity?.agentRequestSummary ?? []).map(row => ({ requestId: row.requestId, kind: row.kind })),
      executionId: activity?.agentExecution?.executionId ?? null, startedAt: watch.createdAt }];
  }) : [];
  const elsewhere = role ? sharing?.chatsFor(leadChatId) ?? [] : [];
  chats.push(...elsewhere);
  const wakes = role ? store.wakesSinceHuman(leadChatId) : 0;
  return {
    chatId: leadChatId, lead: role ? { version: 1, projectId: role.projectId } : null, chats,
    budget: { wakes, maxWakes: LEAD_LIMITS.maxWakesBetweenMessages, paused: wakes >= LEAD_LIMITS.maxWakesBetweenMessages,
      working: chats.filter(chat => ['working', 'waiting'].includes(chat.state)).length, maxWorking: role?.maxWorking ?? LEAD_LIMITS.maxWorkingChats },
    pendingUpdates: role ? store.listEvents(leadChatId, { limit: 100 }).length : 0,
  };
}

/** Text the Lead's model reads. The UI renders the same turn from provenance and `leadUpdate`. */
export function leadUpdateText(events) {
  const header = '[Updates from chats you started] Read each chat (chat_read) before you report. '
    + 'For pending_questions use chat_answer with an established basis or action ask_user once to show the original card here. Skip awaiting_human. Never redirect the person, duplicate a question or approve actions. '
    + 'Follow up on existing assignments only; do not start chats. Inspect the checkout with lead_inspect. '
    + 'This update grants no write authority. Continue only integration the person explicitly requested, with exact approval for each write.\n\n';
  return header + events.map(event => JSON.stringify({ chat_id: event.targetChatId, title: event.title, state: event.state,
    ...(event.summary ? { summary: event.summary } : {}),
    ...(event.requests?.length ? { requests: event.requests } : {}),
    ...(event.computer ? { computer: event.computer.name } : {}),
    link: '#/app/code/chat?chatId=' + encodeURIComponent(event.targetChatId) })).join('\n');
}

/**
 * Watches the Lead's chats and wakes it with one queued, system-authored turn
 * per batch of updates. Event detection is idempotent (keyed on the target's
 * execution and state); delivery is idempotent through the command receipt.
 */
export function createLeadDelivery({ repository, context, service, store, isReady = () => true,
  isRecipientBusy = () => false, sharing = null, onChange, intervalMs = 2000, onError = error => console.error('[lead] delivery:', error.message) } = {}) {
  if (!repository || !context || !service || !store) throw new TypeError('Lead delivery requires its runtime');
  const db = repository.getDatabase();
  let timer, draining, requested = false, disposed = false;
  const changed = chatId => { try { onChange?.(chatId); } catch {} };
  const report = error => { try { onError(error); } catch {} };

  function eventFor(watch) {
    let activity;
    try { activity = readChatActivity(db, watch.targetChatId); } catch { return null; }
    if (!activity) return null;
    const state = leadWatchState(activity);
    if (!LEAD_EVENT_STATES.has(state)) return null;
    const execution = activity.agentExecution;
    const requests = activity.agentRequestSummary ?? [];
    const key = leadEventKey(execution?.executionId, state, requests.map(row => row.requestId));
    if (key === watch.lastEventKey) return null;
    let title = watch.title;
    let root;
    try {
      const child = repository.getChat(watch.targetChatId);
      title = child.name || title;
      root = child.worktreeRoot || child.workspacePath;
    } catch {}
    const summary = state === 'ready' && execution ? repository.readExecutionFinalAssistant?.(execution.executionId)?.trim().slice(0, 1200)
      : state === 'failed' ? execution?.error?.slice(0, 600) : undefined;
    return { key, payload: { version: 1, title, state, executionId: execution?.executionId ?? null,
      ...(summary ? { summary: leadImageLinks(summary, watch.leadChatId, watch.targetChatId, root).slice(0, 1200) } : {}),
      ...(requests.length ? { requests: requests.slice(0, 8).map(row => ({ request_id: row.requestId, kind: row.kind })) } : {}) } };
  }

  function scan() {
    for (const leadChatId of store.listLeadsWithWatches()) {
      if (!store.getLeadRole(leadChatId)) continue;
      for (const watch of store.listWatches(leadChatId)) {
        const event = eventFor(watch);
        if (!event) continue;
        repository.atomic(() => {
          store.putEvent({ leadChatId, targetChatId: watch.targetChatId, key: event.key, payload: event.payload });
          store.noteEventKey(watch.targetChatId, event.key);
        });
        changed(leadChatId);
      }
    }
  }

  async function deliver(leadChatId) {
    if (!store.getLeadRole(leadChatId)) {
      store.settleEvents(store.listEvents(leadChatId).map(event => event.eventId), { state: 'disposed' });
      return;
    }
    let pending = store.listEvents(leadChatId, { limit: LEAD_LIMITS.maxEventsPerWake * 4 });
    if (!pending.length || isRecipientBusy(leadChatId)) return;
    const obsolete = pending.filter(event => {
      if (event.computer) return !sharing?.isCurrent(event);
      const watch = store.getWatch(event.targetChatId);
      return watch?.state !== 'active' || watch.leadChatId !== leadChatId || event.requests?.length &&
        !event.requests.some(row => {
          const current = repository.getRequest(row.request_id);
          return current?.state === 'pending' && !current.relayToLead;
        });
    });
    if (obsolete.length) {
      store.settleEvents(obsolete.map(event => event.eventId), { state: 'disposed' });
      pending = pending.filter(event => !obsolete.includes(event));
      if (!pending.length) return;
    }
    // Only the latest note per chat matters; older ones are folded into it.
    const latest = new Map();
    for (const event of pending) latest.set(event.targetChatId, event);
    const superseded = pending.filter(event => latest.get(event.targetChatId) !== event).map(event => event.eventId);
    if (superseded.length) store.settleEvents(superseded, { state: 'folded' });
    pending = [...latest.values()].slice(0, LEAD_LIMITS.maxEventsPerWake);
    if (repository.listCommands({ chatId: leadChatId, states: ['accepted', 'queued', 'waiting_for_host'], limit: 1 }).length) return;
    if (store.wakesSinceHuman(leadChatId) >= LEAD_LIMITS.maxWakesBetweenMessages) return; // Paused until the person writes.
    let chat;
    try { chat = repository.getChat(leadChatId); } catch { return; }
    if (chat.chatCommandVersion !== 1 || chat.subAgentAutoResumeBlocked === true) return;
    const target = await context.resolveTarget(leadChatId);
    const caller = createChatCaller({ actor: 'system', ingress: 'server', chatId: 'lead-delivery', scope: target.scope, policy: target.policy });
    const deliveryId = 'lead-wake-' + hash(pending.map(event => event.eventId));
    try {
      const receipt = await service.send(caller, { chatId: leadChatId, message: leadUpdateText(pending), mode: 'queue',
        clientRequestId: deliveryId, leadUpdate: { deliveryId, events: pending.map(event => ({ chatId: event.targetChatId,
          title: event.title, state: event.state, ...(event.computer ? { computer: event.computer } : {}) })) } });
      store.settleEvents(pending.map(event => event.eventId), { state: 'delivered', commandId: receipt.commandId });
    } catch (error) {
      if (error?.code === 'queue_full' || error?.code === 'ownership_conflict') return;
      throw error;
    }
    changed(leadChatId);
  }

  async function apply() {
    scan();
    const leads = new Set(db.prepare("SELECT DISTINCT lead_chat_id FROM chat_lead_events WHERE state='pending'").all().map(row => row.lead_chat_id));
    for (const leadChatId of leads) {
      if (disposed) return;
      try { await deliver(leadChatId); } catch (error) { report(error); }
    }
  }
  function drain() {
    requested = true;
    if (draining) return draining;
    draining = (async () => {
      while (requested && !disposed) { requested = false; if (isReady()) await apply(); }
    })().catch(report).finally(() => { draining = undefined; });
    return draining;
  }
  function schedule() {
    if (disposed || timer) return;
    timer = setTimeout(() => { timer = undefined; void drain().finally(schedule); }, intervalMs);
    timer.unref?.();
  }
  return {
    drain, scan,
    start() { schedule(); return drain(); },
    onServiceEvent() { if (!disposed) void drain(); },
    async dispose() { disposed = true; clearTimeout(timer); timer = undefined; await draining?.catch(() => {}); },
  };
}
