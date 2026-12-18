import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareBetaVersion } from '../../scripts/prepare-beta-release.mjs';
import { validateReleaseVersion } from '../../scripts/prepare-version-release.mjs';
import { verifyReleaseAssets } from '../../scripts/verify-release-assets.mjs';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parse } from 'yaml';

test('stable and beta releases use the supported pinned ARM64 macOS runner', () => {
  for (const workflow of ['version-release', 'beta-release']) {
    const source = fs.readFileSync(new URL(`../../.github/workflows/${workflow}.yml`, import.meta.url), 'utf8');
    const config = parse(source);
    const job = config.jobs.package;
    const mac = job.strategy.matrix.include.filter(entry => entry.name === 'macOS');
    assert.equal(mac.length, 1, workflow);
    assert.equal(mac[0].os, 'macos-15', workflow);
    assert.equal(mac[0].command, 'npm run package:mac', workflow);
    assert.equal(job['runs-on'], '${{ matrix.os }}', workflow);
  }
});

test('beta releases queue main pushes without a nightly schedule', () => {
  const workflows = new URL('../../.github/workflows/', import.meta.url);
  assert.equal(fs.existsSync(new URL('beta-nightly-release.yml', workflows)), false);
  const config = parse(fs.readFileSync(new URL('beta-release.yml', workflows), 'utf8'));
  assert.deepEqual(config.on, { push: { branches: ['main'] }, workflow_dispatch: null });
  assert.equal(config.jobs.prepare.if, "github.ref == 'refs/heads/main' && github.event.deleted != true");
  assert.equal(config.concurrency.queue, 'max');
  assert.notEqual(config.concurrency['cancel-in-progress'], true);
  const stable = parse(fs.readFileSync(new URL('version-release.yml', workflows), 'utf8'));
  assert.deepEqual(Object.keys(stable.on), ['workflow_dispatch']);
});

test('beta releases pin every build and publication to the push SHA', () => {
  const source = fs.readFileSync(new URL('../../.github/workflows/beta-release.yml', import.meta.url), 'utf8');
  const { jobs, permissions } = parse(source);
  const checkout = job => job.steps.find(step => step.uses?.startsWith('actions/checkout@'));
  assert.equal(checkout(jobs.prepare).with.ref, '${{ github.sha }}');
  assert.equal(jobs.prepare.outputs.sha, '${{ steps.version.outputs.sha }}');
  const versionStep = jobs.prepare.steps.find(step => step.id === 'version');
  assert.equal(versionStep.run, 'node scripts/prepare-beta-release.mjs');
  assert.equal(versionStep.env.RUN_ID, '${{ github.run_id }}');
  assert.equal(versionStep.env.RUN_ATTEMPT, '${{ github.run_attempt }}');
  for (const name of ['sandbox-helper', 'package', 'publish']) {
    assert.ok(jobs[name].needs.includes('prepare'), name);
    assert.equal(checkout(jobs[name]).with.ref, '${{ needs.prepare.outputs.sha }}', name);
  }
  assert.ok(jobs.package.needs.includes('sandbox-helper'));
  assert.ok(jobs.publish.needs.includes('prepare'));
  assert.ok(jobs.publish.needs.includes('package'));
  assert.equal(jobs.publish.env.SHA, '${{ needs.prepare.outputs.sha }}');
  assert.equal(permissions.contents, 'read');
  assert.equal(jobs.publish.permissions.contents, 'write');
  const draft = jobs.publish.steps.findIndex(step => step.name === 'Create draft prerelease');
  assert.match(jobs.publish.steps[draft].run, /--target "\$SHA".*--draft --prerelease --latest=false/);
  const verify = jobs.publish.steps.findIndex(step => step.run?.includes('verify-release-assets.mjs'));
  const upload = jobs.publish.steps.findIndex(step => step.run?.includes('gh release upload'));
  const publish = jobs.publish.steps.findIndex(step => step.name === 'Publish prerelease');
  assert.ok(verify >= 0 && verify < draft && draft < upload && upload < publish);
  assert.match(jobs.publish.steps[publish].run, /--draft=false --prerelease --latest=false/);
});

const betaRun = {
  date: new Date('2026-12-09T23:00:00Z'),
  runId: '20541765432',
  runAttempt: '1',
};

