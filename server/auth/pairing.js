/**
 * Memory-only connect sessions. The host opens one from Settings → Devices; it
 * carries a single-use QR ticket and, for the home network only, a 6-digit code
 * typed by hand. Opening a session also opens the pairing window that lets
 * internet-reachable (Funnel) devices ask for access.
 *
 * A six-digit code is guessable, and a home-network attacker can rotate source
 * addresses (IPv6 hands one machine 2^64 of them), so per-address throttling
 * alone does not protect it. Code guesses therefore share one budget whatever
 * their source: a few wrong codes burn every live code, each failure backs all
 * code entry off, and repeated burns lock code entry for a while. QR tickets
 * carry 128 random bits and are unaffected.
 */

import crypto from 'node:crypto';
import {
  addCredential,
  createDevice,
  defaultDeviceName,
  findComputerDevice,
  guessDeviceKind,
  revokeCredential,
  sanitizeDeviceName,
} from './device-store.js';

export const CONNECT_SESSION_TTL_MS = 10 * 60 * 1000;
/** A typed code lives shorter than its session's QR ticket. */
export const PAIRING_CODE_TTL_MS = 5 * 60 * 1000;
export const PAIRING_WINDOW_MS = 10 * 60 * 1000;
export const PAIRING_CODE_DIGITS = 6;
/** Wrong codes (from any source) that burn every live code. */
export const MAX_CODE_FAILURES = 10;
/** Burns within this window that lock code entry. */
export const CODE_BURN_WINDOW_MS = 60 * 60 * 1000;
export const CODE_BURNS_BEFORE_LOCKOUT = 2;
export const CODE_LOCKOUT_MS = 15 * 60 * 1000;
const CODE_BACKOFF_BASE_MS = 1000;
const CODE_BACKOFF_MAX_MS = 30 * 1000;
const PAIRING_CODE_RE = /^\d{6}$/;
const TICKET_RE = /^[A-Za-z0-9_-]{22}$/;
const ATTEMPT_WINDOW_MS = 60 * 1000;
const MAX_ATTEMPTS_PER_SOURCE = 10;
/** Internet-facing bootstrap calls share one budget, whatever their source. */
const MAX_FUNNEL_ATTEMPTS = 30;
const MAX_ACTIVE_SESSIONS = 20;
const MAX_CODE_ALLOCATION_ATTEMPTS = 32;

/**
 * @typedef {'active' | 'expired' | 'burned' | 'replaced' | 'used'} CodeStatus
 * @typedef {{
 *   id: string,
 *   ticket: string,
 *   code: string,
 *   createdAt: number,
 *   expiresAt: number,
 *   codeExpiresAt: number,
 *   codeStatus: CodeStatus,
 *   claimed: null | { deviceId: string, deviceName: string, at: number },
 * }} ConnectSession
 */

/** @type {Map<string, ConnectSession>} */
const sessions = new Map();
/** @type {Map<string, string>} ticket → session id */
const sessionsByTicket = new Map();
/** @type {Map<string, string>} code → session id (live codes only) */
const sessionsByCode = new Map();
/** @type {Map<string, number[]>} */
const attempts = new Map();
let pairingWindowUntil = 0;

/** Global code-guess state, shared by every source. */
const codeGuard = {
  /** Wrong codes since the live code was issued. */
  failures: 0,
  /** No code attempt is evaluated before this time. */
  nextAttemptAt: 0,
  /** @type {number[]} */
  burns: [],
  lockedUntil: 0,
};

export class PairingError extends Error {
  /**
   * @param {string} message
   * @param {number} statusCode
   * @param {string} code
   * @param {{ retryAfterMs?: number }} [extra]
   */
  constructor(message, statusCode, code, extra = {}) {
    super(message);
    this.name = 'PairingError';
    this.statusCode = statusCode;
    this.code = code;
    if (extra.retryAfterMs !== undefined) this.retryAfterMs = Math.max(0, Math.ceil(extra.retryAfterMs));
  }
}

/** @param {ConnectSession} session @param {CodeStatus} status */
function retireCode(session, status) {
  if (sessionsByCode.get(session.code) === session.id) sessionsByCode.delete(session.code);
  if (session.codeStatus === 'active') session.codeStatus = status;
}

function prune(now) {
  for (const [id, session] of sessions) {
    if (session.codeStatus === 'active' && session.codeExpiresAt <= now) retireCode(session, 'expired');
    // Keep claimed sessions until expiry so the host's sheet can report them.
    if (session.expiresAt > now) continue;
    sessions.delete(id);
    sessionsByTicket.delete(session.ticket);
    retireCode(session, 'expired');
  }
  for (const [source, timestamps] of attempts) {
    const recent = timestamps.filter((timestamp) => timestamp > now - ATTEMPT_WINDOW_MS);
    if (recent.length) attempts.set(source, recent);
    else attempts.delete(source);
  }
  codeGuard.burns = codeGuard.burns.filter((at) => at > now - CODE_BURN_WINDOW_MS);
}

