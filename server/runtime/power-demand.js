/**
 * What this host asks of the computer's power settings. Chats run in this
 * process whether or not a window is open, so the desktop shell cannot learn
 * from its windows alone that a chat started on another device is still working.
 */

import { peekProductionChatRuntime } from '../chats/runtime.js';
import { getRemoteStatus } from '../remote/ingress-manager.js';
import { readRemoteConfig } from '../remote/config.js';

export const POWER_POLL_MS = 3_000;

/** @typedef {{ chatRunning: boolean, stayAwake: boolean }} PowerDemand */

/** @returns {Promise<PowerDemand>} */
export async function readPowerDemand() {
  const { stayAwake } = await readRemoteConfig();
  const { lan, anywhere } = getRemoteStatus();
  return {
    chatRunning: (peekProductionChatRuntime()?.listTurns().length ?? 0) > 0,
    // Staying awake only helps while another device could reach this computer.
    stayAwake: stayAwake && (lan.state === 'on' || anywhere.state === 'ready'),
  };
}

/**
 * Report the demand now and whenever it changes.
 * @param {(demand: PowerDemand) => void} notify
 * @param {{ read?: () => Promise<PowerDemand>, intervalMs?: number }} [options]
 * @returns {() => void} stop
 */
export function watchPowerDemand(notify, { read = readPowerDemand, intervalMs = POWER_POLL_MS } = {}) {
  let last = '';
  let reading = false;
  let stopped = false;
  const check = async () => {
    if (reading || stopped) return;
    reading = true;
    try {
      const demand = await read();
      const key = JSON.stringify(demand);
      if (stopped || key === last) return;
      last = key;
      notify(demand);
    } catch (error) {
      console.warn('[power] Could not read what is running:', error instanceof Error ? error.message : error);
    } finally {
      reading = false;
    }
  };
  const timer = setInterval(() => void check(), intervalMs);
  timer.unref?.();
  void check();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
