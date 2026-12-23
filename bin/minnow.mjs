#!/usr/bin/env node
/**
 * Minnow CLI — MCP bridge, backup/restore, a server without a window, or headless agent runner.
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(__dirname, '..');
const tsxCli = path.join(root, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const runner = path.join(root, 'src', 'headless', 'cli-main.ts');

const argv = process.argv.slice(2);

if (argv[0] === 'mcp') {
  try {
    const { startHubStdio } = await import('../server/mcp-hub/stdio.js');
    await startHubStdio(argv.slice(1));
  } catch (error) {
    process.stderr.write(`Minnow MCP could not connect: ${error.message}\n`);
    process.exitCode = 1;
  }
} else if (argv[0] === 'backup' || argv[0] === 'restore') {
  try {
    const { runBackupCli, runRestoreCli } = await import('../server/backup/cli.js');
    process.exitCode = await (argv[0] === 'backup' ? runBackupCli : runRestoreCli)(argv.slice(1));
  } catch (error) {
    process.stderr.write(`minnow ${argv[0]}: ${error.message}
`);
    process.exitCode = 1;
  }
} else if (['serve', 'link', 'status'].includes(argv[0])) {
  const { runServeCli } = await import('../server/serve/cli.js');
  const code = await runServeCli(argv);
  // A running server keeps the process alive; every other command is done here.
  if (code !== null) process.exit(code);
} else {
  runHeadlessCli();
}

function runHeadlessCli() {
if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
  process.stderr.write(`Minnow headless CLI

Usage:
  minnow serve [options]   Run Minnow without a window (see: minnow serve --help)
  minnow link              Print a link that connects another computer to the running Minnow
  minnow status            Show the running Minnow and how it can be reached
  minnow run [options]     Run one agent turn (see: minnow run --help)
  minnow mcp [options]     Connect another agent to Minnow (see: minnow mcp --help)
  minnow backup [options]  Write a backup of the Minnow data folder (see: minnow backup --help)
  minnow restore <file>    Restore a backup (see: minnow restore --help)

Examples:
  minnow run --prompt "Summarize README.md" --workspace .
  BROWSER=none npm start &
  minnow run --base-url http://127.0.0.1:9473 --prompt "Reply OK" --json
`);
  process.exit(0);
}

// The server download has the built runner and no TypeScript tools.
const builtRunner = path.join(root, 'dist-headless', 'minnow-run.mjs');
if (!fs.existsSync(tsxCli) && fs.existsSync(builtRunner)) {
  process.exit(spawnSync(process.execPath, [builtRunner, ...argv], { stdio: 'inherit' }).status ?? 1);
}

if (!fs.existsSync(tsxCli)) {
  process.stderr.write('Error: tsx is required. Run npm install in the Minnow repo.\n');
  process.exit(2);
}

// Node's --import hook requires file:// URLs on Windows (bare C:\ paths fail with ERR_UNSUPPORTED_ESM_URL_SCHEME).
const testLoader = pathToFileURL(path.join(root, 'test', 'test-loader.mjs')).href;
const tsxArgs = [tsxCli, '--import', testLoader, runner, ...argv];

// The child resolves --workspace and --json-out against its cwd (src/headless/cli-main.ts:88,132),
// so it must inherit the caller's cwd rather than the Minnow install directory.
const result = spawnSync(process.execPath, tsxArgs, {
  cwd: process.cwd(),
  env: process.env,
  stdio: 'inherit',
});

process.exit(result.status ?? 1);
}
