/**
 * The host session token reaches a page only when the request already holds
 * it (the desktop shell's own navigations), when a browser tab trades a
 * single-use launch ticket, or with the source-checkout dev opt-in. A plain
 * loopback GET (any local process, an agent's curl) never gets it.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';

const previousHome = process.env.MINNOW_HOME;
const previousDevFlag = process.env.MINNOW_DEV_TOKEN_IN_HTML;
const scratchHome = fs.mkdtempSync(path.join(os.tmpdir(), 'minnow-host-launch-'));
process.env.MINNOW_HOME = scratchHome;
delete process.env.MINNOW_DEV_TOKEN_IN_HTML;

const { resetMinnowHomeCache } = await import('../../server/config/home.js');
const { getSessionToken, resetSessionTokenCache } = await import('../../server/runtime/session-token.js');
const { addRequestAuthToHtml } = await import('../../server/runtime/spa-auth-html.js');
const { getAppRoot, setAppRoot } = await import('../../server/workspace/root.js');
const { createAuthRoutesMiddleware } = await import('../../server/auth/routes.js');
const { isPairingBootstrapRoute } = await import('../../server/runtime/auth-middleware.js');
const hostLaunch = await import('../../server/runtime/host-launch.js');

const HTML = '<html><head></head><body></body></html>';
const appRoot = getAppRoot();
let warn;

before(() => {
  resetMinnowHomeCache();
  resetSessionTokenCache();
  warn = console.warn;
  console.warn = () => {};
});

after(() => {
  console.warn = warn;
  resetSessionTokenCache();
  if (previousHome === undefined) delete process.env.MINNOW_HOME;
  else process.env.MINNOW_HOME = previousHome;
  if (previousDevFlag === undefined) delete process.env.MINNOW_DEV_TOKEN_IN_HTML;
  else process.env.MINNOW_DEV_TOKEN_IN_HTML = previousDevFlag;
  resetMinnowHomeCache();
  fs.rmSync(scratchHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

beforeEach(() => hostLaunch.resetHostLaunchForTests());
afterEach(() => {
  delete process.env.MINNOW_DEV_TOKEN_IN_HTML;
  setAppRoot(appRoot);
});

function navigation(headers = {}, remoteAddress = '127.0.0.1') {
  return { headers: { host: '127.0.0.1:9473', ...headers }, socket: { remoteAddress } };
}

describe('page loads', () => {
  test('only a loopback navigation that already holds the token gets it in the page', () => {
    assert.equal(addRequestAuthToHtml(HTML, navigation()), HTML);
    assert.equal(addRequestAuthToHtml(HTML, navigation({ 'x-minnow-token': 'f'.repeat(64) })), HTML);
    const out = addRequestAuthToHtml(HTML, navigation({ 'x-minnow-token': getSessionToken() }));
    assert.ok(out.includes(JSON.stringify(getSessionToken())));
  });

  test('MINNOW_DEV_TOKEN_IN_HTML=1 restores loopback injection in a source checkout only', () => {
    process.env.MINNOW_DEV_TOKEN_IN_HTML = '1';
    assert.match(addRequestAuthToHtml(HTML, navigation()), /__MINNOW_SESSION_TOKEN__/);
    assert.equal(addRequestAuthToHtml(HTML, navigation({}, '192.168.1.20')), HTML);
    setAppRoot(appRoot, { packaged: true });
    assert.equal(addRequestAuthToHtml(HTML, navigation()), HTML);
    setAppRoot(path.join(scratchHome, 'resources', 'app.asar'));
    assert.equal(addRequestAuthToHtml(HTML, navigation()), HTML);
  });
});

describe('browser launch tickets', () => {
  test('the launch file is private, under the Minnow home, and carries a single-use ticket', () => {
    const href = hostLaunch.writeHostLaunchFile('http://localhost:19488/');
    const file = fileURLToPath(href);
    assert.equal(path.relative(scratchHome, file), path.join('run', 'launch.html'));
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    const ticket = /#launch=([A-Za-z0-9_-]{43})/.exec(fs.readFileSync(file, 'utf8'))?.[1];
    assert.ok(ticket);
    assert.equal(hostLaunch.consumeHostLaunchTicket(ticket), true);
    assert.equal(fs.existsSync(file), false, 'used launch file is removed');
    assert.equal(hostLaunch.consumeHostLaunchTicket(ticket), false, 'single use');
  });

  test('tickets expire', () => {
    const now = Date.now();
    const ticket = hostLaunch.createHostLaunchTicket(now);
    assert.equal(hostLaunch.consumeHostLaunchTicket(ticket, now + hostLaunch.HOST_LAUNCH_TICKET_TTL_MS + 1), false);
  });

  async function trade(ticket, { remoteAddress = '127.0.0.1', origin = 'http://127.0.0.1:9473', url = '/api/auth/host-launch', auth } = {}) {
    const body = JSON.stringify({ ticket });
    const req = {
      method: 'POST', url, minnowAuth: auth,
      headers: { host: '127.0.0.1:9473', 'content-type': 'application/json', ...(origin ? { origin } : {}) },
      socket: { remoteAddress },
      async *[Symbol.asyncIterator]() { yield body; },
    };
    const res = {
      statusCode: 0, headers: {}, body: '',
      setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
      end(chunk) { this.body = chunk ?? ''; },
    };
    await createAuthRoutesMiddleware()(req, res, () => { throw new Error('unexpected next'); });
    return { status: res.statusCode, json: res.body ? JSON.parse(res.body) : null };
  }

  test('a desktop tab trades a live ticket for the token once', async () => {
    assert.equal(isPairingBootstrapRoute('POST', '/api/auth/host-launch'), true);
    const ticket = hostLaunch.createHostLaunchTicket();
    const first = await trade(ticket);
    assert.equal(first.status, 200);
    assert.equal(first.json.token, getSessionToken());
    assert.equal((await trade(ticket)).status, 401);
    assert.equal((await trade('x'.repeat(43))).status, 401);
  });

  test('phones and other origins cannot trade a ticket', async () => {
    const ticket = hostLaunch.createHostLaunchTicket();
    assert.equal((await trade(ticket, { remoteAddress: '192.168.1.20' })).status, 404);
    assert.equal((await trade(ticket, { origin: 'http://evil.example' })).status, 404);
    // The refused attempts did not use the ticket up.
    assert.equal((await trade(ticket)).status, 200);
  });

  test('only the host can ask for a new launch file (the dev launcher fallback)', async () => {
    assert.equal((await trade(undefined, { url: '/api/auth/host-launch/file' })).status, 403);
    const made = await trade(undefined, { url: '/api/auth/host-launch/file', auth: { kind: 'host' } });
    assert.equal(made.status, 200);
    const ticket = /#launch=([A-Za-z0-9_-]{43})/.exec(fs.readFileSync(fileURLToPath(made.json.url), 'utf8'))?.[1];
    assert.equal((await trade(ticket)).status, 200);
  });
});