test('beta versions advance past the highest stable tag or use a newer package core', () => {
  const tags = ['v0.2.9', 'v0.2.10', 'v9.0.0-beta.20261209.123.1', 'v90.0.0+other'];
  assert.equal(prepareBetaVersion('0.2.9', tags, betaRun).version, '0.2.11-beta.20261209.20541765432.1');
  assert.equal(prepareBetaVersion('0.3.0-beta.1', tags, betaRun).version, '0.3.0-beta.20261209.20541765432.1');
  assert.equal(prepareBetaVersion('0.2.3', [], betaRun).version, '0.2.3-beta.20261209.20541765432.1');
});

test('beta version tags distinguish same-day pushes and reruns from old nightly tags', () => {
  const version = (run) => prepareBetaVersion('0.2.3', ['v0.2.3'], { ...betaRun, ...run });
  assert.deepEqual(version({}), {
    version: '0.2.4-beta.20261209.20541765432.1', tag: 'v0.2.4-beta.20261209.20541765432.1',
  });
  assert.notEqual(version({ runId: '20541765433' }).tag, version({}).tag);
  assert.equal(version({ runAttempt: '2' }).tag, 'v0.2.4-beta.20261209.20541765432.2');
  assert.throws(() => version({ runId: '1\nversion=oops' }), /positive GitHub/);
});

test('stable release accepts an optional v prefix and ignores beta tags', () => {
  assert.deepEqual(validateReleaseVersion('v0.1.7', ['v0.1.6', 'v0.1.7-beta.20261001.1.1']), {
    version: '0.1.7', tag: 'v0.1.7',
  });
  assert.equal(validateReleaseVersion('1.0.0', []).version, '1.0.0');
});

test('stable release rejects malformed versions and shell input', () => {
  for (const value of ['', '1.2', '01.2.3', '1.2.3-beta.1', '1.2.3+build', '1.2.3\n', '$(whoami)', undefined]) {
    assert.throws(() => validateReleaseVersion(value, []), /Enter a stable version/);
  }
});

test('stable release rejects duplicates and downgrades across all existing tags', () => {
  for (const value of ['0.1.6', '0.1.5', '0.9.0', '1.0.0']) {
    assert.throws(() => validateReleaseVersion(value, ['v0.1.6', 'v1.0.0']), /must be newer/);
  }
  assert.equal(validateReleaseVersion('0.10.0', ['v0.9.9']).version, '0.10.0');
  assert.equal(validateReleaseVersion('1.0.0', ['v0.99.99']).version, '1.0.0');
});

function releaseFixture(t, version = '0.1.7') {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'minnow-release-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const bytes = Buffer.from('installer fixture');
  const hash = createHash('sha512').update(bytes).digest('base64');
  for (const [feed, extensions] of [
    ['latest.yml', ['exe']], ['latest-linux.yml', ['AppImage']], ['latest-mac.yml', ['dmg', 'zip']],
  ]) {
    let yaml = `version: ${version}\nfiles:\n`;
    for (const extension of extensions) {
      const name = `Minnow-${version}.${extension}`;
      fs.writeFileSync(path.join(directory, name), bytes);
      yaml += `  - url: ${name}\n    sha512: ${hash}\n    size: ${bytes.length}\n`;
    }
    fs.writeFileSync(path.join(directory, feed), yaml);
  }
  return directory;
}

test('release verifies every platform feed and installer checksum', async (t) => {
  await verifyReleaseAssets(releaseFixture(t), '0.1.7');
  const { version } = prepareBetaVersion('0.1.7', ['v0.1.7'], betaRun);
  await verifyReleaseAssets(releaseFixture(t, version), version);
});

test('release blocks missing feeds, installers, and incorrect versions', async (t) => {
  const directory = releaseFixture(t);
  await assert.rejects(verifyReleaseAssets(directory, '0.1.8'), /expected version/);
  fs.unlinkSync(path.join(directory, 'Minnow-0.1.7.zip'));
  await assert.rejects(verifyReleaseAssets(directory, '0.1.7'), /installer missing/);
  fs.unlinkSync(path.join(directory, 'latest.yml'));
  await assert.rejects(verifyReleaseAssets(directory, '0.1.7'), /ENOENT/);
});

test('release blocks corrupt installers even when the file size is unchanged', async (t) => {
  const directory = releaseFixture(t);
  fs.writeFileSync(path.join(directory, 'Minnow-0.1.7.exe'), 'Installer fixture');
  await assert.rejects(verifyReleaseAssets(directory, '0.1.7'), /SHA-512 mismatch/);
});

test('release blocks empty update feeds', async (t) => {
  const directory = releaseFixture(t);
  fs.writeFileSync(path.join(directory, 'latest.yml'), 'version: 0.1.7\nfiles: []\n');
  await assert.rejects(verifyReleaseAssets(directory, '0.1.7'), /no update files/);
});
