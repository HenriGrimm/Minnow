#!/usr/bin/env node
/**
 * Package `minnow serve` for a Linux machine without a desktop: the same files
 * the desktop app ships, the production packages, and this Node, so nothing has
 * to be installed first.
 *
 *   npm run package:server      → release/server/Minnow-Server-<version>-linux-<arch>.tar.gz
 *
 * Run it on a fresh `npm ci`. electron-builder rebuilds native packages for
 * Electron in place, and those do not load in the Node bundled here.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
const outDir = path.join(repoRoot, 'release', 'server');
/** Only the window needs these. */
const DESKTOP_ONLY = /^electron\/dist\/(?!(?:backend-host|server-host|server-import|loopback-listen|minnow-port|crash-log)\.js$|package\.json$)/;

const LAUNCHER = `#!/bin/sh
# Minnow without a window. See: minnow serve --help
self=$(readlink -f -- "$0")
here=$(dirname -- "$self")
MINNOW_RESOURCES="$here/resources" MINNOW_LAUNCHER="$self" exec "$here/node/bin/node" "$here/app/bin/minnow.mjs" "$@"
`;

function run(command, args) {
  const result = spawnSync(command, args, { cwd: repoRoot, stdio: 'inherit' });
  if (result.status !== 0) throw new Error(`${command} ${args.join(' ')} failed`);
}

/** The last matching pattern wins, as in electron-builder. */
export function isPackagedFile(file, patterns) {
  let included = false;
  for (const pattern of patterns) {
    const exclude = pattern.startsWith('!');
    if (path.matchesGlob(file, exclude ? pattern.slice(1) : pattern)) included = !exclude;
  }
  return included;
}

/** Folders of every package needed at run time, nested ones included. */
function productionPackages() {
  const result = spawnSync('npm', ['ls', '--omit=dev', '--all', '--parseable'], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  // npm reports unmet optional packages of other platforms as an error; the list is still complete.
  const packages = result.stdout.split('\n').map(line => path.relative(repoRoot, line.trim())).filter(dir => dir.startsWith('node_modules'));
  if (packages.length < 50) throw new Error(`npm listed only ${packages.length} packages:\n${result.stderr}`);
  return packages;
}

function copyTree(from, to, filter = () => true) {
  fs.cpSync(from, to, { recursive: true, dereference: true, filter });
}

export function packageServer() {
  if (process.platform !== 'linux') throw new Error('The server download is for Linux. Run this on Linux.');
  const name = `Minnow-Server-${pkg.version}-linux-${process.arch}`;
  const stage = path.join(outDir, 'minnow-server');
  fs.rmSync(outDir, { recursive: true, force: true });
  const app = path.join(stage, 'app');
  fs.mkdirSync(app, { recursive: true });

  const patterns = pkg.build.files;
  const roots = [...new Set(patterns.filter(pattern => !pattern.startsWith('!')).map(pattern => pattern.split('/')[0]))];
  for (const root of roots) {
    const source = path.join(repoRoot, root);
    if (!fs.existsSync(source)) throw new Error(`${root} is missing. Build first.`);
    const files = fs.statSync(source).isDirectory()
      ? fs.readdirSync(source, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).map(entry => path.join(entry.parentPath, entry.name))
      : [source];
    for (const file of files) {
      const relative = path.relative(repoRoot, file);
      if (DESKTOP_ONLY.test(relative) || !isPackagedFile(relative, patterns)) continue;
      fs.mkdirSync(path.dirname(path.join(app, relative)), { recursive: true });
      fs.copyFileSync(file, path.join(app, relative));
    }
  }
  fs.mkdirSync(path.join(app, 'bin'), { recursive: true });
  fs.copyFileSync(path.join(repoRoot, 'bin', 'minnow.mjs'), path.join(app, 'bin', 'minnow.mjs'));

  for (const dir of productionPackages()) {
    // A nested package has its own entry, so each is copied without its node_modules.
    const source = path.join(repoRoot, dir);
    copyTree(source, path.join(app, dir), file => path.relative(source, file).split(path.sep)[0] !== 'node_modules' && !file.endsWith('.map'));
  }

  const resources = path.join(stage, 'resources');
  for (const { from, to, filter } of [...pkg.build.extraResources, ...pkg.build.linux.extraResources]) {
    const source = path.join(repoRoot, from.replace('${os}', 'linux').replace('${arch}', process.arch));
    if (!fs.existsSync(source)) {
      if (process.env.CI) throw new Error(`${from} is missing.`);
      console.warn(`[package-server] Left out ${from}: not built on this machine.`);
      continue;
    }
    copyTree(source, path.join(resources, to), file => fs.statSync(file).isDirectory() || !filter || isPackagedFile(path.relative(source, file), filter));
  }

  fs.mkdirSync(path.join(stage, 'node', 'bin'), { recursive: true });
  const node = fs.realpathSync(process.execPath);
  fs.copyFileSync(node, path.join(stage, 'node', 'bin', 'node'));
  const license = path.join(path.dirname(node), '..', 'LICENSE');
  if (fs.existsSync(license)) fs.copyFileSync(license, path.join(stage, 'node', 'LICENSE'));
  fs.copyFileSync(path.join(repoRoot, 'LICENSE'), path.join(stage, 'LICENSE'));
  fs.writeFileSync(path.join(stage, 'minnow'), LAUNCHER, { mode: 0o755 });

  // The database is the first thing a server opens; a package built for Electron fails here, not on someone's machine.
  run(path.join(stage, 'node', 'bin', 'node'), ['-e', `new (require(${JSON.stringify(path.join(app, 'node_modules', 'better-sqlite3'))}))(':memory:').close()`]);

  const archive = path.join(outDir, `${name}.tar.gz`);
  run('tar', ['-czf', archive, '-C', outDir, 'minnow-server']);
  console.log(`[package-server] ${path.relative(repoRoot, archive)} (${Math.round(fs.statSync(archive).size / 1e6)} MB)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (!process.argv.includes('--no-build')) {
      run('npm', ['run', 'build']);
      run('npm', ['run', 'electron:build']);
      run('node', ['scripts/validate-packaged-runtime-files.mjs']);
      run('node', ['scripts/build-headless-runner.mjs']);
      run('node', ['scripts/build-tailnet-sidecar.mjs', '--package']);
    }
    packageServer();
  } catch (error) {
    console.error(`[package-server] ${error.message}`);
    process.exit(1);
  }
}
