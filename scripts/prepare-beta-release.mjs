#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const stableVersion = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?![\s\S])/;
const positiveInteger = /^[1-9]\d*(?![\s\S])/;

function compareCore(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
  }
  return 0;
}

export function prepareBetaVersion(packageVersion, tags, { date, runId, runAttempt }) {
  const core = packageVersion.split(/[+-]/, 1)[0];
  if (!stableVersion.test(core)) throw new Error('Expected a package version with a SemVer core.');
  if (!positiveInteger.test(runId) || !positiveInteger.test(runAttempt)) {
    throw new Error('Expected positive GitHub run ID and attempt numbers.');
  }

  let latest;
  for (const tag of tags) {
    if (!tag.startsWith('v') || !stableVersion.test(tag.slice(1))) continue;
    const parts = tag.slice(1).split('.').map(BigInt);
    if (!latest || compareCore(parts, latest) > 0) latest = parts;
  }

  const next = latest && compareCore(core.split('.').map(BigInt), latest) <= 0
    ? [latest[0], latest[1], latest[2] + 1n].join('.')
    : core;
  const day = date.toISOString().slice(0, 10).replaceAll('-', '');
  // The workflow-local run number resets on rename; the repository-wide ID
  // keeps these tags distinct from (and above) same-day nightly builds.
  const version = `${next}-beta.${day}.${runId}.${runAttempt}`;
  return { version, tag: `v${version}` };
}

function main() {
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
  const { version: packageVersion } = JSON.parse(fs.readFileSync('package.json', 'utf8'));
  const { version, tag } = prepareBetaVersion(packageVersion, git('tag', '--list').split(/\r?\n/), {
    date: new Date(), runId: process.env.RUN_ID, runAttempt: process.env.RUN_ATTEMPT,
  });
  const output = `version=${version}\ntag=${tag}\nsha=${git('rev-parse', 'HEAD')}\n`;
  if (process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, output);
  process.stdout.write(output);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    main();
  } catch (error) {
    console.error(`[beta release] ${error.message}`);
    process.exitCode = 1;
  }
}
