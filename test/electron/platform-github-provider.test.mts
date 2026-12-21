import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HttpError } from 'builder-util-runtime';
import type { CancellationToken } from 'builder-util-runtime';
import { PlatformGitHubProvider } from '../../electron/platform-github-provider.ts';
import { defaultUpdaterChannel } from '../../electron/updater-core.ts';

const tags = ['v0.2.1-beta.20261113.1', 'v0.2.1-beta.20261112.1'];
const atom = `<feed>${tags.map(tag => `<entry><title>${tag}</title><link href="https://github.com/henrigrimm/minnow/releases/tag/${tag}"/><content>Notes</content></entry>`).join('')}</feed>`;
function fixture(platform: 'darwin' | 'linux' | 'win32', allowPrerelease = true, error?: Error | string, extra?: {
  checkTimeoutMs?: number;
  hang?: boolean;
  seenTokens?: CancellationToken[];
}) {
  const requests: string[] = [];
  const updater = { allowPrerelease, currentVersion: '0.2.0', channel: null, fullChangelog: false };
  const executor = { async request(options: { path: string }, token?: CancellationToken) {
    const url = options.path;
    requests.push(url);
    if (token) extra?.seenTokens?.push(token);
    // A stalled connection never settles on its own; an executor that honors the
    // token (like the real one) still rejects when it is cancelled.
    if (extra?.hang) {
      if (!token) return new Promise<string>(() => {});
      return token.createPromise<string>((_resolve, reject, onCancel) => {
        onCancel(() => reject(new Error('cancelled')));
      });
    }
    if (url.includes('releases.atom')) return atom;
    if (url.endsWith('/latest')) return JSON.stringify({ tag_name: tags[0] });
    if (typeof error === 'string') return error;
    if (error) throw error;
    if (url.includes(tags[0]) && platform !== 'win32') throw new HttpError(404, 'Not found');
    return `version: 0.2.1-beta.20261112.1\nfiles:\n  - url: Minnow-arm64.zip\n    sha512: ZmFrZQ==\n    size: 10\n`;
  } };
  const provider = new PlatformGitHubProvider({ provider: 'custom', owner: 'henrigrimm', repo: 'minnow', ...extra }, updater as any,
    { platform, executor: executor as any, isUseMultipleRangeRequest: true });
  return { provider, requests };
}

test('macOS and Linux beta checks skip a Windows-only release using the installed GitHub provider', async () => {
  for (const platform of ['darwin', 'linux'] as const) {
    const h = fixture(platform);
    const info = await h.provider.getLatestVersion();
    assert.equal(info.tag, tags[1]);
    assert.equal(h.requests.filter(url => url.includes('releases.atom')).length, 1);
    // electron-updater names Linux manifests by the host's arch (beta-linux-arm64.yml on an arm64 Mac).
    const linux = process.arch === 'x64' ? 'beta-linux.yml' : `beta-linux-${process.arch}.yml`;
    assert.ok(h.requests.some(url => url.includes(platform === 'darwin' ? 'beta-mac.yml' : linux)));
    assert.equal(h.provider.resolveFiles(info)[0].url.pathname.includes(tags[1]), true);
    await h.provider.getLatestVersion();
    assert.equal(h.requests.filter(url => url.includes('releases.atom')).length, 2, 'new checks refresh selection');
  }
});

test('Windows keeps the newest release and stable checks never fall back', async () => {
  assert.equal((await fixture('win32').provider.getLatestVersion()).tag, tags[0]);
  await assert.rejects(fixture('darwin', false).provider.getLatestVersion(), { code: 'ERR_UPDATER_CHANNEL_FILE_NOT_FOUND' });
});

test('network and invalid manifests remain errors rather than silently selecting older releases', async () => {
  const offline = new Error('offline');
  await assert.rejects(fixture('darwin', true, offline).provider.getLatestVersion(), error => error === offline);
  await assert.rejects(fixture('darwin', true, 'files: [').provider.getLatestVersion(), { code: 'ERR_UPDATER_INVALID_UPDATE_INFO' });
  const missing = fixture('darwin', true, new HttpError(404, 'Not found'));
  await assert.rejects(missing.provider.getLatestVersion());
  assert.ok(missing.requests.length < 10, 'exhausted platform releases stop without repeated requests');
});

test('fresh beta installs follow beta while stable installs retain stable defaults', () => {
  assert.equal(defaultUpdaterChannel('0.2.1-beta.20261113.1'), 'beta');
  assert.equal(defaultUpdaterChannel('0.2.1'), 'stable');
});

// MIN-1135: Electron's net stack never applies the executor's idle timeout, so a
// stalled check-phase request used to leave the updater in "checking" forever.
test('a stalled check request times out with a reportable error and cancels the request', async () => {
  const seenTokens: CancellationToken[] = [];
  const h = fixture('win32', false, undefined, { checkTimeoutMs: 25, hang: true, seenTokens });
  await assert.rejects(h.provider.getLatestVersion(), (error: { code?: string; message?: string }) => {
    assert.equal(error.code, 'ERR_UPDATER_CHECK_TIMEOUT');
    assert.match(error.message ?? '', /timed out/i);
    return true;
  });
  assert.ok(seenTokens.length >= 1, 'the executor received a scoped cancellation token');
  assert.equal(seenTokens[0].cancelled, true, 'the timeout cancelled the underlying request');
});

test('a configured check timeout does not affect requests that settle in time', async () => {
  const h = fixture('win32', false, undefined, { checkTimeoutMs: 5_000 });
  assert.equal((await h.provider.getLatestVersion()).tag, tags[0]);
});

test('caller cancellation still propagates through the scoped token', async () => {
  const seenTokens: CancellationToken[] = [];
  const h = fixture('win32', false, undefined, { checkTimeoutMs: 5_000, hang: true, seenTokens });
  const pending = h.provider.getLatestVersion();
  // Wait until the executor has been called, then cancel as the caller would.
  for (let i = 0; i < 100 && seenTokens.length === 0; i++) await new Promise(resolve => setTimeout(resolve, 5));
  assert.ok(seenTokens.length >= 1);
  seenTokens[0].cancel();
  await assert.rejects(pending);
});
