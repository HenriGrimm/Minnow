import { createPresentationWriter } from './presentation-writer.js';
import { createHash, randomUUID } from 'node:crypto';
import { disposeCodexSessions } from '../generations/codex-app-server/lifecycle.js';
import { getRequestWorkspaceRoot } from '../runtime/path-access.js';
import { patchSessionState } from '../config/sessions-repo.js';
import { getAgentConversationsFeature, getOrdinaryChatExecutionFeature } from './feature.js';
import { ChatContractError, CHAT_MIN_CLIENT_VERSION } from './contracts.js';
import { assertCallerCanTarget } from './caller.js';
import { exportChatArchive, importChatArchive } from './archive.js';
import { enterChatReadScope } from './preparation.js';
import { leadStatus } from './lead.js';

const ID = /^[A-Za-z0-9_-]{1,160}$/;
function fail(message) { throw new ChatContractError('invalid_request', message); }
function fields(body, allowed) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !allowed.includes(key))) fail('Unsupported conversation input');
}
async function readBody(req, maxBytes = 16 * 1024 * 1024) {
  let bytes = 0; const chunks = [];
  for await (const chunk of req) {
    bytes += chunk.length;
    if (bytes > maxBytes) fail('Conversation command is too large');
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { fail('Invalid conversation JSON'); }
}
function openEvents(req, res, attach, eventName) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.write(': connected\n\n');
  let cleanup;
  const send = body => {
    if (res.destroyed || res.writableEnded) return;
    if (res.writableLength > 4 * 1024 * 1024) { res.destroy(); return; }
    res.write(`${eventName ? 'event: ' + eventName + '\n' : ''}data: ${JSON.stringify(body)}\n\n`);
  };
  const writer = eventName ? undefined : createPresentationWriter(res);
  const heartbeat = setInterval(() => {
    if (writer) writer.heartbeat();
    else if (!res.destroyed) res.write(': ping\n\n');
  }, 15_000);
  heartbeat.unref?.();
  res.once('close', () => { clearInterval(heartbeat); writer?.dispose(); cleanup?.(); });
  try { cleanup = attach(writer?.send ?? send); } catch { res.destroy(); }
}

