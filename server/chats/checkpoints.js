import fs from 'node:fs/promises';
import { snapshotCreateForCheckpoint } from '../git/git-ops.js';
import { canonicalWorktreeMutationKey, coordinatedMutationWaited, withCoordinatedWorktreeMutation, withCoordinatedWorktreeMutations } from '../git/action-run-lock.js';
import { readChatCheckoutIdentity } from './context.js';
import { ChatContractError } from './contracts.js';

// These durable coordination operations can wait for another chat in this same
// checkout. They never hold its filesystem boundary while that child runs.
export const CHECKPOINT_COORDINATION_TOOLS = new Set([
  'spawn_sub_agent', 'chat_create', 'chat_read', 'chat_send', 'chat_wait', 'chat_stop', 'chat_retry_worktree', 'cancel_sub_agent',
  'ask_question', 'chat_answer', 'wait', 'todo_write',
]);

async function waitForCapture(pending, signal) {
  signal?.throwIfAborted();
  if (!signal) return pending;
  let cancel;
  try {
    return await Promise.race([pending, new Promise((_, reject) => {
      cancel = () => reject(signal.reason ?? new DOMException('Stopped', 'AbortError'));
      signal.addEventListener('abort', cancel, { once: true });
    })]);
  } finally { if (cancel) signal.removeEventListener('abort', cancel); }
}

/** One canonical journal, in sessions.db.
 *
 * Every effect runs under the checkout lock with an intent row, so a tool call
 * never repeats and a crash mid-effect is reported as uncertain, never replayed.
 *
 * Git snapshots are taken only with `snapshots: true`: native CLI execution,
 * which needs a real baseline to prove what the CLI's own writers did. Ordinary
 * chat effects take none. Nothing read those snapshot SHAs back, and two
 * full-tree captures dominated the gap between model requests. An ordinary
 * effect that throws becomes a terminal `failed` row plus the caller's own
 * error, never a checkout-wide `uncertain` lockout.
 */
