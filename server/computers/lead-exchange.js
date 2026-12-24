/**
 * Carries the messages of a Lead that works on several computers.
 *
 * Only one side of a connection can reach the other, so that side asks and the
 * other answers, holding the request until it has something to say. Both sides
 * send and receive in every round; which one connected does not matter.
 */
import { findComputerDevice } from '../auth/device-store.js';
import { readRepoRemote } from '../workspace/repos.js';
import { ComputerError, computerJson } from './client.js';
import { readProjects, repositoryKey } from './feed.js';
import { COMPUTER_PROTOCOL, describeThisComputer } from './identity.js';
import { getLink, listLinks } from './store.js';
import { computersChanged } from './watch.js';

export const LEAD_EXCHANGE_PATH = '/api/computers/lead';
const HOLD_MS = 25_000;
/** Longer than a hold: the other side may still be preparing a checkout for a new chat. */
const REQUEST_MS = 90_000;
/** With links in both directions one side asks; the other steps in after this much silence. */
const TAKE_OVER_MS = 40_000;
const REFRESH_MS = 10_000;
const BACKOFF_MS = [2_000, 4_000, 8_000, 15_000, 30_000];
const KEY_TTL_MS = 30_000;

/** @type {Map<string, { at: number, key: Promise<string> }>} */
const keys = new Map();
function projectKeyFor(workspacePath) {
  const known = keys.get(workspacePath);
  if (known && Date.now() - known.at < KEY_TTL_MS) return known.key;
  const key = readRepoRemote(workspacePath).then(repositoryKey).catch(() => '');
  keys.set(workspacePath, { at: Date.now(), key });
  return key;
}

/** What Lead sharing needs to know about this computer and the ones it is connected to. */
export const leadHost = {
  self: () => describeThisComputer(),
  listProjects: () => readProjects(),
  keyFor: projectKeyFor,
  canReach: async id => Boolean(await getLink(id)),
  nameFor: async id => (await getLink(id))?.name ?? findComputerDevice(id)?.name ?? '',
  isGuest: id => Boolean(findComputerDevice(id)),
  listReachable: async () => (await listLinks()).map(link => link.id),
  post: (id, frame, { signal }) => computerJson(id, { method: 'POST', path: `${LEAD_EXCHANGE_PATH}?v=${COMPUTER_PROTOCOL}`, json: frame, signal, timeoutMs: REQUEST_MS }),
  onChange: () => computersChanged(),
};

const isNews = frame => Boolean(frame.state || frame.messages?.length);

/** One round, answered. Holds the request while neither side has news. */
export async function answerLeadExchange(sharing, computerId, incoming, { signal, holdMs = HOLD_MS } = {}) {
  await sharing.receive(computerId, incoming);
  const reply = sharing.frame(computerId);
  if (isNews(incoming) || isNews(reply) || reply.share.revision !== incoming.share.revision) return reply;
  await sharing.waitForNews(computerId, reply, holdMs, signal);
  sharing.touch(computerId);
  return sharing.frame(computerId);
}

/** Keeps a conversation going with every computer the Lead is shared with. */
export function startLeadExchange(sharing, host = leadHost, { backoffMs = BACKOFF_MS, refreshMs = REFRESH_MS } = {}) {
  /** @type {Map<string, AbortController>} */
  const loops = new Map();
  let stopped = false, checking = null;

  function pause(ms, signal) {
    return new Promise(resolve => {
      const done = () => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
      const timer = setTimeout(done, ms);
      timer.unref?.();
      signal.addEventListener('abort', done, { once: true });
      if (signal.aborted) done();
    });
  }
  async function converse(id, stop) {
    let failures = 0;
    while (!stop.signal.aborted && sharing.hasBusinessWith(id)) {
      if (host.self().id > id && sharing.heardFrom(id, TAKE_OVER_MS) && host.isGuest(id)) { await pause(5_000, stop.signal); continue; }
      const frame = sharing.frame(id), round = new AbortController();
      const cancel = () => round.abort();
      stop.signal.addEventListener('abort', cancel, { once: true });
      // The other side holds an empty round; ask again as soon as there is something to say.
      const overtaken = isNews(frame) ? null : sharing.waitForNews(id, frame, REQUEST_MS, round.signal).then(news => { if (news) round.abort('news'); });
      try {
        const reply = await host.post(id, frame, { signal: round.signal });
        round.abort();
        await sharing.receive(id, reply, { answer: true });
        failures = 0;
      } catch (error) {
        if (stop.signal.aborted) return;
        if (round.signal.reason !== 'news') {
          sharing.failed(id, error instanceof ComputerError ? error.message : 'The Lead could not reach this computer.');
          await pause(backoffMs[Math.min(failures++, backoffMs.length - 1)], stop.signal);
        }
      } finally {
        round.abort();
        stop.signal.removeEventListener('abort', cancel);
        await overtaken;
      }
    }
  }
  /** Refresh what this computer knows and make sure every connection has its conversation. */
  function check() {
    checking ??= (async () => {
      await sharing.refresh();
      const reachable = sharing.shares().length ? await host.listReachable() : [];
      for (const [id, stop] of loops) if (!reachable.includes(id)) { stop.abort(); loops.delete(id); }
      for (const id of reachable) {
        if (stopped || loops.has(id) || !sharing.hasBusinessWith(id)) continue;
        const stop = new AbortController();
        loops.set(id, stop);
        void converse(id, stop).catch(error => console.error('[lead sharing]', error.message)).finally(() => { if (loops.get(id) === stop) loops.delete(id); });
      }
    })().catch(error => console.error('[lead sharing]', error.message)).finally(() => { checking = null; });
    return checking;
  }
  const timer = setInterval(() => void check(), refreshMs);
  timer.unref?.();
  void check();
  return {
    check,
    stop() { stopped = true; clearInterval(timer); for (const stop of loops.values()) stop.abort(); },
  };
}
