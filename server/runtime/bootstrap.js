/**
 * One-shot Minnow server runtime initialization (home layout, workspace, APIs).
 * Callable from server.js or a future Electron HTTP host before listen.
 */

import { ensureAgentPacksLayout } from '../agent-packs/registry.js';
import { ensureBenchmarkWorkspace } from '../benchmark-workspace/paths.js';
import { ensureChatsWorkspace } from '../chats-workspace/paths.js';
import { ensureSchedulerWorkspace } from '../scheduler-workspace/paths.js';
import { ensureMinnowLayoutInitialized, getMinnowHome } from '../config/home.js';
import { sweepCheckpoints } from '../generations/checkpoint.js';
import { initLspConfig } from '../lsp/middleware.js';
import { initMcpApi } from '../mcp/middleware.js';
import { initServersApi } from '../servers/index.js';
import { initMemoryApi } from '../memory/routes.js';
import { initBrainApi } from '../brain/routes.js';
import { ensureProviderRegistry } from '../providers/store.js';
import { snapshotSessionsDbIfDue, startSessionsSnapshotLoop } from '../config/sessions-snapshot.js';
import { initializeSessionsDb } from '../config/sessions-db.js';
import { initPluginsApi } from '../tools/middleware.js';
import { initWorkspaceRoot, getAppRoot } from '../workspace/root.js';
import { recoverProjectMove } from '../workspace/project-move.js';
import { recomputeAllNextRuns } from '../scheduler/store.js';
import { startVoiceBackground } from '../voice/routes.js';
import { readConfigJson } from '../config/store.js';
import { applyPendingRestore } from '../backup/restore-apply.js';
import { startBackupScheduleLoop } from '../backup/schedule.js';
import { claimHostLock } from './host-lock.js';
import { sweepStaleTempFilesAtBoot } from './temp-sweep.js';
import { ensureChatPreparationArtifact } from './chat-preparation-artifact.js';
import { activateDevToolsPath } from '../system/dev-tools.js';

/**
 * Log the outcome of a boot-time restore swap. Silent when nothing was pending.
 * @param {{ applied: boolean, kind?: string, error?: string }} result
 */
export function reportPendingRestore(result) {
  if (result.applied) {
    console.log(
      result.kind === 'rollback'
        ? '[backup] Undid the last restore; the previous data is back in place.'
        : '[backup] Restore applied. The previous data is kept under pre-restore/.',
    );
  } else if (result.error) {
    console.warn(`[backup] Pending ${result.kind ?? 'restore'} could not be applied: ${result.error}`);
  }
}

/**
 * Ensure ~/.minnow layout, load workspace and API registries.
 * Sweep old generation checkpoints so they do not outlive a returning client.
 * Take a rotating `sessions.db` snapshot off the critical path (throttled to at
 * most one per 12 h, so a restart loop cannot thrash the disk).
 *
 * A restore staged by Settings or `minnow restore` is swapped in first, before
 * any store opens the home. Both hosts also do this earlier, ahead of their own
 * config reads; this call is the backstop and a no-op when nothing is pending.
 * @param {{ onStage?: (stage: string) => void, deferMaintenance?: (run: () => void) => void, resumeDesktopSession?: boolean }} [hooks]
 * @returns {Promise<{ workspacePath: string, homePath: string }>}
 */
export async function bootstrapMinnowRuntime({ onStage, deferMaintenance, resumeDesktopSession } = {}) {
  // Throws when another live host owns this home; nothing below may touch it.
  await claimHostLock();
  // Never swap in a different database under live windows and unsaved drafts.
  // A staged restore still runs on the next full application launch.
  if (!resumeDesktopSession) reportPendingRestore(applyPendingRestore());
  activateDevToolsPath();
  await ensureChatPreparationArtifact({ appRoot: getAppRoot() });
  await ensureMinnowLayoutInitialized();
  await ensureChatsWorkspace();
  await ensureBenchmarkWorkspace();
  await ensureSchedulerWorkspace();
  await ensureAgentPacksLayout();
  onStage?.('layout');
  await initializeSessionsDb({ onStage });
  onStage?.('sessions');
  await recoverProjectMove().catch(error => {
    console.warn('[workspace] Project move recovery could not finish:', error.message);
  });
  const workspacePath = await initializeRuntimeServices(onStage);
  sweepCheckpoints();
  startSessionsSnapshotLoop();
  // Avoid competing with the first desktop navigation for disk bandwidth.
  // Standalone servers have no window, so keep their usual post-boot schedule.
  if (deferMaintenance) deferMaintenance(scheduleMaintenance);
  else scheduleMaintenance();
  startBackupScheduleLoop();
  startVoiceBackground({ isOnboardingComplete: async () => Boolean((await readConfigJson('onboarding.json'))?.completedAt) });
  const homePath = getMinnowHome();
  onStage?.('runtime');
  return { workspacePath, homePath };
}

function scheduleMaintenance() {
  setImmediate(() => {
    void import('../terminal-runner.js').then((m) => m.warmupTerminalPlatformCaches());
    void snapshotSessionsDbIfDue();
    void sweepStaleTempFilesAtBoot();
  });
}

async function initializeRuntimeServices(onStage) {
  const workspacePath = await initWorkspaceRoot();
  onStage?.('workspace');
  await ensureProviderRegistry();
  onStage?.('providers');
  await initMemoryApi();
  await initBrainApi();
  onStage?.('indexes');
  await initLspConfig();
  await initMcpApi();
  onStage?.('integrations');
  await initServersApi();
  await initPluginsApi();
  onStage?.('services');
  await recomputeAllNextRuns();
  return workspacePath;
}