export function createChatCheckpointCoordinator({ repository, capture = snapshotCreateForCheckpoint, onInterruptedWork } = {}) {
  const db = repository.getDatabase();
  const read = (executionId, id) => {
    const row = db.prepare('SELECT state,payload_json FROM chat_workspace_checkpoints WHERE execution_id=? AND checkpoint_id=?').get(executionId, id);
    return row ? { ...JSON.parse(row.payload_json), state: row.state } : null;
  };
  return {
    read,
    async prepare({ chatId, executionId, cwd, fence, signal, onTiming, deferBaseline = false, snapshots = true }) {
      const canonical = await fs.realpath(cwd);
      const workspaceKey = canonicalWorktreeMutationKey(cwd);
      const identity = await readChatCheckoutIdentity(cwd);
      const assertIdentity = async () => {
        repository.assertFence(chatId, fence);
        if (await readChatCheckoutIdentity(cwd) !== identity) throw new ChatContractError('workspace_denied', 'The checkpoint checkout changed identity');
      };
      const assertCurrent = async (activeId = '', folders = []) => {
        await assertIdentity();
        const unsettled = db.prepare("SELECT execution_id,chat_id FROM chat_workspace_checkpoints WHERE workspace_key=? AND state IN ('executing','uncertain') AND NOT (execution_id=? AND checkpoint_id=? AND state='executing') LIMIT 1");
        // A chat whose main folder is one of ours may have left work unresolved there.
        const uncertain = [workspaceKey, ...folders.map(canonicalWorktreeMutationKey)]
          .map(key => unsettled.get(key, executionId, activeId)).find(Boolean);
        // Whoever holds the checkout must be moving toward release; nudge its
        // reconciler so a blocked edit never depends on a timer that is gone.
        if (uncertain && uncertain.execution_id !== executionId) { try { onInterruptedWork?.(uncertain.chat_id); } catch { /* best effort */ } }
        if (uncertain) throw new ChatContractError(uncertain.execution_id === executionId ? 'recovery_required' : 'ownership_conflict',
          'Interrupted work in this checkout is still being resolved. Try the edit again once it has stopped.');
      };
      const write = (id, state, payload) => {
        repository.assertFence(chatId, fence);
        db.prepare('INSERT INTO chat_workspace_checkpoints(execution_id,checkpoint_id,chat_id,workspace_key,state,payload_json) VALUES(?,?,?,?,?,?) ON CONFLICT(execution_id,checkpoint_id) DO UPDATE SET state=excluded.state,payload_json=excluded.payload_json')
          .run(executionId, id, chatId, workspaceKey, state, JSON.stringify({ version: 1, cwd: canonical, ...payload }));
      };
      const snapshot = async stage => {
        const started = performance.now();
        try {
          const result = await capture({ cwd, message: `minnow ${stage} ${executionId}` });
          if (!result?.ok || !result.sha) {
            if (result?.error === 'Not a git repository') return { skipped: 'not_git' };
            const cause = typeof result?.error === 'string' && result.error.trim() ? ` (${result.error.trim().slice(0, 300)})` : '';
            throw new ChatContractError('capability_unavailable', `Could not capture a safety checkpoint; no new mutation was admitted${cause}`);
          }
          return { sha: result.sha, ...(result.headSha ? { headSha: result.headSha } : {}) };
        } finally { try { onTiming?.(stage, performance.now() - started); } catch { /* diagnostics */ } }
      };
      if (!snapshots) {
        const admit = async (toolCallId, state, folders) => {
          signal?.throwIfAborted();
          await assertCurrent('', folders);
          if (read(executionId, toolCallId)) throw new ChatContractError('recovery_required', 'A checkpointed mutation cannot be automatically repeated');
          write(toolCallId, state, {});
        };
        return {
          baseline: Promise.resolve({ skipped: 'no_snapshots' }),
          // `folders` are the added workspace folders this call may change. The main
          // checkout is always held too: it keys the journal row.
          effect: (toolCallId, operation, { folders = [] } = {}) => withCoordinatedWorktreeMutations([cwd, ...folders], async () => {
            await admit(toolCallId, 'executing', folders);
            let result;
            // The operation learns whether admission waited, so it re-checks
            // live policy only when a stale grant was actually possible.
            try { result = await operation(coordinatedMutationWaited()); }
            catch (error) {
              // The intent row already proves this call ran once. Its own error,
              // or its execution's recovery, says what happened next.
              try { write(toolCallId, 'failed', {}); } catch { /* Fence lost: restart marks it uncertain. */ }
              throw error;
            }
            write(toolCallId, 'settled', {});
            return result;
          }, { signal }),
          detached: (toolCallId, operation, { folders = [] } = {}) => withCoordinatedWorktreeMutations([cwd, ...folders], async () => {
            await admit(toolCallId, 'detached', folders);
            return operation(coordinatedMutationWaited());
          }, { signal }),
          async finalize() {
            await assertIdentity();
            if (db.prepare("SELECT 1 FROM chat_workspace_checkpoints WHERE execution_id=? AND state IN ('executing','uncertain') LIMIT 1").get(executionId)) {
              throw new ChatContractError('recovery_required', 'This execution has an unsettled filesystem checkpoint requiring explicit recovery');
            }
          },
        };
      }
      let baselineSettled = false;
      const deferred = deferBaseline ? Promise.withResolvers() : null;
      const baseline = deferred?.promise ?? withCoordinatedWorktreeMutation(cwd, async () => {
        await assertCurrent();
        const prior = read(executionId, '$baseline');
        if (prior) return prior;
        signal?.throwIfAborted();
        const value = await snapshot('baseline');
        write('$baseline', 'settled', value);
        return value;
      }, { signal });
      // A slow capture failure is surfaced at mutation/finalization, never an
      // unhandled rejection while model request preparation proceeds.
      baseline.then(() => { baselineSettled = true; }, () => {});
      return {
        baseline,
        async effect(toolCallId, operation, { folders = [] } = {}) {
          if (!deferred) await waitForCapture(baseline, signal);
          return withCoordinatedWorktreeMutations([cwd, ...folders], async () => {
            signal?.throwIfAborted();
            await assertCurrent('', folders);
            if (read(executionId, toolCallId)) throw new ChatContractError('recovery_required', 'A checkpointed mutation cannot be automatically repeated');
            const pre = await snapshot('pre_effect');
            signal?.throwIfAborted();
            await assertCurrent();
            // External model requests cannot mutate on their own. Their first
            // fresh pre-effect capture is also a valid baseline, in this SAME
            // uninterrupted lock. No reuse across effects or external edits.
            if (deferred && !baselineSettled) {
              write('$baseline', 'settled', pre);
              baselineSettled = true;
              deferred.resolve(pre);
            }
            write(toolCallId, 'executing', { pre });
            try {
              const result = await operation(true);
              const post = await snapshot('post_effect');
              await assertCurrent(toolCallId);
              write(toolCallId, 'settled', { pre, post, divergentHead: pre.headSha !== post.headSha });
              return result;
            } catch (error) {
              try { write(toolCallId, 'uncertain', { pre }); } catch { /* Original intent also holds recovery. */ }
              const failure = new ChatContractError('recovery_required', 'A checkpointed effect requires explicit reconciliation');
              failure.checkpointUncertain = true;
              failure.cause = error;
              throw failure;
            }
          }, { signal });
        },
        // A detached process (dev server, watcher, workflow) keeps writing after
        // its launch returns, so no post snapshot can describe its effect. Record
        // only the launch point: its later writes show up as drift before the
        // next effect's own pre capture, never as a settled segment.
        async detached(toolCallId, operation, { folders = [] } = {}) {
          if (!deferred) await waitForCapture(baseline, signal);
          return withCoordinatedWorktreeMutations([cwd, ...folders], async () => {
            signal?.throwIfAborted();
            await assertCurrent('', folders);
            if (read(executionId, toolCallId)) throw new ChatContractError('recovery_required', 'A checkpointed mutation cannot be automatically repeated');
            const pre = await snapshot('pre_detached');
            signal?.throwIfAborted();
            await assertCurrent();
            if (deferred && !baselineSettled) {
              write('$baseline', 'settled', pre);
              baselineSettled = true;
              deferred.resolve(pre);
            }
            write(toolCallId, 'detached', { pre });
            return operation(true);
          }, { signal });
        },
        // Finalization is a required durable barrier, not fire-and-forget.
        async finalize() {
          if (deferred && !baselineSettled) {
            baselineSettled = true;
            deferred.resolve({ skipped: 'no_effects' });
          }
          // Stop after a durably settled effect is not uncertainty. Only a still
          // pending capture needs the caller-cancellable wait.
          if (!baselineSettled) await waitForCapture(baseline, signal);
          else await baseline;
          // The workspace-wide barrier belongs to write admission under the
          // checkout lock. Another chat can be executing safely while this
          // turn settles; only this execution's unresolved effects block it.
          await assertIdentity();
          if (db.prepare("SELECT 1 FROM chat_workspace_checkpoints WHERE execution_id=? AND state IN ('executing','uncertain') LIMIT 1").get(executionId)) {
            throw new ChatContractError('recovery_required', 'This execution has an unsettled filesystem checkpoint requiring explicit recovery');
          }
        },
      };
    },
    recoverInterrupted() {
      // Restart is not proof of whether a launched effect completed.
      db.prepare("UPDATE chat_workspace_checkpoints SET state='uncertain' WHERE state='executing'").run();
    },
  };
}
