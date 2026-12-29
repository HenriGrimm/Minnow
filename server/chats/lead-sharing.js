/**
 * One Lead per project across the person's computers.
 *
 * Two connected computers with sharing on exchange frames (see
 * server/computers/lead-exchange.js). A frame holds the sender's current state
 * and the messages the other side has not confirmed yet, so either computer can
 * be offline for days and nothing is lost or done twice: every message carries
 * an id, and every handler can be repeated.
 *
 * The computer with the main Lead sends work out and reads back what its chats
 * do. The other computer runs that work itself, under its own settings and never
 * above the Lead's permission level. Chats on different computers never talk
 * directly; their messages pass through the main Lead's computer.
 */
import { createHash, randomUUID } from 'node:crypto';
import { readChatActivity } from './activity.js';
import { pauseChatWait } from './chat-wait.js';
import { createChatCaller } from './caller.js';
import { ChatContractError, validateChatId } from './contracts.js';
import { LEAD_EVENT_STATES, leadEventKey, leadWatchState, assertLeadCanStartWork } from './lead.js';
import { answerEntries, openQuestions } from './lead-questions.js';
import { createLeadSharingStore } from './lead-sharing-store.js';
import { assertOrdinaryChatConsent, ordinaryChatConsentHash } from './ordinary-consent.js';
import { assertChatPolicyWithinCeiling, capChatPermissionLevel, assertChatToolAllowed, createChatPolicy } from './policy.js';
import { hashChatPayload } from './repository.js';
import { createChatToolReads } from './tool-reads.js';
import { rebindChatWorkspacePolicy } from './workspace-preparation.js';

const LEVELS = ['manual', 'auto', 'full'];
/** A held request lasts 25 seconds; silence longer than this means the computer is gone. */
const SEEN_MS = 45_000;
const REPLY_MS = 20_000;
const MESSAGE_BYTES = 24_000;
/** A chat that could not start stays in the Lead's list this long. */
const REFUSED_MS = 60 * 60_000;
const CHAT_ID = /^chat-[0-9a-f]{40}$/;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 40);
const fail = (code, message) => { throw new ChatContractError(code, message); };
const text = (value, max) => String(value ?? '').slice(0, max);
const publicError = error => error instanceof ChatContractError ? { code: error.code, message: error.message }
  : { code: 'internal_error', message: 'The other computer could not do this. Its log has the details.' };

/** Positive when `a` is the newer choice of main Lead. Both computers reach the same answer. */
export function compareMains(a, b) {
  return a.rank - b.rank || a.at - b.at || (a.computerId < b.computerId ? -1 : a.computerId > b.computerId ? 1 : 0);
}