/**
 * Throttle unauthenticated pairing calls per source, plus a global budget for
 * the internet-facing ingress.
 * @param {{ source?: string, ingress?: string }} input
 * @param {number} now
 */
export function recordPairingAttempt(input, now = Date.now()) {
  prune(now);
  const keys = [`source:${input.source || 'unknown'}`];
  if (input.ingress === 'funnel') keys.push('funnel:*');
  for (const key of keys) {
    const limit = key === 'funnel:*' ? MAX_FUNNEL_ATTEMPTS : MAX_ATTEMPTS_PER_SOURCE;
    if ((attempts.get(key) ?? []).length >= limit) {
      throw new PairingError('Too many attempts. Wait a minute and try again.', 429, 'pairing_throttled', {
        retryAfterMs: ATTEMPT_WINDOW_MS,
      });
    }
  }
  for (const key of keys) attempts.set(key, [...(attempts.get(key) ?? []), now]);
}

/** Strip non-digits and require exactly six numeric characters. */
export function normalizePairingCode(value) {
  if (typeof value !== 'string') return '';
  const digits = value.replace(/\D/g, '');
  return PAIRING_CODE_RE.test(digits) ? digits : '';
}

/** Whether typed codes are locked out right now (QR tickets still work). */
export function isCodeEntryLocked(now = Date.now()) {
  return codeGuard.lockedUntil > now;
}

/** Retire every live code after too many wrong guesses. */
function burnLiveCodes(now) {
  for (const session of sessions.values()) {
    if (session.codeStatus === 'active') retireCode(session, 'burned');
  }
  codeGuard.failures = 0;
  codeGuard.burns.push(now);
  if (codeGuard.burns.length >= CODE_BURNS_BEFORE_LOCKOUT) codeGuard.lockedUntil = now + CODE_LOCKOUT_MS;
}

function recordCodeFailure(now) {
  codeGuard.failures += 1;
  const backoff = Math.min(CODE_BACKOFF_BASE_MS * 2 ** (codeGuard.failures - 1), CODE_BACKOFF_MAX_MS);
  codeGuard.nextAttemptAt = now + backoff;
  if (codeGuard.failures >= MAX_CODE_FAILURES) burnLiveCodes(now);
}

/**
 * Gate one typed-code attempt against the shared budget. Throws before the
 * code is looked up, so a refused attempt tells the caller nothing.
 * @param {number} now
 */
function admitCodeAttempt(now) {
  if (codeGuard.lockedUntil > now) {
    throw new PairingError(
      'Too many wrong codes were tried. Scan the QR code instead, or try a code again later.',
      429,
      'code_entry_locked',
      { retryAfterMs: codeGuard.lockedUntil - now },
    );
  }
  if (codeGuard.nextAttemptAt > now) {
    throw new PairingError('Wait a moment, then try the code again.', 429, 'pairing_throttled', {
      retryAfterMs: codeGuard.nextAttemptAt - now,
    });
  }
}

/** @param {{ randomInt?: (min: number, max: number) => number }} deps */
function allocatePairingCode(deps = {}) {
  const randomInt = deps.randomInt ?? ((min, max) => crypto.randomInt(min, max));
  const upper = 10 ** PAIRING_CODE_DIGITS;
  for (let attempt = 0; attempt < MAX_CODE_ALLOCATION_ATTEMPTS; attempt += 1) {
    const code = String(randomInt(0, upper)).padStart(PAIRING_CODE_DIGITS, '0');
    if (!sessionsByCode.has(code)) return code;
  }
  throw new PairingError('Could not allocate pairing code', 503, 'pairing_capacity');
}

/**
 * Open a connect session (host only). Only the newest session's code is live:
 * older sessions keep their QR tickets but their codes stop working.
 * @param {{
 *   now?: () => number,
 *   randomInt?: (min: number, max: number) => number,
 *   randomBytes?: (size: number) => Buffer,
 * }} [deps]
 */
export function createConnectSession(deps = {}) {
  const now = (deps.now ?? Date.now)();
  const randomBytes = deps.randomBytes ?? crypto.randomBytes;
  prune(now);
  if (sessions.size >= MAX_ACTIVE_SESSIONS) {
    throw new PairingError('Too many open connect sessions', 429, 'pairing_capacity');
  }
  for (const session of sessions.values()) {
    if (session.codeStatus === 'active') retireCode(session, 'replaced');
  }
  const id = randomBytes(12).toString('hex');
  const ticket = randomBytes(16).toString('base64url');
  const code = allocatePairingCode(deps);
  const expiresAt = now + CONNECT_SESSION_TTL_MS;
  const codeExpiresAt = now + PAIRING_CODE_TTL_MS;
  /** @type {ConnectSession} */
  const session = { id, ticket, code, createdAt: now, expiresAt, codeExpiresAt, codeStatus: 'active', claimed: null };
  sessions.set(id, session);
  sessionsByTicket.set(ticket, id);
  sessionsByCode.set(code, id);
  // A fresh code gets a fresh guess budget; lockout and backoff keep running.
  codeGuard.failures = 0;
  pairingWindowUntil = Math.max(pairingWindowUntil, now + PAIRING_WINDOW_MS);
  return { id, ticket, code, expiresAt, codeExpiresAt };
}

