#!/usr/bin/env node

/**
 * Bundle the headless `minnow run` entry into one plain-JS file.
 *
 * In a checkout `bin/minnow.mjs` runs `src/headless/cli-main.ts` through tsx.
 * An installed build ships neither tsx nor the TypeScript sources, so the
 * Scheduler spawns this bundle instead — see `server/scheduler/headless-entry.js`.
 * The second export-only bundle shares Code's prompt composition with the server.
 */

import fs from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { HEADLESS_RUNNER_BUNDLE, CHAT_PREPARATION_BUNDLE } from '../server/constants/headless-runner.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Bundled CommonJS dependencies call `require()` for Node builtins, which an
 * ESM output file does not define.
 */
const REQUIRE_SHIM = [
  "import { createRequire as __minnowCreateRequire } from 'node:module';",
  'const require = __minnowCreateRequire(import.meta.url);',
].join('\n');

/**
 * @param {{ outfile?: string, logLevel?: 'silent' | 'error' | 'warning' | 'info' }} [options]
 * @returns {Promise<{ outfile: string, bytes: number, externals: string[] }>}
 */
async function buildEntry(entry, defaultOutfile, options = {}) {
  const { build } = await import('esbuild');
  const outfile = path.resolve(repoRoot, options.outfile ?? defaultOutfile);
  // Write beside the target and rename into place. Every process of a source
  // checkout (npm start, each test worker) rebuilds the same file, and an
  // import that reads it half-written fails for the rest of that process:
  // Node caches the failed module record.
  const staging = outfile.replace(/(\.[^.\\/]+)?$/, `.${process.pid}-${Date.now().toString(36)}.tmp$1`);
  try {
    return await buildStaged(entry, outfile, staging, options, build);
  } finally {
    fs.rmSync(staging, { force: true });
  }
}

async function buildStaged(entry, outfile, staging, options, build) {
  const result = await build({
    absWorkingDir: repoRoot,
    entryPoints: [entry],
    outfile: staging,
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    metafile: true,
    // Identifiers stay readable: a run's stderr lands in Scheduler run history.
    minifyWhitespace: true,
    minifySyntax: true,
    logLevel: options.logLevel ?? 'warning',
    // Same stubs test/test-loader.mjs gives the tsx path: styles mean nothing here.
    loader: { '.css': 'empty' },
    banner: { js: REQUIRE_SHIM },
  });

  const output = Object.values(result.metafile.outputs)[0];
  const externals = [
    ...new Set((output?.imports ?? []).filter((entry) => entry.external).map((entry) => entry.path)),
  ];
  // The bundle runs with no node_modules beside it, so anything left external
  // other than a Node builtin would only fail once a job is due.
  const unresolved = externals.filter((name) => !isBuiltin(name));
  if (unresolved.length) {
    throw new Error(`Headless runner bundle has unbundled imports: ${unresolved.join(', ')}`);
  }
  await replaceFile(staging, outfile);
  return { outfile, bytes: output?.bytes ?? fs.statSync(outfile).size, externals };
}

/** Rename over the target; Windows refuses briefly while another process opens it. */
async function replaceFile(from, to) {
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      if (attempt >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(error?.code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
    }
  }
}

export function buildHeadlessRunner(options = {}) {
  return buildEntry('src/headless/cli-main.ts', HEADLESS_RUNNER_BUNDLE, options);
}

export function buildChatPreparation(options = {}) {
  return buildEntry('src/headless/chat-preparation.ts', CHAT_PREPARATION_BUNDLE, options);
}

// Installed builds use only the local-file detector. The optional browser scanner is never invoked.
async function buildImpeccableDetector() {
  const { build } = await import('esbuild');
  const outfile = path.join(repoRoot, 'dist-headless', 'impeccable-detect.mjs');
  await build({ stdin: { contents: "import { detectCli } from 'impeccable'; process.argv.splice(2, 1); await detectCli();", resolveDir: repoRoot },
    bundle: true, platform: 'node', format: 'esm', target: 'node22', outfile, external: ['puppeteer'], banner: { js: REQUIRE_SHIM } });
  return { outfile, bytes: fs.statSync(outfile).size };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  try {
    for (const build of [buildHeadlessRunner, buildChatPreparation, buildImpeccableDetector]) {
      const { outfile, bytes } = await build();
      console.log(`[build-headless-runner] ${path.relative(repoRoot, outfile).replace(/\\/g, '/')} (${Math.round(bytes / 1024)} KB)`);
    }
  } catch (err) {
    console.error('[build-headless-runner]', err instanceof Error ? err.message : err);
    process.exit(1);
  }
}
