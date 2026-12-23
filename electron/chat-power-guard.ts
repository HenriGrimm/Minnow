import type { PowerSaveBlocker, WebContents } from 'electron';

/** Share one system sleep blocker across renderers with active chats and the backend's own claims. */
export function createChatPowerGuard(powerSaveBlocker: Pick<PowerSaveBlocker, 'start' | 'stop' | 'isStarted'>) {
  const activeRenderers = new Set<number | string>();
  let blockerId: number | null = null;

  function sync(): void {
    if (activeRenderers.size > 0) {
      if (blockerId === null || !powerSaveBlocker.isStarted(blockerId)) {
        blockerId = powerSaveBlocker.start('prevent-app-suspension');
      }
      return;
    }
    if (blockerId !== null && powerSaveBlocker.isStarted(blockerId)) {
      powerSaveBlocker.stop(blockerId);
    }
    blockerId = null;
  }

  return {
    setActive(rendererId: number | string, active: boolean): void {
      if (active) activeRenderers.add(rendererId);
      else activeRenderers.delete(rendererId);
      sync();
    },
    dispose(): void {
      activeRenderers.clear();
      sync();
    },
  };
}

export interface BackendPowerDemand { chatRunning: boolean; stayAwake: boolean }

/** Read the backend's `power` message; anything malformed claims nothing. */
export function readBackendPowerDemand(message: unknown): BackendPowerDemand | null {
  if (!message || typeof message !== 'object' || (message as { type?: unknown }).type !== 'power') return null;
  const { chatRunning, stayAwake } = message as Record<string, unknown>;
  return { chatRunning: chatRunning === true, stayAwake: stayAwake === true };
}

/**
 * Chats started from another device run with no window open, so the backend
 * claims for them. Staying awake for other computers holds only on mains power.
 */
export function createBackendPowerClaims(guard: Pick<ReturnType<typeof createChatPowerGuard>, 'setActive'>, onBattery: () => boolean) {
  let demand: BackendPowerDemand = { chatRunning: false, stayAwake: false };
  const sync = (): void => {
    guard.setActive('backend-chats', demand.chatRunning);
    guard.setActive('other-computers', demand.stayAwake && !onBattery());
  };
  return {
    update(next: BackendPowerDemand): void { demand = next; sync(); },
    powerSourceChanged: sync,
    release(): void { demand = { chatRunning: false, stayAwake: false }; sync(); },
  };
}

/** Release only the departing document's claim; hidden windows keep theirs. */
export function wireChatPowerGuard(contents: WebContents, guard: ReturnType<typeof createChatPowerGuard>): void {
  const release = () => guard.setActive(contents.id, false);
  contents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) release();
  });
  contents.on('render-process-gone', release);
  contents.on('destroyed', release);
}
