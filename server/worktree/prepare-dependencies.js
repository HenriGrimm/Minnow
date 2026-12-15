import { prepareWorktreeEnvironment } from './local-environment.js';
import { ensureDependencyDirs } from './dep-symlinks.js';
import { createWorktreeSetupQueue } from './setup-process.js';

/**
 * Large batches of automatic chats otherwise start one disk-heavy install per
 * checkout at once. Keep the installations isolated, but bound the fan-out.
 */
export const queueChatInstall = createWorktreeSetupQueue(2);

/** Environment files must exist before package lifecycle scripts can run. */
export async function prepareWorktreeDependencies(source, target, options = {}) {
  options.signal?.throwIfAborted();
  options.onProgress?.({ stage: 'environment', message: 'Preparing local environment…' });
  const environment = await prepareWorktreeEnvironment(source, target, options);
  if (!environment.ok) {
    return { ok: false, linked: [], repaired: [], installed: [], environment,
      failed: environment.failed.map(item => ({ dir: item.file ?? 'environment', reason: item.reason })) };
  }
  options.onProgress?.({ stage: 'dependencies', message: 'Preparing dependencies…' });
  return ensureDependencyDirs(source, target, options);
}
