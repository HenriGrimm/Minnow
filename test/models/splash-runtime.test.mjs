import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';

const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'minnow-splash-runtime-'));
const previousHome = process.env.MINNOW_HOME;
process.env.MINNOW_HOME = home;
const runtime = await import('../../server/models/splash/runtime.js');
const { withModelArtifactAccess } = await import('../../server/models/artifact-access.js');
const release = await import('../../server/models/splash/release.js');

const OPTIONS = ['--sampling-default', '--default-reasoning-effort', '--host', '--no-webui', '--max-context', '--max-memory', '--kv-format', '--weights', '--activations', '--verify-rows',
  '--max-concurrent-requests', '--max-cache-disk', '--disable-ane', '--idle-release', '--served-model-name', '--announce-served-name', '--shutdown-timeout', '--expert-memory'];
const M5 = { platform: 'darwin', arch: 'arm64', macos: '26.4', brand: 'Apple M5 Max' };
const sha = (text) => crypto.createHash('sha256').update(text).digest('hex');

let contract;
let device;
let requests;
function fake(changes = {}) {
  requests = [];
  contract = (version) => ({ version, commit: null, options: OPTIONS, families: { Glimmer: {} } });
  device = { supported: true };
  const files = {};
  runtime.setSplashRuntimeOverridesForTests({
    host: M5,
    resolveRelease: async (version) => {
      const body = `archive ${version}`;
      files[`https://x/${version}`] = body;
      return { version, asset: `splash-${version}.tar.gz`, url: `https://x/${version}`, sizeBytes: body.length, sha256: sha(body), commit: null };
    },
    fetch: async (url, init) => {
      requests.push({ url, range: init.headers.Range });
      const body = Buffer.from(files[url]);
      const from = Number(/bytes=(\d+)-/.exec(init.headers.Range ?? '')?.[1] ?? 0);
      return new Response(body.subarray(from), { status: from ? 206 : 200 });
    },
    extract: async (archive, dir) => {
      const root = path.join(dir, 'splash');
      for (const tree of ['engine', 'install', 'server', 'python/bin']) {
        await fsp.mkdir(path.join(root, tree), { recursive: true });
        await fsp.writeFile(path.join(root, tree, 'file'), tree);
      }
      for (const name of ['LICENSE', 'THIRD_PARTY_NOTICES']) await fsp.writeFile(path.join(root, name), `${name} text`);
    },
    ask: async (request, { root }) => {
      assert.ok(root.includes('.install-'), 'a release is checked before it is activated');
      return request.op === 'device' ? device : contract(installingVersion);
    },
    ...changes,
  });
}
let installingVersion;
const install = (version, opts = {}) => { installingVersion = version; return runtime.installSplash({ version, ...opts }); };

before(() => fsp.mkdir(home, { recursive: true }));
beforeEach(() => fake());
afterEach(async () => { await fsp.rm(runtime.getSplashRoot(), { recursive: true, force: true }); });
after(async () => {
  runtime.setSplashRuntimeOverridesForTests();
  if (previousHome === undefined) delete process.env.MINNOW_HOME; else process.env.MINNOW_HOME = previousHome;
  await fsp.rm(home, { recursive: true, force: true });
});

describe('host support', () => {
  const evaluate = (changes) => runtime.evaluateSplashHost({ ...M5, ...changes });
  test('takes M3 and newer on macOS 26.4 and later', () => {
    assert.equal(evaluate({}).supported, true);
    assert.equal(evaluate({ brand: 'Apple M3' }).supported, true);
    assert.equal(evaluate({ macos: '27.0' }).supported, true);
  });
  test('turns down M1, M2, Intel, older macOS, Windows and Linux with a reason', () => {
    for (const changes of [{ brand: 'Apple M1' }, { brand: 'Apple M2 Ultra' }, { arch: 'x64', brand: 'Intel Core i9' }, { macos: '26.3.1' }, { macos: '15.7' }, { platform: 'win32' }, { platform: 'linux' }]) {
      const out = evaluate(changes);
      assert.equal(out.supported, false, JSON.stringify(changes));
      assert.ok(out.reason);
    }
  });
});

describe('install', () => {
  test('downloads, verifies, checks and activates', async () => {
    const status = await install('1.9.1');
    assert.equal(status.installed, true);
    assert.equal(status.version, '1.9.1');
    assert.equal((await runtime.requireActiveSplash()).contract.version, '1.9.1');
    assert.deepEqual(await fsp.readdir(path.join(runtime.getSplashRoot())).then((names) => names.filter((name) => name.startsWith('.install-') || name === 'downloads')), []);
    assert.match((await runtime.readSplashNotices()).notices, /THIRD_PARTY_NOTICES/);
  });

  test('concurrent installs share one download', async () => {
    const [a, b] = await Promise.all([install('1.9.1'), runtime.installSplash()]);
    assert.equal(a.version, b.version);
    assert.equal(requests.length, 1);
  });

  test('refuses an archive that does not match its digest, and keeps nothing', async () => {
    fake({ resolveRelease: async (version) => ({ version, asset: 'a.tar.gz', url: 'https://x/bad', sizeBytes: 3, sha256: sha('good') }), fetch: async () => new Response('bad') });
    await assert.rejects(install('1.9.1'), /checksum/);
    assert.equal((await runtime.getSplashStatus()).installed, false);
    assert.equal(runtime.getSplashInstallJob().phase, 'failed');
  });

  test('resumes a partial download', async () => {
    const downloads = path.join(runtime.getSplashRoot(), 'downloads');
    await fsp.mkdir(downloads, { recursive: true });
    await fsp.writeFile(path.join(downloads, 'splash-1.9.1.tar.gz.partial'), 'arch');
    await install('1.9.1');
    assert.equal(requests[0].range, 'bytes=4-');
  });

  test('a Mac the engine itself turns down gets nothing activated', async () => {
    device = { supported: false, reason: 'needs Metal 4' };
    await assert.rejects(install('1.9.1'), /Metal 4/);
    assert.equal((await runtime.getSplashStatus()).version, null);
  });
});