/**
 * Host-side status of a session it opened.
 * @param {string} id
 * @param {{ now?: () => number }} [deps]
 */
export function getConnectSession(id, deps = {}) {
  const now = (deps.now ?? Date.now)();
  prune(now);
  const session = sessions.get(id);
  if (!session) return { id, status: /** @type {const} */ ('expired') };
  if (session.claimed) {
    return {
      id,
      status: /** @type {const} */ ('claimed'),
      expiresAt: session.expiresAt,
      device: { id: session.claimed.deviceId, name: session.claimed.deviceName },
    };
  }
  return {
    id,
    status: /** @type {const} */ ('waiting'),
    expiresAt: session.expiresAt,
    codeStatus: session.codeStatus,
    codeExpiresAt: session.codeExpiresAt,
    codeEntryLocked: isCodeEntryLocked(now),
  };
}

/** Whether internet-reachable devices may currently request access. */
export function isPairingWindowOpen(now = Date.now()) {
  return pairingWindowUntil > now;
}

/**
 * Claim a session with its QR ticket or (home network only) its code. The
 * ticket is consumed before the device is persisted, so a storage failure
 * cannot make a secret reusable.
 * @param {{
 *   ticket?: unknown,
 *   code?: unknown,
 *   name?: unknown,
 *   userAgent?: unknown,
 *   installed?: unknown,
 *   computerId?: string | null,
 *   ingress?: string,
 *   origin?: string,
 *   source?: string,
 * }} input
 * @param {{ now?: () => number }} [deps]
 */
export function claimConnectSession(input, deps = {}) {
  const now = (deps.now ?? Date.now)();
  recordPairingAttempt(input, now);

  let sessionId;
  if (typeof input.ticket === 'string' && input.ticket) {
    if (!TICKET_RE.test(input.ticket)) {
      throw new PairingError('This connect link is invalid or has expired.', 401, 'invalid_ticket');
    }
    sessionId = sessionsByTicket.get(input.ticket);
  } else {
    if (input.ingress !== 'lan') {
      throw new PairingError('Codes only work on your home network. Scan the QR instead.', 403, 'code_entry_disabled');
    }
    const code = normalizePairingCode(input.code);
    if (!code) throw new PairingError('Enter the 6-digit code from your computer.', 400, 'invalid_pairing_request');
    admitCodeAttempt(now);
    sessionId = sessionsByCode.get(code);
    const candidate = sessionId ? sessions.get(sessionId) : undefined;
    if (!candidate || candidate.claimed || candidate.codeStatus !== 'active' || candidate.codeExpiresAt <= now) {
      recordCodeFailure(now);
      throw new PairingError('This connect link is invalid or has expired.', 401, 'invalid_ticket');
    }
    codeGuard.failures = 0;
    codeGuard.nextAttemptAt = 0;
  }

  const session = sessionId ? sessions.get(sessionId) : undefined;
  if (!session || session.claimed || session.expiresAt <= now) {
    throw new PairingError('This connect link is invalid or has expired.', 401, 'invalid_ticket');
  }

  sessionsByTicket.delete(session.ticket);
  retireCode(session, 'used');
  const name = sanitizeDeviceName(input.name) ?? defaultDeviceName(input.userAgent);
  // A computer that connects again keeps its row; its earlier sign-in is replaced.
  const known = input.computerId ? findComputerDevice(input.computerId) : null;
  const device = known ?? createDevice({
    name,
    kind: input.computerId ? 'computer' : guessDeviceKind(input.userAgent),
    ...(input.computerId ? { computerId: input.computerId } : {}),
  }).device;
  const issued = addCredential(device.id, {
    label: input.computerId ? 'computer' : input.installed === true ? 'home-screen' : 'browser',
    origin: input.origin,
  });
  for (const credential of known?.credentials ?? []) revokeCredential(device.id, credential.id);
  session.claimed = { deviceId: device.id, deviceName: device.name, at: now };
  return { token: issued.token, credentialId: issued.credential.id, device: issued.device };
}

/** Reset memory-only state (tests only). */
export function resetPairingState() {
  sessions.clear();
  sessionsByTicket.clear();
  sessionsByCode.clear();
  attempts.clear();
  pairingWindowUntil = 0;
  codeGuard.failures = 0;
  codeGuard.nextAttemptAt = 0;
  codeGuard.burns = [];
  codeGuard.lockedUntil = 0;
}