/** Authenticated transport only. JSON authorship/execution claims are never accepted. */
export function createChatMiddleware({ getRuntime, feature = getAgentConversationsFeature } = {}) {
  if (typeof getRuntime !== 'function') throw new TypeError('A conversation runtime is required');
  return async (req, res, next) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (!url.pathname.startsWith('/api/chats/') && !url.pathname.startsWith('/api/chat-commands/')) return next();
    const send = (status, body) => { res.statusCode = status; res.setHeader('Content-Type', 'application/json'); res.setHeader('Cache-Control', 'no-store'); res.end(JSON.stringify(body)); };
    try {
      if (req.method === 'GET' && url.pathname === '/api/chats/capabilities') {
        const state = feature();
        send(200, { ...state, conversationStorage: 'sqlite',
          ordinaryExecution: getOrdinaryChatExecutionFeature(),
          clientProtocol: { version: 1, minReaderVersion: CHAT_MIN_CLIENT_VERSION, minWriterVersion: CHAT_MIN_CLIENT_VERSION } }); return;
      }
      if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) || url.pathname === '/api/chats/host') {
        const version = req.headers['x-minnow-chat-protocol'] ?? (req.method === 'GET' && url.pathname === '/api/chats/host' ? url.searchParams.get('clientVersion') : null);
        if (version !== String(CHAT_MIN_CLIENT_VERSION)) throw new ChatContractError('unsupported_version', 'Reload Minnow or update its CLI before changing persistent conversations');
      }
      const runtime = await getRuntime();
      const { context, service, repository, presentation } = runtime;
      const ingress = req.minnowAuth?.kind === 'device' ? 'device'
        : ['cli', 'scheduler'].includes(req.headers['x-minnow-chat-client']) ? req.headers['x-minnow-chat-client'] : 'renderer';
      const human = async (chatId, { reconcileCheckout = false, workspaceRecovery = false } = {}) => {
        const workspacePath = getRequestWorkspaceRoot();
        const resolve = () => context.humanCaller(chatId, { workspacePath, ingress, workspaceRecovery });
        try { return await resolve(); }
        catch (error) {
          if (!reconcileCheckout || req.minnowAuth?.kind !== 'host' || ingress !== 'renderer' ||
              !(error instanceof ChatContractError) || error.code !== 'workspace_denied') throw error;
          await service.recoverMissingWorktree(chatId, workspacePath);
          // A concurrent read may already have detached it. Always re-resolve
          // through normal authorization; no recovery scope is used for reads.
          return resolve();
        }
      };
      if (url.pathname === '/api/chats/archive/export' || url.pathname === '/api/chats/archive/import') {
        if (req.minnowAuth?.kind !== 'host') throw new ChatContractError('caller_denied', 'Only the authenticated local host may transfer a conversation archive');
        if (url.pathname.endsWith('/export') && req.method === 'GET') {
          send(200, { archive: exportChatArchive(repository.getDatabase()) }); return;
        }
        if (url.pathname.endsWith('/import') && req.method === 'POST') {
          const body = await readBody(req, 256 * 1024 * 1024); fields(body, ['archive']);
          const receipt = importChatArchive(repository.getDatabase(), body.archive);
          await runtime.recovery.run({ reason: 'import', chatIds: receipt.chatIds });
          for (const id of receipt.chatIds) presentation.changed(id);
          send(200, { receipt }); return;
        }
        send(405, { error: { code: 'invalid_request', message: 'Method not allowed', retryable: false } }); return;
      }
      if (url.pathname === '/api/chats/host' || url.pathname === '/api/chats/host/results') {
        if (req.minnowAuth?.kind !== 'host') throw new ChatContractError('caller_denied', 'Only the authenticated local host may provide execution capabilities');
        if (!runtime.capabilities) throw new ChatContractError('capability_unavailable', 'Host execution capabilities are unavailable');
        if (url.pathname === '/api/chats/host' && req.method === 'GET') {
          if ([...url.searchParams.keys()].some(key => !['hostId', 'capabilities', 'clientVersion'].includes(key))) fail('Unsupported host registration input');
          const hostId = url.searchParams.get('hostId'), encoded = url.searchParams.get('capabilities') ?? '[]';
          let capabilities;
          try { if (encoded.length > 70_000) fail('Host capability registration is too large'); capabilities = JSON.parse(encoded); }
          catch { fail('Invalid host capability registration'); }
          if (!ID.test(hostId ?? '') || !Array.isArray(capabilities) || capabilities.length > 256 ||
            capabilities.some(value => typeof value !== 'string' || !/^tool:[A-Za-z_][A-Za-z0-9_.:-]{0,255}$/.test(value))) fail('Invalid host capability registration');
          const project = await context.project();
          openEvents(req, res, write => runtime.capabilities.register({ hostId, projectId: project.projectId, capabilities, send: write }), 'host-tool');
          return;
        }
        if (url.pathname === '/api/chats/host/results' && req.method === 'POST') {
          const body = await readBody(req); fields(body, ['hostId', 'invocationId', 'result', 'indeterminate']);
          const project = await context.project();
          send(200, await runtime.capabilities.respond(body, { projectId: project.projectId })); return;
        }
        send(405, { error: { code: 'invalid_request', message: 'Method not allowed', retryable: false } }); return;
      }
      if (req.method === 'GET' && url.pathname === '/api/chats/events') {
        const project = await context.project();
        const chatId = url.searchParams.get('chatId') || undefined;
        if (chatId) {
          const { caller, target } = await human(chatId, { reconcileCheckout: true });
          assertCallerCanTarget(caller, target, { operation: 'read', currentPolicy: target.currentPolicy, registry: target.registry });
        }
        openEvents(req, res, write => {
          const unsubscribe = presentation.subscribe({ projectId: project.projectId, chatId, send: write,
            framesOnly: Boolean(chatId && url.searchParams.get('framesOnly') === '1') });
          write({ kind: 'baseline-end' });
          return unsubscribe;
        }); return;
      }
      const commandMatch = /^\/api\/chat-commands\/([A-Za-z0-9_-]{1,160})$/.exec(url.pathname);
      if (commandMatch && req.method === 'GET') {
        const record = repository.getCommand(commandMatch[1]);
        if (!record) throw new ChatContractError('command_not_found', 'Conversation command does not exist');
        const { caller } = await human(record.chatId);
        send(200, { receipt: await service.readCommand(caller, record.commandId) }); return;
      }
      const legacy = /^\/api\/chats\/([A-Za-z0-9_-]{1,160})\/legacy\/([A-Za-z0-9_-]{1,160})\/continue$/.exec(url.pathname);
      const match = legacy ? [legacy[0], legacy[1], 'legacy-continue', legacy[2]] : /^\/api\/chats\/([A-Za-z0-9_-]{1,160})(?:\/(commands|configuration|fork|history|compact|requests|ack|recovery|workspace|lead)(?:\/([A-Za-z0-9_-]{1,160})\/respond)?)?$/.exec(url.pathname);
      if (!match) { send(404, { error: { code: 'chat_not_found', message: 'Conversation operation does not exist', retryable: false } }); return; }
      const [, chatId, operation, requestId] = match;
      if (!operation && req.method === 'DELETE') {
        if (!['host', 'device'].includes(req.minnowAuth?.kind)) throw new ChatContractError('caller_denied', 'Only an authenticated human may delete a conversation');
        const body = await readBody(req); fields(body, ['clientRequestId']);
        if (!ID.test(body.clientRequestId ?? '')) fail('A deletion receipt identity is required');
        const project = await context.project(getRequestWorkspaceRoot());
        const receiptId = `delete-${createHash('sha256').update([project.projectId, chatId, ingress, body.clientRequestId].join(':')).digest('hex').slice(0, 40)}`;
        const replay = () => {
          const prior = repository.getOutbox(receiptId);
          if (!prior) return null;
          if (prior.kind !== 'conversation.deleted' || prior.payload.projectId !== project.projectId || prior.payload.chatId !== chatId ||
            prior.payload.ingress !== ingress || prior.payload.clientRequestId !== body.clientRequestId) throw new ChatContractError('caller_denied', 'The deletion receipt belongs to another conversation scope');
          return { ...prior.payload.receipt, replayed: true };
        };
        const finish = async receipt => {
          // The durable receipt commits before native checkpoint cleanup. A
          // rollback must never forget state for a conversation still on disk.
          await disposeCodexSessions(session => session.chatId === chatId, { forget: true, reason: 'The chat was deleted.' }).catch(() => {});
          send(200, { receipt });
        };
        const prior = replay();
        if (prior) { await finish(prior); return; }
        const { caller, target } = await human(chatId);
        assertCallerCanTarget(caller, target, { operation: 'read', currentPolicy: target.currentPolicy, registry: target.registry });
        if (target.scope.projectId !== project.projectId) throw new ChatContractError('caller_denied', 'The conversation scope changed before deletion');
        const receipt = repository.atomic(() => {
          const prior = replay(); if (prior) return prior;
          const db = repository.getDatabase();
          const family = db.prepare('WITH RECURSIVE family(id) AS (SELECT ? UNION SELECT r.chat_id FROM chat_relations r JOIN family f ON r.parent_chat_id=f.id) SELECT id FROM family').all(chatId);
          if (family.some(row => runtime.hasExternalExecution?.(row.id))) throw new ChatContractError('ownership_conflict', 'Stop this conversation and its active agents before deleting it');
          const replacementChat = db.prepare('SELECT COUNT(*) AS n FROM chats').get().n === 1 ? {
            id: randomUUID(), name: 'New chat', workspacePath: target.chat.workspacePath ?? target.scope.canonicalKey,
            providerId: '', modelId: '', modeId: 'general', workAgentAuto: true,
            history: [], lastStats: null, modelInfo: {}, updatedAt: Date.now(), lastMessageAt: Date.now(),
          } : undefined;
          db.prepare('INSERT OR IGNORE INTO chat_conversation_tombstones (chat_id,deleted_at) VALUES (?,?)').run(chatId, Date.now());
          const result = patchSessionState({ deleteChatIds: [chatId], ...(replacementChat ? { chats: [replacementChat] } : {}) }, { db, deferDeleteCleanup: true });
          const receipt = { chatId, clientRequestId: body.clientRequestId, disposition: 'deleted', revision: result.revision,
            retainedWorktree: Boolean(target.chat.agentConversation) || family.length > 1 || target.chat.chatCommandVersion === 1,
            ...(replacementChat ? { replacementChat } : {}) };
          repository.putOutbox({ outboxId: receiptId, chatId, kind: 'conversation.deleted', payload: { projectId: project.projectId, chatId, ingress,
            clientRequestId: body.clientRequestId, receipt } });
          const claim = repository.claimOutbox(receiptId, 'conversation-delete'); repository.finishOutbox(receiptId, claim);
          return receipt;
        });
        await finish(receipt); return;
      }
      // A send resolves the caller here and three more policy snapshots in the
      // service; they share one read of the tool catalog, agents and prompts.
      if (operation === 'commands' && req.method === 'POST') res.once('close', enterChatReadScope());
      const { caller, target } = await human(chatId, {
        reconcileCheckout: req.method === 'GET' && (!operation || operation === 'requests'),
        workspaceRecovery: operation === 'workspace' && !requestId,
      });
      assertCallerCanTarget(caller, target, { operation: 'read', currentPolicy: target.currentPolicy, registry: target.registry });
      if (operation === 'lead' && !requestId) {
        if (!runtime.leads) throw new ChatContractError('capability_unavailable', 'The workspace Lead is unavailable');
        if (req.method === 'GET') { send(200, leadStatus(repository, runtime.leads, chatId, runtime.leadSharing)); return; }
        if (!['host', 'device'].includes(req.minnowAuth?.kind) || caller.actor !== 'human') throw new ChatContractError('caller_denied', 'Only the person can choose the workspace Lead');
        if (req.method === 'POST') {
          const body = await readBody(req, 1024); fields(body, ['clientRequestId', 'maxWorking', 'main']);
          if (body.maxWorking !== undefined) {
            runtime.leads.setLimit(target.scope.projectId, chatId, body.maxWorking);
            presentation.changed(chatId);
            send(200, leadStatus(repository, runtime.leads, chatId, runtime.leadSharing)); return;
          }
          if (body.main === true) {
            const made = await runtime.leadSharing.makeMain(caller, chatId);
            send(200, { ...made, ...leadStatus(repository, runtime.leads, chatId, runtime.leadSharing) }); return;
          }
          const elsewhere = await runtime.leadSharing?.leadElsewhere(target.chat.workspacePath);
          if (elsewhere) throw new ChatContractError('invalid_request', `This project’s Lead is on ${elsewhere.computerName}. To move it, right-click a chat and choose Make main lead.`);
          if (target.chat.agentConversation || target.chat.kind && target.chat.kind !== 'chat' || target.chat.automation || runtime.leads.getWatch(chatId)) {
            throw new ChatContractError('invalid_request', 'Only an ordinary top-level chat can be the workspace Lead');
          }
          const result = repository.atomic(() => runtime.leads.designate(target.scope.projectId, chatId));
          void runtime.leadExchange?.check();
          presentation.changed(result.chatId); send(result.created ? 201 : 200, { ...result, ...leadStatus(repository, runtime.leads, result.chatId, runtime.leadSharing) }); return;
        }
        if (req.method === 'DELETE') {
          const released = runtime.leads.release(target.scope.projectId, chatId);
          void runtime.leadExchange?.check();
          presentation.changed(chatId); send(200, { chatId, released }); return;
        }
      }
      if (operation === 'recovery' && !requestId) {
        if (req.minnowAuth?.kind !== 'host' || caller.actor !== 'human') throw new ChatContractError('caller_denied', 'Recovery requires the authenticated local user.');
        assertCallerCanTarget(caller, target, { operation: 'stop', currentPolicy: target.currentPolicy, registry: target.registry });
        if (req.method === 'GET') { send(200, repository.inspectRecovery(chatId)); return; }
        if (req.method === 'POST') {
          const body = await readBody(req, 8192); fields(body, ['executionId', 'revision', 'note', 'clientRequestId']);
          if (!ID.test(body.executionId ?? '') || !ID.test(body.clientRequestId ?? '') || typeof body.revision !== 'string') fail('A recovery execution, review revision and request identity are required.');
          const interrupted = repository.getExecution(body.executionId);
          if (interrupted?.chatId === chatId && interrupted.status === 'recovery_required' && await runtime.hasRunningRecoveryCommand?.(chatId)) {
            throw new ChatContractError('ownership_conflict', 'A terminal command is still running. Wait for it to finish or stop it in Terminal.');
          }
          const receipt = repository.retireInterruptedExecution(chatId, body, execution =>
            !service.ownsExecution(execution.executionId) && !runtime.hasPendingRecoveryEffects?.(execution.executionId) && !runtime.hasExternalExecution(chatId));
          const retired = repository.getExecution(body.executionId);
          runtime.clearManualRecovery?.(chatId);
          if (retired.runId) await runtime.taskDelivery.reconcileRemovedTask(retired);
          presentation.changed(chatId); send(200, { receipt }); return;
        }
      }
      if (operation === 'legacy-continue' && req.method === 'POST') {
        if (!['host', 'device'].includes(req.minnowAuth?.kind) || caller.actor !== 'human') throw new ChatContractError('caller_denied', 'Only an authenticated human may continue a historical task');
        const body = await readBody(req); fields(body, ['clientRequestId', 'title']);
        if (!runtime.legacyImports) throw new ChatContractError('capability_unavailable', 'Legacy continuation is unavailable on this host');
        const receipt = await runtime.legacyImports.continue(caller, { parentChatId: chatId, runId: requestId, ...body });
        send(200, { receipt }); return;
      }
      if (!operation && req.method === 'GET' && url.searchParams.get('view') === 'navigation') {
        send(200, { chatId, available: true }); return;
      }
      if (!operation && req.method === 'GET' && url.searchParams.get('view') === 'activity') {
        send(200, { chatId, fields: presentation.activity(chatId) }); return;
      }
      const snapshot = receipt => ({ ...(receipt ? { receipt } : {}), frame: presentation.frame(chatId) });
      if (operation === 'workspace' && !requestId) {
        if (req.method === 'GET') {
          // Read only the choice pin through Local scope, even if the old
          // checkout no longer verifies. Transcript reads still use normal scope.
          const setup = target.chat.workspacePreparation;
          send(200, { chat: { id: chatId }, intentId: setup?.intent?.id ?? null, status: setup?.status ?? null }); return;
        }
        if (req.method === 'POST') {
          const body = await readBody(req, 8192); fields(body, ['action', 'expectedIntentId', 'clientRequestId', 'path', 'branch', 'baseRef', 'checkoutExisting']);
          const result = await service.chooseWorkspace(caller, { ...body, chatId });
          presentation.changed(chatId); send(200, result); return;
        }
      }
      if (operation === 'fork' && req.method === 'POST' && !requestId) {
        const body = await readBody(req); fields(body, ['messageId', 'expectedRevision', 'message', 'selection', 'clientRequestId']);
        const receipt = await service.fork(caller, { ...body, chatId });
        presentation.changed(receipt.chatId); send(202, { receipt }); return;
      }
      if (operation === 'history' && req.method === 'POST' && !requestId) {
        const body = await readBody(req); fields(body, ['action', 'index', 'expectedHistoryDigest', 'clientRequestId', 'message', 'text', 'currentModel']);
        const receipt = await service.rewriteHistory(caller, { ...body, chatId });
        presentation.changed(chatId); send(receipt.commandId ? 202 : 200, snapshot(receipt)); return;
      }
      if (operation === 'compact' && req.method === 'POST' && !requestId) {
        const body = await readBody(req); fields(body, ['clientRequestId']);
        const receipt = await service.compactHistory(caller, { ...body, chatId });
        presentation.changed(chatId); send(200, snapshot(receipt)); return;
      }
      if (operation === 'ack' && req.method === 'POST' && !requestId) {
        const body = await readBody(req); fields(body, ['messageSeq', 'executionId']);
        const activity = repository.acknowledgeActivity(chatId, body);
        presentation.changed(chatId); send(200, { chatId, activity }); return;
      }
      if (!operation && req.method === 'GET') { send(200, { ...await service.status(caller, chatId), ...snapshot() }); return; }
      if (operation === 'requests' && req.method === 'GET' && !requestId) {
        if ([...url.searchParams.keys()].some(key => !['pending_cursor', 'limit'].includes(key))) fail('Unsupported request page input');
        if (url.searchParams.getAll('pending_cursor').length > 1 || url.searchParams.getAll('limit').length > 1) fail('Duplicate request page input');
        const afterRequestId = url.searchParams.get('pending_cursor') ?? undefined;
        const rawLimit = url.searchParams.get('limit');
        if (afterRequestId !== undefined && !ID.test(afterRequestId)) fail('Invalid request page cursor');
        if (rawLimit !== null && !/^(?:[1-9]|[12][0-9]|3[0-2])$/.test(rawLimit)) fail('Invalid request page limit');
        send(200, repository.listRequestPresentation(chatId, { afterRequestId, limit: rawLimit === null ? 32 : Number(rawLimit), recentLimit: afterRequestId ? 0 : 8 })); return;
      }
      if (operation === 'requests' && req.method === 'POST' && requestId) {
        const body = await readBody(req); fields(body, ['answer', 'clientRequestId']);
        if (!ID.test(body.clientRequestId ?? '')) fail('An answer receipt identity is required');
        const request = repository.getRequest(requestId);
        if (!request || request.chatId !== chatId) throw new ChatContractError('request_not_found', 'This question does not belong to the conversation');
        assertCallerCanTarget(caller, target, { operation: 'respond', currentPolicy: target.currentPolicy, registry: target.registry });
        const result = await runtime.requests.respond(requestId, { answerCommandId: body.clientRequestId, answer: body.answer, context: { caller, target } });
        presentation.changed(chatId); send(200, { request: result.request, ...snapshot() }); return;
      }
      if (operation === 'configuration' && req.method === 'PATCH') {
        const body = await readBody(req); fields(body, ['action', 'selection', 'modeId', 'name', 'expectedName', 'pinned', 'archived', 'expectedProfileVersion', 'clientRequestId']);
        const result = await service.configure(caller, { ...body, chatId });
        send(200, { receipt: result, frame: presentation.frame(chatId, { history: false }) }); return;
      }
      if (operation === 'commands' && req.method === 'POST') {
        const body = await readBody(req);
        const inputFields = {
          send: ['action', 'text', 'images', 'fluid', 'intent', 'mode', 'clientRequestId'],
          steer: ['action', 'text', 'images', 'fluid', 'clientRequestId'],
          stop: ['action', 'scope', 'executionId', 'runId', 'clientRequestId', 'expectedLegacyOwnerId'],
          edit: ['action', 'text', 'itemId', 'expectedRevision', 'clientRequestId'],
          remove: ['action', 'itemId', 'expectedRevision', 'clientRequestId'],
          push: ['action', 'itemId', 'expectedRevision', 'clientRequestId'],
        };
        if (!body || !Object.hasOwn(inputFields, body.action)) fail('Unsupported conversation command');
        fields(body, inputFields[body.action]);
        const base = { chatId, clientRequestId: body.clientRequestId };
        let receipt;
        if (body.action === 'send' || body.action === 'steer') {
          if (target.chat.agentConversation?.capabilities?.canSend === false) throw new ChatContractError('policy_denied', 'This conversation is inspect-only');
          receipt = await service.send(caller, { ...base, message: body.text, mode: body.action === 'steer' ? 'steer' : body.mode ?? 'auto', ...(body.images ? { images: body.images } : {}), ...(body.fluid !== undefined ? { fluid: body.fluid } : {}), ...(body.intent !== undefined ? { intent: body.intent } : {}) });
        } else if (body.action === 'stop') receipt = await service.stop(caller, { ...base, scope: body.scope ?? 'turn', ...(body.executionId ? { executionId: body.executionId } : {}), ...(body.runId ? { runId: body.runId } : {}),
          ...(body.expectedLegacyOwnerId !== undefined ? { expectedLegacyOwnerId: body.expectedLegacyOwnerId } : {}) });
        else {
          const control = { ...base, targetCommandId: body.itemId, expectedRevision: body.expectedRevision };
          if (body.action === 'edit') receipt = await service.editQueued(caller, { ...control, message: body.text });
          else if (body.action === 'remove') receipt = await service.removeQueued(caller, control);
          else if (body.action === 'push') receipt = await service.pushQueued(caller, control);
          else fail('Unsupported conversation command');
        }
        send(202, snapshot(receipt)); return;
      }
      send(405, { error: { code: 'invalid_request', message: 'Method not allowed', retryable: false } });
    } catch (error) {
      if (res.headersSent) { res.destroy(); return; }
      const known = error instanceof ChatContractError;
      send(known ? error.statusCode : 500, { error: known ? error.toJSON() : { code: 'internal_error', message: 'Conversation operation failed', retryable: false } });
    }
  };
}