describe('update, rollback, repair, uninstall', () => {
  test('an update keeps the version it replaced, and going back needs no download', async () => {
    await install('1.9.1');
    const updated = await install('1.9.2');
    assert.deepEqual([updated.version, updated.previousVersion], ['1.9.2', '1.9.1']);
    const count = requests.length;
    const back = await runtime.rollbackSplash();
    assert.deepEqual([back.version, back.previousVersion, back.installed], ['1.9.1', '1.9.2', true]);
    assert.equal(requests.length, count);
  });

  test('an update that fails its contract check leaves the installed version in use', async () => {
    await install('1.9.1');
    contract = (version) => ({ version, options: OPTIONS.filter((flag) => flag !== '--kv-format'), families: { Glimmer: {} } });
    await assert.rejects(install('1.9.2'), /--kv-format/);
    const status = await runtime.getSplashStatus();
    assert.deepEqual([status.version, status.installed], ['1.9.1', true]);
  });

  test('older versions are removed, two are kept', async () => {
    for (const version of ['1.9.1', '1.9.2', '1.9.3']) await install(version);
    const kept = (await fsp.readdir(path.join(runtime.getSplashRoot(), 'versions'))).filter((name) => !name.endsWith('.json'));
    assert.deepEqual(kept.sort(), ['1.9.2', '1.9.3']);
  });

  test('damage is reported, blocks a load, and repair reinstalls the same version', async () => {
    await install('1.9.1');
    await fsp.rm(path.join(runtime.getSplashRoot(), 'versions', '1.9.1', 'engine', 'file'));
    const status = await runtime.getSplashStatus();
    assert.deepEqual([status.installed, status.damaged, status.version], [false, true, '1.9.1']);
    await assert.rejects(runtime.requireActiveSplash(), /Repair/);
    installingVersion = '1.9.1';
    assert.equal((await runtime.installSplash({ reinstall: true })).installed, true);
  });

  test('uninstall removes the runtime, and waits for a load that uses it', async () => {
    await install('1.9.1');
    await withModelArtifactAccess([runtime.getSplashRoot()], false, async () => {
      await assert.rejects(runtime.uninstallSplash(), /busy/);
    });
    assert.equal((await runtime.uninstallSplash()).installed, false);
    await assert.rejects(fsp.stat(runtime.getSplashRoot()));
  });

  test('there is nothing to go back to after a first install', async () => {
    await install('1.9.1');
    await assert.rejects(runtime.rollbackSplash(), /no earlier/);
  });
});

describe('releases', () => {
  test('an unpinned version needs two agreeing checksums', async () => {
    const digest = 'a'.repeat(64);
    const answer = (sum) => async (url) => (url.endsWith('.sha256')
      ? new Response(`${sum}  file`)
      : Response.json({ assets: [{ name: release.splashAssetName('1.9.2'), size: 5, digest: `sha256:${digest}` }] }));
    assert.equal((await release.resolveSplashRelease('1.9.2', answer(digest))).sha256, digest);
    await assert.rejects(release.resolveSplashRelease('1.9.2', answer('b'.repeat(64))), /do not agree/);
  });

  test('the pinned version needs no lookup', async () => {
    const pinned = await release.resolveSplashRelease(release.SPLASH_PIN.version, () => assert.fail('no request expected'));
    assert.equal(pinned.sha256, release.SPLASH_PIN.sha256);
  });

  test('only a newer version of the same major is an upgrade', () => {
    assert.equal(release.isCompatibleSplashUpgrade('1.9.1', '1.10.0'), true);
    assert.equal(release.isCompatibleSplashUpgrade('1.9.1', '2.0.0'), false);
    assert.equal(release.isCompatibleSplashUpgrade('1.9.1', '1.9.0'), false);
  });

  test('the newest published release with an archive for this Mac wins', async () => {
    const row = (tag_name, extra = {}) => ({ tag_name, assets: [{ name: release.splashAssetName(tag_name) }], ...extra });
    const latest = await release.fetchLatestSplashVersion(async () => Response.json([row('1.9.2'), row('1.10.0'), row('1.11.0', { prerelease: true }), { tag_name: '1.12.0', assets: [] }]));
    assert.equal(latest, '1.10.0');
  });
});
