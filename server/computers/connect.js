/**
 * Adding and removing another computer. Adding claims a connect link or code
 * that person made on the other computer; removing signs out there as well.
 */

import crypto from 'node:crypto';
import { DEVICE_COOKIE } from '../auth/cookie.js';
import { ComputerError, computerJson, forgetRoute, openRequest, requestJson, resolveRoute, credentialIdOf } from './client.js';
import { COMPUTER_ID_RE, COMPUTER_PROTOCOL, describeThisComputer, getComputerId } from './identity.js';
import { closeView } from './proxy.js';
import { getLink, normalizeAddress, sortAddresses, updateLink } from './store.js';
import { computersChanged, forgetWatched } from './watch.js';

const TIMEOUT_MS = 10_000;
const TICKET_RE = /^[A-Za-z0-9_-]{22}$/;
export const DEFAULT_LAN_PORT = 9480;

const bad = message => new ComputerError(message, 'refused', 400);

/** Read a connect link, or an address typed by hand (`192.168.1.20`, `studio.local:9480`). */
export function parseConnectInput(value) {
  const text = String(value ?? '').trim();
  if (!text) throw bad('Paste the link from the other computer, or type its address.');
  const typed = !/^https?:\/\//i.test(text);
  let url;
  try { url = new URL(typed ? `http://${text}` : text); } catch { throw bad('That is not a Minnow link or address.'); }
  if (typed && !url.port) url.port = String(DEFAULT_LAN_PORT);
  const address = normalizeAddress({ url: url.href });
  if (!address) throw bad('That is not a Minnow link or address.');
  const ticket = new URLSearchParams(url.hash.slice(1)).get('t') ?? '';
  return { address, ticket: url.pathname === '/connect' && TICKET_RE.test(ticket) ? ticket : null };
}

async function ask(address, options) {
  try { return await requestJson(address.url, { timeoutMs: TIMEOUT_MS, signal: AbortSignal.timeout(TIMEOUT_MS), ...options }); }
  catch {
    throw new ComputerError(address.kind === 'lan'
      ? 'No answer at that address. Check that both computers are on the same Wi-Fi and that home network access is on there.'
      : 'No answer at that address. Check that the other computer is awake and online.', 'unreachable');
  }
}

/** Who answers at an address, before anything is sent to it that could be used to sign in. */
export async function inspectComputer(input) {
  const { address, ticket } = parseConnectInput(input);
  const info = await ask(address, { path: '/api/auth/host-info' });
  if (info.status !== 200 || typeof info.body?.hostName !== 'string') throw bad('Minnow is not running at that address.');
  // An unknown credential makes the other side answer with its permanent id only.
  const probe = await ask(address, { method: 'POST', path: '/api/auth/computer-proof',
    json: { credentialId: crypto.randomBytes(12).toString('hex'), nonce: crypto.randomBytes(16).toString('hex') } });
  const id = probe.body?.computerId;
  if (!COMPUTER_ID_RE.test(id)) throw new ComputerError(`Update Minnow on ${info.body.hostName}, then try again.`, 'incompatible', 409);
  if (id === getComputerId()) throw bad('That is this computer. Make the link on the other one.');
  const known = await getLink(id);
  return { id, name: info.body.hostName, kind: address.kind, needsCode: !ticket, codeEntry: info.body.codeEntry === true, known: Boolean(known) };
}

function tokenFrom(headers) {
  for (const cookie of headers['set-cookie'] ?? []) {
    const match = new RegExp(`^${DEVICE_COOKIE}=([^;]+)`).exec(cookie);
    if (match) return decodeURIComponent(match[1]);
  }
  return '';
}

async function signOut(address, token) {
  const response = await openRequest(address.url, { method: 'DELETE', path: '/api/auth/session',
    headers: { 'X-Minnow-Token': token }, timeoutMs: TIMEOUT_MS });
  response.resume();
  return response.statusCode;
}

/**
 * @param {{ input: string, code?: string, expectedId: string }} request `expectedId` is the computer the person was shown
 */
export async function addComputer({ input, code, expectedId }) {
  const { address, ticket } = parseConnectInput(input);
  if (!ticket && !/^\d{6}$/.test(String(code ?? ''))) throw bad('Enter the six-digit code shown on the other computer.');
  const self = describeThisComputer();
  const claimed = await ask(address, { method: 'POST', path: '/api/auth/claim',
    json: { ...(ticket ? { ticket } : { code: String(code) }), name: self.name, computerId: self.id } });
  if (claimed.status !== 200) throw new ComputerError(claimed.body?.error || 'The other computer refused to connect.', 'refused', claimed.status >= 400 && claimed.status < 500 ? claimed.status : 502);
  const token = tokenFrom(claimed.headers);
  const computer = claimed.body?.computer;
  if (!credentialIdOf(token) || !COMPUTER_ID_RE.test(computer?.id)) throw new ComputerError('The other computer sent an answer Minnow does not understand.', 'incompatible', 409);
  if (computer.id !== expectedId || computer.id === self.id || computer.protocol !== COMPUTER_PROTOCOL) {
    await signOut(address, token).catch(() => {});
    throw computer.protocol !== COMPUTER_PROTOCOL && computer.id === expectedId
      ? new ComputerError(`Minnow on ${computer.name} is a different version. Update both computers, then try again.`, 'incompatible', 409)
      : bad('A different computer answered. Check the address and try again.');
  }
  const status = await ask(address, { path: '/api/remote/status', headers: { 'X-Minnow-Token': token } }).catch(() => null);
  const reported = status?.status === 200 ? [status.body?.anywhereUrl, ...(status.body?.lanUrls ?? [])].filter(Boolean).map(url => ({ url })) : [];
  const link = await updateLink(computer.id, existing => ({
    id: computer.id,
    name: existing?.name ?? computer.name,
    hostName: computer.name,
    version: String(computer.version ?? ''),
    platform: String(computer.platform ?? ''),
    addresses: sortAddresses([address, ...reported, ...(existing?.addresses ?? [])]),
    token,
    addedAt: existing?.addedAt ?? Date.now(),
    // Typing or pasting a home network address is the choice to use it; it is not encrypted.
    allowLan: address.kind === 'lan' || existing?.allowLan === true,
  }));
  forgetRoute(computer.id);
  computersChanged();
  return link;
}

/** Forget a computer. `signedOut` is false when it could not be told, so it would still accept the old sign-in. */
export async function removeComputer(id) {
  const link = await getLink(id);
  if (!link) throw new ComputerError('This computer is not in your list.', 'unknown', 404);
  let signedOut = false;
  try {
    const { address } = await resolveRoute(id);
    const status = await signOut(address, link.token);
    // A refusal alone does not prove the sign-in is gone; asking again answers `revoked` when it is.
    if (status === 401) await resolveRoute(id, { fresh: true });
    signedOut = status === 200;
  } catch (error) {
    signedOut = error instanceof ComputerError && error.code === 'revoked';
  }
  await updateLink(id, () => null);
  forgetRoute(id);
  closeView(id);
  await forgetWatched(id);
  return { removed: true, signedOut, name: link.name };
}

/** Give the other computer a link back to this one, so each can open the other. */
export async function offerWayBack(id, connectUrl) {
  return computerJson(id, { method: 'POST', path: '/api/computers/way-back', json: { link: connectUrl }, timeoutMs: 30_000 });
}
