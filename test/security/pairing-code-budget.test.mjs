/**
 * Typed pairing codes share one guess budget whatever the source address, so a
 * home-network attacker rotating addresses (IPv6 gives one machine 2^64 of
 * them) cannot brute-force the six digits. QR tickets are unaffected.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';
import { resetMinnowHomeCache } from '../../server/config/home.js';
import { authenticateDeviceToken, resetDeviceStoreCache } from '../../server/auth/device-store.js';
import {
  claimConnectSession,
  createConnectSession,
  getConnectSession,
  PairingError,
  resetPairingState,
} from '../../server/auth/pairing.js';

const MINUTE = 60 * 1000;
let homeDir;
let previousHome;

function reset() {
  resetMinnowHomeCache();
  resetPairingState();
  resetDeviceStoreCache();
}

/** Each guess from its own IPv6 address, as an attacker rotating SLAAC addresses would. */
function v6(n) {
  return `fe80::${n.toString(16)}`;
}

/** A wrong code that cannot collide with the live one. */
function wrongCode(code, n) {
  const value = (Number(code) + 1 + n) % 1_000_000;
  return String(value).padStart(6, '0');
}

function isPairingError(code, status) {
  return (err) => err instanceof PairingError && (!code || err.code === code) && (!status || err.statusCode === status);
}

describe('pairing code guess budget', () => {
  beforeEach(() => {
    previousHome = process.env.MINNOW_HOME;
    homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'minnow-pairing-budget-'));
    process.env.MINNOW_HOME = homeDir;
    reset();
  });

  afterEach(() => {
    reset();
    if (previousHome === undefined) delete process.env.MINNOW_HOME;
    else process.env.MINNOW_HOME = previousHome;
    fs.rmSync(homeDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  test('ten wrong codes from ten addresses burn the live code; its QR ticket still works', () => {
    let now = 1_000_000;
    const clock = () => now;
    const session = createConnectSession({ now: clock });
    for (let i = 0; i < 10; i += 1) {
      assert.throws(
        () => claimConnectSession({ code: wrongCode(session.code, i), ingress: 'lan', source: v6(i) }, { now: clock }),
        isPairingError('invalid_ticket', 401),
      );
      now += 31_000; // past any backoff
    }
    assert.throws(
      () => claimConnectSession({ code: session.code, ingress: 'lan', source: v6(99) }, { now: clock }),
      isPairingError('invalid_ticket', 401),
    );
    assert.equal(getConnectSession(session.id, { now: clock }).codeStatus, 'burned');
    const claimed = claimConnectSession({ ticket: session.ticket, ingress: 'lan', source: v6(100) }, { now: clock });
    assert.ok(authenticateDeviceToken(claimed.token));
  });

  test('a wrong code backs off every source, not just the one that guessed', () => {
    const now = 2_000_000;
    const session = createConnectSession({ now: () => now });
    assert.throws(
      () => claimConnectSession({ code: wrongCode(session.code, 0), ingress: 'lan', source: v6(1) }, { now: () => now }),
      isPairingError('invalid_ticket', 401),
    );
    assert.throws(
      () => claimConnectSession({ code: wrongCode(session.code, 1), ingress: 'lan', source: v6(2) }, { now: () => now + 10 }),
      (err) => isPairingError('pairing_throttled', 429)(err) && err.retryAfterMs > 0,
    );
    // The right code from the owner's phone goes through once the backoff passes.
    const claimed = claimConnectSession({ code: session.code, ingress: 'lan', source: '192.168.1.40' }, { now: () => now + 1_000 });
    assert.ok(authenticateDeviceToken(claimed.token));
  });

  test('two burns within an hour lock code entry for fifteen minutes', () => {
    let now = 3_000_000;
    const clock = () => now;
    let n = 0;
    for (let round = 0; round < 2; round += 1) {
      const session = createConnectSession({ now: clock });
      for (let i = 0; i < 10; i += 1) {
        assert.throws(() => claimConnectSession({ code: wrongCode(session.code, i), ingress: 'lan', source: v6(n++) }, { now: clock }));
        now += 31_000;
      }
    }
    const fresh = createConnectSession({ now: clock });
    assert.throws(
      () => claimConnectSession({ code: fresh.code, ingress: 'lan', source: v6(n++) }, { now: clock }),
      isPairingError('code_entry_locked', 429),
    );
    assert.equal(getConnectSession(fresh.id, { now: clock }).codeEntryLocked, true);
    // QR tickets keep working through the lockout.
    assert.ok(claimConnectSession({ ticket: fresh.ticket, ingress: 'lan', source: v6(n++) }, { now: clock }).token);
    now += 15 * MINUTE;
    const after = createConnectSession({ now: clock });
    const claimed = claimConnectSession({ code: after.code, ingress: 'lan', source: v6(n++) }, { now: clock });
    assert.ok(authenticateDeviceToken(claimed.token));
  });

  test('a code lives five minutes while its QR ticket lives ten', () => {
    const start = 4_000_000;
    const first = createConnectSession({ now: () => start });
    assert.throws(
      () => claimConnectSession({ code: first.code, ingress: 'lan', source: '192.168.1.41' }, { now: () => start + 6 * MINUTE }),
      isPairingError('invalid_ticket', 401),
    );
    assert.equal(getConnectSession(first.id, { now: () => start + 6 * MINUTE + 31_000 }).codeStatus, 'expired');
    const claimed = claimConnectSession({ ticket: first.ticket, ingress: 'lan', source: '192.168.1.42' }, { now: () => start + 6 * MINUTE + 31_000 });
    assert.ok(authenticateDeviceToken(claimed.token));
  });

  test('only the newest session has a live code', () => {
    const now = () => 5_000_000;
    const older = createConnectSession({ now });
    const newer = createConnectSession({ now });
    assert.throws(
      () => claimConnectSession({ code: older.code, ingress: 'lan', source: '192.168.1.43' }, { now }),
      isPairingError('invalid_ticket', 401),
    );
    assert.equal(getConnectSession(older.id, { now }).codeStatus, 'replaced');
    assert.ok(claimConnectSession({ ticket: older.ticket, ingress: 'lan', source: '192.168.1.44' }, { now }).token);
    assert.ok(claimConnectSession({ code: newer.code, ingress: 'lan', source: '192.168.1.45' }, { now: () => 5_001_000 }).token);
  });
});