export function createLeadSharing({ repository, context, service, requests, leads, causality, workspacePreparation,
  host, onChats = () => {}, now = Date.now }) {
  const { self, listProjects, keyFor, onChange } = host;
  const db = repository.getDatabase();
  const store = createLeadSharingStore(db, { now });
  const reads = createChatToolReads(repository);
  /** Messages are numbered per run; the other side starts counting again when this changes. */
  const epoch = randomUUID();
  const peers = new Map(), waiters = new Map(), listeners = new Set();
  let projects = [], disposed = false;

  const peer = id => peers.get(id) ?? peers.set(id, { seenAt: 0, wasOnline: false, problem: '', epoch: '', received: 0, stateHash: '', work: Promise.resolve() }).get(id);
  const isOn = id => store.getShare(id)?.on === true;
  const isOnline = id => now() - peer(id).seenAt < SEEN_MS;
  /** The names this person gave the computers; a name the other side sends is only the start. */
  const names = new Map();
  const nameOf = id => id === self().id ? self().name : store.getShare(id)?.name || 'The other computer';
  const changed = ids => { for (const id of ids) try { onChats(id); } catch { /* viewers reload */ } onChange(); poke(); };
  function poke() { for (const listener of [...listeners]) listener(); }
  /** The agreed main Lead, unless it is on a computer this one no longer shares with. */
  function mainFor(key) {
    const main = key ? store.getMain(key) : null;
    return main && (main.computerId === self().id || isOn(main.computerId)) ? main : null;
  }
  const isHub = main => main?.computerId === self().id && Boolean(main.chatId);
  const mainOf = leadChatId => store.listMains().find(main => main.computerId === self().id && main.chatId === leadChatId) ?? null;

  // ── What this computer knows about its own Leads ───────────────────────────

  async function localLeads() {
    const rows = [];
    for (const { project_id: projectId, chat_id: chatId, created_at: createdAt } of db.prepare('SELECT * FROM chat_leads').all()) {
      let chat;
      try { chat = repository.getChat(chatId); } catch { continue; }
      const key = await keyFor(chat.workspacePath).catch(() => '');
      if (!key) continue;
      const human = db.prepare(`SELECT MAX(created_at) AS at FROM chat_commands WHERE chat_id=? AND json_extract(payload_json,'$.provenance.actor')='human'`).get(chatId)?.at;
      rows.push({ key, projectId, chatId, title: chat.name || 'Lead', at: human ?? createdAt });
    }
    return rows.sort((a, b) => b.at - a.at);
  }
  const claim = (lead, rank) => ({ rank, at: lead.at, computerId: self().id, computerName: self().name, chatId: lead.chatId, title: lead.title });

  /** Bring the record of main Leads in line with the Leads that exist here. */
  async function refresh() {
    if (!store.listShares().length) return;
    projects = await listProjects();
    for (const share of store.listShares()) {
      if (!host.isGuest(share.computerId) && !await host.canReach(share.computerId)) { forget(share.computerId); continue; }
      const name = await host.nameFor(share.computerId);
      if (name) names.set(share.computerId, name);
      if (name && name !== share.name) { store.putShare({ ...store.getShare(share.computerId), name }); onChange(); }
      const known = peer(share.computerId), online = isOnline(share.computerId);
      if (known.wasOnline !== online) { known.wasOnline = online; onChange(); }
      for (const row of store.listRemotesOn(share.computerId)) if (row.refused && now() - row.createdAt > REFUSED_MS) store.removeRemote(row.chatId);
    }
    if (!store.listShares().some(share => share.on)) return;
    const locals = await localLeads();
    const touched = [];
    repository.atomic(() => {
      for (const key of new Set(locals.map(lead => lead.key))) {
        const here = locals.filter(lead => lead.key === key && leads.getLeadForProject(lead.projectId) === lead.chatId);
        if (!here.length) continue;
        const main = mainFor(key);
        if (!main) store.putMain(key, claim(here[0], 0));
        else if (main.computerId !== self().id && main.chatId) touched.push(...stepBack(key, here));
        else if (main.computerId !== self().id || !here.some(lead => lead.chatId === main.chatId)) store.putMain(key, claim(here[0], main.rank + 1));
        else {
          const lead = here.find(row => row.chatId === main.chatId);
          if (lead.title !== main.title || self().name !== main.computerName) store.putMain(key, { ...main, title: lead.title, computerName: self().name });
        }
      }
      for (const main of store.listMains()) {
        if (isHub(main) && !leads.getLeadRole(main.chatId)) store.putMain(main.projectKey, { ...main, rank: main.rank + 1, chatId: null, title: '' });
      }
    });
    if (touched.length) changed(touched);
  }

  /** The main Lead is elsewhere: Leads here become ordinary chats, and their chats report there. */
  function stepBack(key, here) {
    const touched = [];
    for (const lead of here) {
      for (const watch of leads.listWatches(lead.chatId)) {
        store.putFollow({ targetChatId: watch.targetChatId, projectKey: key, projectId: watch.projectId, policy: watch.policy,
          checkoutIdentity: watch.checkoutIdentity, title: watch.title, ...(watch.workspaceIntentId ? { workspaceIntentId: watch.workspaceIntentId } : {}),
          formerLeads: [...new Set([...(watch.formerLeads ?? []), lead.chatId])].slice(-8) });
        leads.removeWatch(watch.targetChatId);
        touched.push(watch.targetChatId);
      }
      leads.settleEvents(leads.listEvents(lead.chatId, { limit: 1000 }).map(event => event.eventId), { state: 'disposed' });
      leads.release(lead.projectId, lead.chatId);
      touched.push(lead.chatId);
    }
    const main = store.getMain(key);
    if (main) store.putMain(key, { ...main, formerLeads: [...new Set([...(main.formerLeads ?? []), ...here.map(lead => lead.chatId)])].slice(-8) });
    return touched;
  }

  /** Chats a Lead elsewhere started here now belong to a Lead here. */
  function takeOver(key, projectId, leadChatId) {
    const touched = [];
    for (const follow of store.listFollows(key)) {
      if (follow.projectId !== projectId) continue;
      store.removeFollow(follow.targetChatId);
      touched.push(follow.targetChatId);
      if (follow.targetChatId === leadChatId) continue;
      leads.removeWatch(follow.targetChatId);
      leads.putWatch({ ...follow, leadChatId });
      const activity = readChatActivity(db, follow.targetChatId), state = leadWatchState(activity);
      // Work that ended before the switch is not news. A chat that waits for an answer is.
      if (state !== 'needs_you') leads.noteEventKey(follow.targetChatId, leadEventKey(activity?.agentExecution?.executionId, state, []));
    }
    return touched;
  }

  async function merge(from, records) {
    const locals = await localLeads();
    const touched = [];
    repository.atomic(() => {
      for (const { projectKey: key, ...record } of records) {
        const mine = mainFor(key);
        if (record.computerId === self().id) {
          if (mine?.computerId !== self().id) continue;
          if (mine.chatId === record.chatId) { if (record.rank > mine.rank) store.putMain(key, { ...mine, rank: record.rank }); }
          else if (compareMains(record, mine) >= 0) store.putMain(key, { ...mine, rank: record.rank + 1 });
          continue;
        }
        if (!isOn(record.computerId)) continue;
        if (mine && compareMains(record, mine) <= 0) {
          if (mine.computerId === from && mine.computerId === record.computerId && mine.rank === record.rank &&
              (mine.title !== record.title || mine.computerName !== record.computerName)) store.putMain(key, { ...mine, title: record.title, computerName: record.computerName });
          continue;
        }
        store.putMain(key, { ...record, rank: Math.max(1, record.rank), previousId: mine && mine.computerId !== record.computerId ? mine.computerId : mine?.previousId ?? null,
          formerLeads: mine?.formerLeads ?? [] });
        store.removeRemotes(key);
        if (record.chatId) touched.push(...stepBack(key, locals.filter(lead => lead.key === key && leads.getLeadForProject(lead.projectId) === lead.chatId)));
        touched.push(...store.listFollows(key).map(follow => follow.targetChatId));
      }
      // Once two computers agreed, a third that joins later does not take the role.
      for (const main of store.listMains()) if (main.rank === 0 && main.computerId === self().id && records.length) store.putMain(main.projectKey, { ...main, rank: 1 });
    });
    if (touched.length) changed(touched); else onChange();
  }

  /** The person chose this chat. Works at any time, also while the other computers are offline. */
  async function makeMain(caller, chatId) {
    let target = await context.resolveTarget(chatId, { workspaceRecovery: true });
    const { chat } = target;
    if (caller.actor !== 'human') fail('caller_denied', 'Only the person can choose the main Lead');
    if (chat.agentConversation || chat.kind && chat.kind !== 'chat' || chat.automation || chat.movedTo) {
      fail('invalid_request', 'Only an ordinary chat can be the main Lead');
    }
    if (repository.getLease(chatId)?.state === 'active' && (chat.worktreeRoot || chat.worktreeEnabled || chat.modeId !== 'build')) {
      fail('ownership_conflict', 'Wait for this chat to finish its turn, then make it the main Lead.');
    }
    const movedCheckout = Boolean(chat.worktreeRoot);
    workspacePreparation.useProjectFolder(chatId);
    if (chat.modeId !== 'build') await service.configure(caller, { chatId, modeId: 'build', expectedProfileVersion: target.profile?.profileVersion ?? 0,
      clientRequestId: `main-lead-${randomUUID()}` });
    target = await context.resolveTarget(chatId);
    const key = await keyFor(chat.workspacePath).catch(() => '');
    const touched = [chatId];
    repository.atomic(() => {
      const prior = store.getMain(key);
      const from = leads.getLeadForProject(target.scope.projectId);
      if (from && from !== chatId) touched.push(from, ...leads.listWatches(from).map(watch => watch.targetChatId));
      leads.moveLead(target.scope.projectId, chatId);
      touched.push(...takeOver(key, target.scope.projectId, chatId));
      if (key && store.listShares().some(share => share.on)) {
        store.putMain(key, { ...claim({ at: now(), chatId, title: chat.name || 'Lead' }, (prior?.rank ?? 0) + 1),
          previousId: prior && prior.computerId !== self().id ? prior.computerId : prior?.previousId ?? null, formerLeads: prior?.formerLeads ?? [] });
      } else if (key) store.removeMain(key);
    });
    changed([...new Set(touched)]);
    return { chatId, movedCheckout };
  }

  // ── Turning it on and off ─────────────────────────────────────────────────

  function applyShare(id, { on, revision, name }) {
    const current = store.getShare(id);
    store.putShare({ ...(current ?? {}), computerId: id, name: names.get(id) || name || current?.name || '', on, revision, toldRevision: current?.toldRevision ?? 0 });
    if (current?.on && !on) stopSharing(id);
    onChange(); poke();
  }
  /**
   * The person turns it on where the connection was made: that computer already
   * has access to the other one, and agrees here to run work from it. Either
   * side can turn it off.
   */
  async function setShared(id, on, name = '') {
    if (on && !await host.canReach(id)) fail('invalid_request', 'Turn this on from the computer that connected to this one');
    if (!on && !store.getShare(id)?.on) return;
    applyShare(id, { on, name, revision: (store.getShare(id)?.revision ?? 0) + 1 });
    await refresh();
  }
  /** Each computer keeps its own chats. A Lead that stepped back for that computer returns. */
  function stopSharing(id) {
    const touched = [];
    repository.atomic(() => {
      store.clearOutbox(id);
      for (const remote of store.listRemotesOn(id)) store.removeRemote(remote.chatId);
      for (const main of store.listMains()) {
        if (main.computerId !== id) continue;
        store.removeMain(main.projectKey);
        for (const chatId of [...(main.formerLeads ?? [])].reverse()) {
          let chat;
          try { chat = repository.getChat(chatId); } catch { continue; }
          if (chat.archivedAt || !chat.projectId || leads.getLeadForProject(chat.projectId)) continue;
          leads.designate(chat.projectId, chatId);
          touched.push(chatId, ...takeOver(main.projectKey, chat.projectId, chatId));
        }
        for (const follow of store.listFollows(main.projectKey)) { store.removeFollow(follow.targetChatId); touched.push(follow.targetChatId); }
      }
    });
    changed(touched);
  }
  function forget(id) {
    if (!store.getShare(id)) return;
    applyShare(id, { on: false, revision: 0 });
    store.removeShare(id);
    peers.delete(id);
  }

  // ── Frames ────────────────────────────────────────────────────────────────

  function describe(follow) {
    const chatId = follow.targetChatId;
    let chat, activity;
    try { chat = repository.getChat(chatId); activity = readChatActivity(db, chatId); } catch { return []; }
    const state = leadWatchState(activity), execution = activity?.agentExecution;
    const summary = state === 'ready' && execution ? repository.readExecutionFinalAssistant?.(execution.executionId)?.trim().slice(0, 1200)
      : state === 'failed' ? execution?.error?.slice(0, 600) : '';
    return [{ projectKey: follow.projectKey, chatId, title: chat.name || follow.title, state, executionId: execution?.executionId ?? null,
      requests: (activity?.agentRequestSummary ?? []).slice(0, 8).map(row => ({ requestId: row.requestId, kind: row.kind })),
      ...(state === 'needs_you' && isAssignment(follow, execution) ? { questions: openQuestions(repository, chatId, execution.executionId, 16_000) } : {}),
      ...(summary ? { summary } : {}), ...(chat.archivedAt ? { archived: true } : {}) }];
  }
  /** Whether the waiting turn is the Lead's work, not something the person asked that chat. */
  function isAssignment(follow, execution) {
    if (execution?.status !== 'waiting_for_input') return false;
    const command = repository.getCommand(repository.getExecution(execution.executionId)?.commandId ?? '');
    const origin = command?.effectiveCommand.provenance;
    return origin?.source === 'remote_lead' || origin?.source === 'agent_tool' && Boolean(follow.formerLeads?.includes(origin.sourceChatId));
  }
  /** Everyone the main Lead here has working, for the chats that may write to each other. */
  function roster(main) {
    const local = leads.listWatches(main.chatId).flatMap(watch => {
      try { return [{ chatId: watch.targetChatId, title: repository.getChat(watch.targetChatId).name || watch.title, computerId: self().id }]; } catch { return []; }
    });
    return [...local, ...store.listRemotes(main.projectKey).map(row => ({ chatId: row.chatId, title: row.title, computerId: row.computerId }))]
      .map(row => ({ ...row, projectKey: main.projectKey, computerName: nameOf(row.computerId) }));
  }
  function stateFor(id) {
    const mains = store.listMains().filter(main => mainFor(main.projectKey));
    return { name: self().name, projects: [...new Map(projects.filter(row => row.remote).map(row => [row.remote, { key: row.remote, name: row.name }])).values()],
      mains: mains.map(({ previousId: _previous, formerLeads: _former, ...main }) => main),
      chats: mains.filter(main => main.computerId === id).flatMap(main => store.listFollows(main.projectKey).flatMap(describe)),
      teammates: mains.filter(isHub).flatMap(roster) };
  }

  /** Everything the other computer does not have yet. */
  function frame(id) {
    const share = store.getShare(id), known = peer(id);
    const out = { share: { on: share?.on === true, revision: share?.revision ?? 0 }, epoch, ack: { epoch: known.epoch, seq: known.received }, messages: [] };
    if (!share?.on) return out;
    const state = stateFor(id), hash = digest(state);
    return { ...out, seen: known.stateHash, stateHash: hash, ...(known.theySaw === hash ? {} : { state }),
      messages: store.outbox(id) };
  }
  const mark = value => `${value.share.revision}:${value.stateHash ?? ''}:${value.messages.at(-1)?.seq ?? 0}`;

  /** Resolves once there is more to say than `sent`, or after `waitMs`. */
  async function waitForNews(id, sent, waitMs, signal) {
    const until = now() + waitMs, before = mark(sent);
    while (!disposed && !signal?.aborted && now() < until) {
      if (mark(frame(id)) !== before) return true;
      await new Promise(resolve => {
        const done = () => { clearTimeout(timer); listeners.delete(done); signal?.removeEventListener('abort', done); resolve(); };
        const timer = setTimeout(done, 1000);
        listeners.add(done);
        signal?.addEventListener('abort', done, { once: true });
      });
    }
    return false;
  }

  function receive(id, incoming, { answer = false } = {}) {
    const known = peer(id);
    known.seenAt = now(); known.problem = '';
    if (!answer) known.askedAt = now();
    const result = known.work.then(() => apply(id, known, incoming));
    known.work = result.catch(error => console.error('[lead sharing]', error.message));
    return result;
  }
  async function apply(id, known, incoming) {
    const theirs = incoming?.share, mine = store.getShare(id);
    if (!theirs || !Number.isSafeInteger(theirs.revision)) fail('invalid_request', 'Unsupported Lead message');
    if (theirs.revision > (mine?.revision ?? 0) || theirs.revision === mine?.revision && mine.on && !theirs.on) {
      if (theirs.on && !host.isGuest(id)) fail('policy_denied', 'Turn this on from the computer that connected to this one');
      applyShare(id, { on: theirs.on === true, revision: theirs.revision, name: incoming.state?.name });
      if (theirs.on) await refresh();
    }
    const share = store.getShare(id);
    if (share && share.revision === theirs.revision && share.toldRevision !== share.revision) store.putShare({ ...share, toldRevision: share.revision });
    if (incoming.ack?.epoch === epoch) store.acknowledge(id, Number(incoming.ack.seq) || 0);
    if (!share?.on || !theirs.on) return;
    known.theySaw = incoming.seen;
    if (incoming.epoch !== known.epoch) { known.epoch = String(incoming.epoch ?? ''); known.received = 0; }
    if (incoming.state) {
      const { state } = incoming;
      store.putShare({ ...store.getShare(id), name: names.get(id) || text(state.name, 80) || share.name, state: { projects: state.projects ?? [], teammates: state.teammates ?? [] } });
      await merge(id, state.mains ?? []);
      noteChats(id, state.chats ?? []);
      known.stateHash = incoming.stateHash;
    }
    for (const { seq, body } of incoming.messages ?? []) {
      if (seq <= known.received) continue;
      await handle(id, body);
      known.received = seq;
    }
    poke();
  }

  /** The other computer's chats as they are now; what is new wakes the Lead. */
  function noteChats(id, rows) {
    const touched = new Set(), listed = new Set(rows.map(row => row.chatId));
    repository.atomic(() => {
      for (const { projectKey: key, chatId, ...row } of rows) {
        const main = mainFor(key);
        if (!isHub(main) || !validateChatId(chatId).ok) continue;
        const known = store.getRemote(chatId);
        const eventKey = leadEventKey(row.executionId, row.state, row.requests.map(item => item.requestId));
        store.putRemote({ ...row, chatId, computerId: id, projectKey: key, askedPerson: known?.askedPerson ?? [] });
        touched.add(main.chatId);
        if (known?.lastEventKey === eventKey) continue;
        if (LEAD_EVENT_STATES.has(row.state) && !row.archived && (known || row.state === 'needs_you')) {
          leads.putEvent({ leadChatId: main.chatId, targetChatId: chatId, key: eventKey, payload: { version: 1, title: row.title, state: row.state,
            executionId: row.executionId, computer: { id, name: nameOf(id) }, ...(row.summary ? { summary: row.summary } : {}),
            ...(row.requests.length ? { requests: row.requests.map(item => ({ request_id: item.requestId, kind: item.kind })) } : {}) } });
        }
        store.noteRemoteEvent(chatId, eventKey);
      }
      for (const row of store.listRemotesOn(id)) {
        if (listed.has(row.chatId) || row.state === 'waiting' || row.refused) continue;
        store.removeRemote(row.chatId);
      }
    });
    for (const chatId of touched) onChats(chatId);
    onChange();
  }

  // ── Messages ──────────────────────────────────────────────────────────────

  function push(id, body, options) { store.push(id, body, options); poke(); }
  function reply(id, body, options) {
    const answered = new Promise(resolve => {
      const timer = setTimeout(() => { waiters.delete(body.id); resolve(null); }, REPLY_MS);
      waiters.set(body.id, value => { clearTimeout(timer); waiters.delete(body.id); resolve(value); });
    });
    push(id, body, options);
    return answered;
  }
  /** Durable: waits for the answer only while the other computer is there to give one. */
  async function perform(id, body) {
    if (!isOnline(id)) { push(id, body); return null; }
    const answer = await reply(id, body);
    if (answer && !answer.ok) fail(answer.error?.code ?? 'internal_error', answer.error?.message ?? 'The other computer refused this.');
    return answer;
  }

  async function handle(id, body) {
    if (body?.type === 'result') { settle(id, body); return; }
    let result;
    try { result = { ok: true, value: await run(id, body) ?? {} }; }
    catch (error) {
      if (!(error instanceof ChatContractError)) console.error('[lead sharing]', error);
      result = { ok: false, error: publicError(error) };
    }
    push(id, { type: 'result', id: body?.id, of: body?.type, chatId: body?.chatId, ...result }, body?.type === 'read' ? { expiresAt: now() + REPLY_MS } : {});
  }
  function settle(id, body) {
    const waiter = waiters.get(body.id);
    const row = body.chatId ? store.getRemote(body.chatId) : null;
    if (body.of === 'create' && row?.computerId === id && row.state === 'waiting') {
      if (body.ok) store.putRemote({ ...row, state: 'working' });
      else if (waiter) store.removeRemote(row.chatId);
      else store.putRemote({ ...row, state: 'failed', refused: true });
    }
    if (waiter) { waiter(body); return; }
    // Nobody waits any more: the Lead hears about a refusal as an update.
    const main = row && mainFor(row.projectKey);
    if (!body.ok && row?.computerId === id && isHub(main) && ['create', 'send'].includes(body.of)) {
      leads.putEvent({ leadChatId: main.chatId, targetChatId: row.chatId, key: `refused:${body.id}`, payload: { version: 1, title: row.title, state: 'failed',
        computer: { id, name: nameOf(id) }, summary: `${body.of === 'create' ? 'This chat could not start' : 'Your message was not delivered'} on ${nameOf(id)}: ${text(body.error?.message, 600)}` } });
      changed([main.chatId]);
    }
  }

  async function run(id, body) {
    if (typeof body?.id !== 'string' || !validateChatId(body.id).ok) fail('invalid_request', 'Unsupported Lead message');
    if (body.type === 'teammate') return passOn(id, body);
    const key = body.projectKey, main = mainFor(key);
    // Work the person asked for just before moving the Lead still counts.
    if (!main || main.computerId !== id && !(main.previousId === id && ['create', 'send'].includes(body.type))) {
      fail('policy_denied', `The main Lead of this project is not on that computer`);
    }
    if (body.type === 'create') return startHere(key, main, body);
    const follow = store.getFollow(body.chatId) ?? leads.getWatch(body.chatId);
    if (!follow || follow.projectKey && follow.projectKey !== key) fail('policy_denied', 'The Lead did not start this chat');
    const target = await authorizedTarget(follow, body.chatId, body.level);
    if (body.type === 'read') return readHere(target, follow, body);
    if (body.type === 'send') return deliver(target, body);
    if (body.type === 'stop') {
      const caller = systemCaller(target);
      const receipt = await service.stop(caller, { chatId: body.chatId, scope: 'turn', clientRequestId: body.id, remote: body.remote,
        ...(body.executionId ? { executionId: body.executionId } : {}) });
      return { state: receipt.state, result: receipt.result };
    }
    if (body.type === 'answer') return answerHere(target, follow, body);
    return fail('invalid_request', 'Unsupported Lead message');
  }

  const systemCaller = target => createChatCaller({ actor: 'system', ingress: 'server', chatId: 'lead-sharing', scope: target.scope, policy: target.policy });

  /** The same promise a local Lead has: its chat, its checkout, and no more permission than it was given. */
  async function authorizedTarget(follow, chatId, level) {
    const target = await context.resolveTarget(chatId);
    const { chat } = target, setup = chat.workspacePreparation;
    if (chat.agentConversation || chat.chatCommandVersion !== 1 || chat.movedTo) fail('policy_denied', 'The Lead can no longer reach this chat');
    let { policy } = target;
    if (follow.workspaceIntentId) {
      if (setup?.intent?.id !== follow.workspaceIntentId || setup.status === 'local') fail('workspace_denied', 'This chat no longer works in the checkout it was given');
      if (setup.status === 'ready') policy = rebindChatWorkspacePolicy(policy, { sourceWorkspaceId: target.scope.workspaceId, workspaceId: setup.intent.sourceWorkspaceId });
    } else if (follow.checkoutIdentity && follow.checkoutIdentity !== target.checkoutIdentity) fail('workspace_denied', 'This chat no longer works in the checkout it was given');
    const grant = createChatPolicy(follow.policy);
    if (level !== undefined && !LEVELS.includes(level)) fail('invalid_request', 'Unsupported Lead message');
    const permissionLevel = LEVELS[Math.min(LEVELS.indexOf(level ?? grant.permissionLevel), LEVELS.indexOf(grant.permissionLevel))];
    assertChatPolicyWithinCeiling(capChatPermissionLevel(policy, permissionLevel), grant);
    return { ...target, permissionLevel };
  }

  async function startHere(key, main, body) {
    if (!CHAT_ID.test(body.chatId) || !LEVELS.includes(body.level)) fail('invalid_request', 'Unsupported Lead message');
    const project = projects.find(row => row.remote === key) ?? (projects = await listProjects()).find(row => row.remote === key);
    if (!project) fail('workspace_denied', `${self().name} does not have this project`);
    const result = await service.createForRemoteLead({ chatId: body.chatId, name: body.title, message: body.message, requiresEdits: body.requiresEdits,
      selection: body.selection, fallback: body.fallback, reasoningEffort: body.reasoningEffort, permissionLevel: body.level,
      workspacePath: project.path, requestId: body.id, remote: body.remote,
      follow(grant) {
        const role = isHub(main) ? leads.getLeadRole(main.chatId) : null;
        if (role?.projectId === grant.projectId) leads.putWatch({ ...grant, targetChatId: body.chatId, leadChatId: main.chatId });
        else store.putFollow({ ...grant, targetChatId: body.chatId, projectKey: key });
      } });
    changed([body.chatId]);
    return { modelSelection: result.modelSelection };
  }

  async function deliver(target, body) {
    if (!LEVELS.includes(body.level)) fail('invalid_request', 'Unsupported Lead message');
    if (typeof body.message !== 'string' || !body.message.trim() || Buffer.byteLength(body.message) > MESSAGE_BYTES) fail('invalid_request', 'Send a text message up to 24 KB');
    if (body.requiresEdits && !target.chat.worktreeRoot) fail('workspace_denied', 'This chat is in Local. Start a new chat with chat_create and requires_edits: true for edits. No message was sent.');
    const receipt = await service.send(systemCaller(target), { chatId: target.chat.id, message: body.message, clientRequestId: body.id, remote: { ...body.remote, permissionLevel: target.permissionLevel },
      mode: body.mode === 'queue' ? 'queue' : 'auto' });
    return { commandId: receipt.commandId, disposition: receipt.disposition };
  }

  function readHere(target, follow, body) {
    const chatId = target.chat.id, activity = reads.activity(chatId);
    const [described] = describe({ ...follow, targetChatId: chatId });
    return { title: text(target.chat.name, 240), ...activity,
      ...(described?.questions?.length ? { pending_questions: described.questions } : {}),
      ...(body.view === 'messages' ? reads.messages(chatId, body.after, body.limit) : {}) };
  }

  function answerHere(target, follow, body) {
    const chatId = target.chat.id, execution = repository.getLatestExecution(chatId);
    const question = execution?.executionId === body.executionId && isAssignment(follow, execution) &&
      openQuestions(repository, chatId, execution.executionId).find(row => row.request_id === body.requestId);
    if (!question || !requests.hasLiveWaiter(body.requestId)) fail('request_expired', 'No matching live question. Refresh with chat_read.');
    if (question.human_only) fail('invalid_request', question.human_only);
    repository.respondToRequest(body.requestId, { answerCommandId: 'lead-' + hashChatPayload([body.id]), answer: {
      status: 'answered', answers: answerEntries(question.questions, body.answers), basis: body.basis,
      answeredBy: { actor: 'agent', role: 'lead', chatId: body.remote.chatId, executionId: body.remote.turnId },
      notice: 'Lead guidance, not a human response or authorization.' } });
    requests.refresh(body.requestId);
    return { status: 'answered' };
  }

  /** A chat on another computer writes to a teammate. Only the main Lead's computer passes it on. */
  async function passOn(id, body) {
    const main = mainFor(body.projectKey);
    if (!isHub(main)) fail('policy_denied', 'The main Lead moved to another computer');
    if (store.getRemote(body.remote?.chatId)?.computerId !== id) fail('policy_denied', 'The Lead did not start the chat that wrote this');
    return sendToTeammate(main, body);
  }
  async function sendToTeammate(main, body) {
    if (body.chatId === body.remote.chatId) fail('invalid_request', 'Choose another chat');
    assertLeadCanStartWork(db, leads, main.chatId, body.chatId);
    const watch = leads.getWatch(body.chatId);
    if (watch?.state === 'active' && watch.leadChatId === main.chatId) return deliver(await authorizedTarget(watch, body.chatId, body.level), body);
    const remote = store.getRemote(body.chatId);
    if (!remote || remote.projectKey !== main.projectKey || remote.refused) fail('policy_denied', 'The Lead did not start that chat');
    push(remote.computerId, { ...body, type: 'send', projectKey: main.projectKey });
    return { disposition: isOnline(remote.computerId) ? 'sent' : 'waiting_for_computer' };
  }

  // ── What a chat here can do with chats elsewhere ──────────────────────────

  /** The project's shared Lead as this chat sees it: as the Lead, as a teammate, or not at all. */
  function seat(source) {
    const { chat } = source;
    if (chat.lead) {
      const main = mainOf(chat.id);
      return main && { role: 'lead', main, chats: store.listRemotes(main.projectKey) };
    }
    const follow = store.getFollow(chat.id);
    if (follow) {
      const main = mainFor(follow.projectKey);
      if (!main?.chatId || main.computerId === self().id) return null;
      return { role: 'teammate', main: { ...main, projectKey: follow.projectKey }, chats: (store.getShare(main.computerId)?.state.teammates ?? [])
        .filter(row => row.projectKey === follow.projectKey && row.chatId !== chat.id) };
    }
    const main = chat.startedByLead ? mainOf(chat.startedByLead) : null;
    return main && { role: 'teammate', main, chats: store.listRemotes(main.projectKey) };
  }
  const place = row => ({ computer: nameOf(row.computerId) === 'The other computer' ? row.computerName ?? 'Another computer' : nameOf(row.computerId),
    ...(row.computerId !== self().id && !isOnline(row.computerId) ? { computer_offline: true } : {}) });
  const link = ({ chatId }) => '#/app/code/chat?chatId=' + encodeURIComponent(chatId);

  function owns(source, chatId) {
    return Boolean(seat(source)?.chats.some(row => row.chatId === chatId));
  }
  function listFor(source, { query = '', status } = {}) {
    const here = seat(source);
    if (!here || status) return [];
    return here.chats.filter(row => !query || `${row.title} ${row.chatId}`.toLowerCase().includes(query)).slice(0, 50)
      .map(row => here.role === 'teammate' ? { chat_id: row.chatId, title: row.title, sibling: true, can_message: true, ...place(row) }
        : { chat_id: row.chatId, title: row.title, status: row.state, execution_id: row.executionId ?? null, pending_request_count: row.requests?.length ?? 0, ...place(row), link: link(row) });
  }
  /** Computers a Lead can start this project's chats on. */
  function computersFor(source) {
    const here = seat(source);
    if (here?.role !== 'lead') return [];
    return store.listShares().filter(share => share.on && share.state.projects?.some(row => row.key === here.main.projectKey))
      .map(share => ({ id: share.computerId, name: share.name, online: isOnline(share.computerId) }));
  }

  function authorship(caller) {
    const { causalRootId, causalDepth } = causality.inherit(caller);
    return { chatId: caller.chatId, turnId: caller.executionId, causalRootId, causalDepth };
  }

  async function execute(name, args, { caller, source, toolCallId, signal, steer, confirm, active }) {
    const here = seat(source);
    const row = here?.chats.find(item => item.chatId === args.chat_id);
    if (!row) fail('policy_denied', 'The Lead does not follow this chat');
    const level = LEVELS[Math.min(LEVELS.indexOf(caller.policy.permissionLevel), LEVELS.indexOf(source.policy.permissionLevel))];
    const id = (kind, key) => `${kind}-${digest([caller.executionId, args.client_request_id ?? key, args])}`;
    const base = { chatId: row.chatId, projectKey: here.main.projectKey };
    const receipt = value => ({ chat_id: row.chatId, ...place(row), link: link(row), ...value });
    const waiting = { state: 'waiting_for_computer', note: `${place(row).computer} is offline. This is saved and goes out when it is back.` };
    if (name === 'chat_send') {
      if (typeof args.message !== 'string' || !args.message.trim() || Buffer.byteLength(args.message) > MESSAGE_BYTES) fail('invalid_request', 'Send a text message up to 24 KB');
      if (args.mode === 'steer' || args.execution_id !== undefined) fail('invalid_request', 'Use auto or queue for a chat on another computer');
      const body = { ...base, id: id('send', toolCallId), message: args.message, mode: args.mode ?? 'auto', level, remote: authorship(caller) };
      if (here.role === 'lead') {
        if (row.refused || row.state === 'waiting') fail('invalid_request', row.refused ? 'That chat never started' : 'That chat has not started yet. Wait for its computer.');
        assertLeadCanStartWork(db, leads, here.main.chatId, row.chatId);
        const answer = await perform(row.computerId, { ...body, type: 'send', requiresEdits: args.requires_edits });
        return receipt(answer ? answer.value : waiting);
      }
      const action = { operation: 'send', input: { chatId: row.chatId, message: args.message, mode: body.mode }, sibling: { leadChatId: here.main.chatId }, computer: row.computerId };
      if (level === 'full') {
        assertChatToolAllowed(caller.policy, name, args, { currentPolicy: source.policy });
        ordinaryChatConsentHash(repository, caller, action);
      } else {
        const proof = await confirm(action, { chat: row.title, computer: place(row).computer, message: args.message }, 'Send a message to another chat?');
        active(caller, signal);
        assertOrdinaryChatConsent(repository, caller, action, proof, now());
      }
      if (here.main.computerId === self().id) return receipt(await sendToTeammate(here.main, body));
      const answer = await perform(here.main.computerId, { ...body, type: 'teammate' });
      return receipt(answer ? answer.value : { state: 'waiting_for_computer', note: `${nameOf(here.main.computerId)} passes messages on and is offline. This is saved and goes out when it is back.` });
    }
    if (here.role !== 'lead') fail('policy_denied', 'Only the Lead can do this with a chat on another computer');
    const last = () => {
      const current = store.getRemote(row.chatId) ?? row;
      return { title: current.title, state: current.state, execution_id: current.executionId ?? null, ...(current.summary ? { assistant_final: current.summary } : {}),
        ...(current.questions?.length ? { pending_questions: withPerson(current) } : {}) };
    };
    if (name === 'chat_read') {
      if (args.image_sequence !== undefined) fail('capability_unavailable', 'Screenshots of a chat on another computer cannot be read here. Link the chat instead.');
      const number = (value, fallback, min, max) => { const out = value ?? fallback; if (!Number.isSafeInteger(out) || out < min || out > max) fail('invalid_request', `Use a number from ${min} to ${max}`); return out; };
      const view = args.view ?? 'messages';
      if (!['messages', 'activity'].includes(view)) fail('invalid_request', 'Choose messages or activity');
      const body = { ...base, type: 'read', id: `read-${digest([caller.executionId, toolCallId, now()])}`, view,
        after: number(args.after_sequence, -1, -1, Number.MAX_SAFE_INTEGER), limit: number(args.limit, 20, 1, 100) };
      const answer = isOnline(row.computerId) && row.state !== 'waiting' && !row.refused ? await reply(row.computerId, body, { expiresAt: now() + REPLY_MS }) : null;
      active(caller, signal);
      if (!answer) return receipt({ ...last(), note: 'This is the last known state. The conversation can be read when that computer answers.' });
      if (!answer.ok) fail(answer.error.code, answer.error.message);
      const { pending_questions: questions, ...value } = answer.value;
      return receipt({ ...value, ...(questions ? { pending_questions: withPerson({ ...row, questions }) } : {}) });
    }
    if (name === 'chat_wait') {
      const until = now() + (args.timeout_ms ?? 10_000);
      for (;;) {
        active(caller, signal);
        const current = store.getRemote(row.chatId);
        if (!current) fail('policy_denied', 'The Lead no longer follows this chat');
        if (!['working', 'waiting'].includes(current.state)) return receipt(last());
        if (steer?.aborted) return receipt({ state: 'interrupted', reason: 'steer', status: current.state, execution_id: current.executionId ?? null });
        if (now() >= until) return receipt({ ...last(), state: 'timed_out', status: current.state });
        await pauseChatWait(Math.min(250, until - now()), signal, steer);
      }
    }
    if (name === 'chat_stop') {
      if ((args.scope ?? 'turn') !== 'turn') fail('invalid_request', 'Stop one turn of a chat on another computer');
      const answer = await perform(row.computerId, { ...base, type: 'stop', id: id('stop', toolCallId), remote: authorship(caller),
        executionId: args.execution_id ?? row.executionId ?? undefined });
      return receipt(answer ? answer.value : waiting);
    }
    if (name === 'chat_answer') {
      const question = row.questions?.find(item => item.request_id === args.request_id && item.execution_id === args.execution_id);
      if (!question) fail('request_expired', 'No matching live assignment question. Refresh with chat_read.');
      if (args.action === 'ask_user') {
        if (args.answers !== undefined || args.basis !== undefined) fail('invalid_request', 'Do not supply an answer when asking the person');
        const { chatId, computerId, projectKey, lastEventKey: _key, createdAt: _at, ...payload } = store.getRemote(row.chatId);
        store.putRemote({ ...payload, chatId, computerId, projectKey, askedPerson: [...new Set([...(payload.askedPerson ?? []), args.request_id])].slice(-16) });
        return receipt({ request_id: args.request_id, status: 'awaiting_human', note: `The question is open in that chat on ${place(row).computer}. Give the person its link and yield.` });
      }
      if (row.askedPerson?.includes(args.request_id)) fail('invalid_request', 'Already referred to the person. Wait for their decision.');
      if (args.action !== 'answer' || typeof args.basis !== 'string' || !args.basis.trim() || args.basis.length > 1000) fail('invalid_request', 'Cite the established basis for an answer or use ask_user');
      if (!isOnline(row.computerId)) fail('capability_unavailable', `${place(row).computer} is offline. Answer when it is back.`);
      const answer = await perform(row.computerId, { ...base, type: 'answer', id: id('answer', toolCallId), requestId: args.request_id, executionId: args.execution_id,
        answers: args.answers, basis: args.basis.trim(), remote: authorship(caller) });
      return receipt({ request_id: args.request_id, status: answer ? 'answered' : 'sent' });
    }
    return fail('capability_unavailable', 'This does not work for a chat on another computer');
  }
  const withPerson = row => row.questions.map(item => row.askedPerson?.includes(item.request_id) ? { ...item, awaiting_human: true } : item);

  async function create(args, { caller, source, toolCallId, signal, confirm, active }) {
    const choices = computersFor(source), wanted = text(args.computer, 120).trim().toLowerCase();
    const matches = choices.filter(row => row.id === wanted || row.name.toLowerCase() === wanted);
    if (matches.length !== 1) {
      fail('invalid_request', choices.length ? `Choose one of these computers: ${choices.map(row => row.name).join(', ')}` : 'No connected computer shares this project with the Lead. The person can turn this on in Settings, Devices.');
    }
    const [computer] = matches, main = mainOf(caller.chatId);
    ordinaryChatConsentHash(repository, caller, null);
    const level = LEVELS[Math.min(LEVELS.indexOf(caller.policy.permissionLevel), LEVELS.indexOf(source.policy.permissionLevel))];
    const opId = `create-${digest([caller.executionId, args.client_request_id ?? toolCallId])}`, chatId = `chat-${digest(opId)}`;
    const place = { computer: computer.name, link: link({ chatId }) };
    if (store.getRemote(chatId)) return { chat_id: chatId, ...place, replayed: true };
    if (Buffer.byteLength(args.message) > MESSAGE_BYTES) fail('invalid_request', 'The first message can be up to 24 KB');
    assertLeadCanStartWork(db, leads, caller.chatId);
    const selection = args.provider_id !== undefined ? { providerId: args.provider_id, modelId: args.model_id } : undefined;
    if (level === 'manual') {
      const action = { operation: 'create', computer: computer.id, request: hashChatPayload(args) };
      const proof = await confirm(action, { title: args.title, computer: computer.name, firstMessage: args.message, ...(selection ? { model: selection } : {}) }, 'Create a new chat?');
      active(caller, signal);
      assertOrdinaryChatConsent(repository, caller, action, proof, now());
    }
    const inherited = source.profile?.snapshot?.modelSelection ?? source.chat;
    const body = { type: 'create', id: opId, projectKey: main.projectKey, chatId, title: args.title.trim(), message: args.message, requiresEdits: args.requires_edits, level,
      remote: authorship(caller), fallback: { providerId: inherited.providerId, modelId: inherited.modelId },
      ...(selection ? { selection } : {}), ...(args.reasoning_effort ? { reasoningEffort: args.reasoning_effort } : {}) };
    store.putRemote({ chatId, computerId: computer.id, projectKey: main.projectKey, title: body.title, state: 'waiting', executionId: null, requests: [] });
    changed([caller.chatId]);
    const answer = await perform(computer.id, body);
    return { chat_id: chatId, ...place, ...(answer ? { disposition: 'queued', model: answer.value.modelSelection }
      : { disposition: 'waiting_for_computer', note: `${computer.name} is offline. The chat starts when it is back.` }) };
  }

  /** Lines for the Lead's turn: which computers it can use, and questions its chats there have open. */
  function contextFor(chatId) {
    const source = { chat: repository.getChat(chatId) }, here = seat(source);
    if (here?.role !== 'lead') return null;
    const computers = computersFor(source);
    if (!computers.length && !here.chats.length) return null;
    const questions = here.chats.filter(row => isOnline(row.computerId)).flatMap(row => (row.questions ?? []).filter(item => !row.askedPerson?.includes(item.request_id))
      .map(item => JSON.stringify({ chat_id: row.chatId, ...item })));
    return { computers: [`This computer: ${self().name}.`, ...computers.map(row => `${row.name}: ${row.online ? 'online' : 'offline'}.`)].join(' '), questions };
  }

  // ── What pages show ───────────────────────────────────────────────────────

  function chatsFor(leadChatId) {
    const main = mainOf(leadChatId);
    return main ? store.listRemotes(main.projectKey).filter(row => !row.archived).map(row => ({ chatId: row.chatId, title: row.title, state: row.state, requests: row.requests ?? [],
      executionId: row.executionId ?? null, startedAt: row.createdAt, computer: { id: row.computerId, name: nameOf(row.computerId), online: isOnline(row.computerId) } })) : [];
  }
  function isCurrent(event) {
    const row = store.getRemote(event.targetChatId);
    return Boolean(row && (!event.requests?.length || event.requests.some(item => row.requests?.some(open => open.requestId === item.request_id) && !row.askedPerson?.includes(item.request_id))));
  }
  function overview() {
    return { shares: store.listShares().map(({ computerId, name, on }) => ({ computerId, name, on, online: isOnline(computerId), problem: peer(computerId).problem })),
      leads: store.listMains().filter(main => main.computerId !== self().id && main.chatId && mainFor(main.projectKey)).flatMap(main =>
        projects.filter(project => project.remote === main.projectKey).map(project => ({ path: project.path, computerId: main.computerId,
          computerName: nameOf(main.computerId), chatId: main.chatId, title: main.title, online: isOnline(main.computerId) }))),
      leadChats: store.listMains().filter(isHub).flatMap(main => chatsFor(main.chatId).map(({ chatId, title, state, requests, computer }) => ({ leadChatId: main.chatId, chatId, title, state, requests, computer }))) };
  }

  leads.workingElsewhere = leadChatId => {
    const main = mainOf(leadChatId);
    return main ? store.listRemotes(main.projectKey).filter(row => ['working', 'waiting'].includes(row.state)).map(row => row.chatId) : [];
  };

  return { frame, receive, waitForNews, refresh, shares: store.listShares,
    /** Sharing is on, or the other computer has not heard yet that it is off. */
    hasBusinessWith(id) { const share = store.getShare(id); return Boolean(share && (share.on || share.toldRevision !== share.revision)); },
    heardFrom: (id, ms) => now() - (peer(id).askedAt ?? 0) < ms, makeMain, setShared, forget, poke, owns, listFor, execute, create, contextFor, chatsFor, isCurrent, overview, isOn,
    async leadElsewhere(workspacePath) {
      const main = mainFor(await keyFor(workspacePath).catch(() => ''));
      return main?.chatId && main.computerId !== self().id ? main : null;
    },
    failed(id, problem) { const known = peer(id); known.seenAt = 0; if (known.problem !== problem) { known.problem = problem; onChange(); } },
    touch(id) { const known = peer(id); known.seenAt = known.askedAt = now(); },
    dispose() { disposed = true; poke(); for (const waiter of [...waiters.values()]) waiter(null); },
  };
}
