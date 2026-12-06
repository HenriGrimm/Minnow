#!/usr/bin/env node
/**
 * Chat latency benchmark.
 *
 * Runs the real production chat runtime (the same fixture the chat tests use)
 * against a scripted, in-process model, with an isolated MINNOW_HOME. The model
 * is instant, so every millisecond measured is Minnow's own overhead:
 *
 * - sendToFirstRequestMs: POST send → first provider request arrives
 * - roundGapMs: provider response sent → next provider request arrives (median per run)
 * - totalMs: POST send → execution reaches a terminal state
 * - gitSpawns: git processes launched during the run
 * - toolListVariants: distinct `tools` arrays sent to the provider in one chat
 * - admissionMs: POST send → 202 (the send is accepted and queued)
 * - admissionFsOps: filesystem requests issued while admitting one send
 * - catalogFetches: provider /models requests per send (admission + preparation)
 *
 * admission-large-store runs the production settings, tool, agent, prompt and
 * provider-catalog readers (not the stubs) beside 2,000 other chats. A busy
 * server makes every filesystem call slow, so the count is what it multiplies.
 *
 * MINNOW_TRACE_SPAWNS=1 prints which caller launched each subprocess.
 *
 * Never touches the live ~/.minnow. Usage:
 *   node scripts/bench-chat.mjs [--runs 10] [--scenario save-git,plain-chat] [--out file.json]
 */
import { createHook } from 'node:async_hooks';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TERMINAL = new Set(['completed', 'failed', 'stopped', 'recovery_required']);
const CONTENT = 'blue sky\n';

/** @typedef {{ name: string, toolNames: string[], git?: boolean, realAdapters?: boolean, fillerChats?: number, respond: (body: any, state: any) => any, verify?: (workspace: string, state: any) => Promise<string | null> }} Scenario */

// Counts libuv filesystem requests while `counting` is set (admission only).
let counting = false, fsOps = 0;
createHook({ init(_id, type) { if (counting && type.startsWith('FSREQ')) fsOps++; } }).enable();

const lastRole = body => body.messages?.at(-1)?.role;
const toolResults = body => (body.messages ?? []).filter(m => m.role === 'tool');
const call = (id, name, args) => [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }];

async function expectFile(workspace, relative) {
  try {
    const text = await fs.readFile(path.join(workspace, relative), 'utf8');
    return text === CONTENT ? null : `unexpected bytes in ${relative}`;
  } catch { return `missing ${relative}`; }
}

/** @type {Scenario[]} */
const SCENARIOS = [
  {
    name: 'plain-chat',
    toolNames: ['read_file', 'save_file'],
    respond: () => 'The quick brown fox jumps over the lazy dog.',
  },
  {
    name: 'save-plain',
    toolNames: ['read_file', 'save_file'],
    respond: (body, state) => lastRole(body) === 'tool' ? 'DONE' : call(`call_${state.run}_0`, 'save_file', { path: state.file(0), content: CONTENT }),
    verify: (workspace, state) => expectFile(workspace, state.file(0)),
  },
  {
    name: 'save-git',
    git: true,
    toolNames: ['read_file', 'save_file'],
    respond: (body, state) => lastRole(body) === 'tool' ? 'DONE' : call(`call_${state.run}_0`, 'save_file', { path: state.file(0), content: CONTENT }),
    verify: (workspace, state) => expectFile(workspace, state.file(0)),
  },
  {
    name: 'ten-saves-git',
    git: true,
    toolNames: ['read_file', 'save_file'],
    respond: (body, state) => {
      const done = toolResults(body).length;
      return done >= 10 ? 'DONE' : call(`call_${state.run}_${done}`, 'save_file', { path: state.file(done), content: CONTENT });
    },
    verify: async (workspace, state) => {
      for (let i = 0; i < 10; i++) { const problem = await expectFile(workspace, state.file(i)); if (problem) return problem; }
      return null;
    },
  },
  {
    name: 'deferred-tool',
    git: true,
    toolNames: ['read_file', 'save_file', 'git_status'],
    respond: (body, state) => {
      const done = toolResults(body).length;
      if (done === 0) return call(`call_${state.run}_s`, 'search_tools', { query: 'select:git_status' });
      if (done === 1) return call(`call_${state.run}_g`, 'git_status', {});
      return 'DONE';
    },
    verify: async (_workspace, state) => state.notLoaded ? 'a deferred call returned "not loaded"' : null,
  },
  {
    name: 'admission-large-store',
    realAdapters: true,
    fillerChats: 2000,
    toolNames: ['read_file', 'save_file'],
    respond: () => 'Done.',
  },
];

function parseArgs(argv) {
  const out = { runs: 10, scenarios: SCENARIOS.map(s => s.name), out: null, warmup: 1 };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--runs') out.runs = Math.max(1, Number(argv[++i]) || 1);
    else if (arg === '--warmup') out.warmup = Math.max(0, Number(argv[++i]) || 0);
    else if (arg === '--scenario') out.scenarios = argv[++i].split(',').map(s => s.trim()).filter(Boolean);
    else if (arg === '--out') out.out = argv[++i];
    else if (arg === '--help' || arg === '-h') { console.log('node scripts/bench-chat.mjs [--runs N] [--warmup N] [--scenario a,b] [--out file.json]'); process.exit(0); }
    else throw new Error(`Unknown argument: ${arg}`);
  }
  for (const name of out.scenarios) if (!SCENARIOS.some(s => s.name === name)) throw new Error(`Unknown scenario: ${name}`);
  return out;
}

function percentile(values, q) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return null;
  return +sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)].toFixed(2);
}

const median = values => percentile(values, 0.5);

function summarize(samples) {
  const fields = ['sendToFirstRequestMs', 'roundGapMs', 'totalMs', 'gitSpawns', 'toolListVariants', 'providerRequests',
    'toolsJsonChars', 'policyMs', 'checkpointMs', 'toolExecutionMs', 'preparationMs', 'admissionMs', 'admissionFsOps', 'catalogFetches'];
  const summary = {};
  for (const field of fields) {
    const values = samples.filter(s => !s.error).map(s => s[field]);
    summary[field] = { p50: percentile(values, 0.5), p95: percentile(values, 0.95) };
  }
  const nudges = {};
  for (const sample of samples) for (const [key, count] of Object.entries(sample.nudges ?? {})) nudges[key] = (nudges[key] ?? 0) + count;
  summary.nudges = nudges;
  summary.failures = samples.filter(s => s.error).map(s => s.error);
  return summary;
}

async function until(predicate, timeoutMs = 60000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 2));
  }
  throw new Error('timed out');
}

function initGit(dir) {
  const git = args => execFileSync('git', args, { cwd: dir, stdio: 'ignore' });
  git(['init', '-q']);
  git(['config', 'user.email', 'bench@example.invalid']);
  git(['config', 'user.name', 'bench']);
  git(['config', 'commit.gpgsign', 'false']);
  return fs.writeFile(path.join(dir, 'README.md'), '# bench\n').then(() => {
    git(['add', '-A']);
    git(['commit', '-q', '-m', 'init']);
  });
}

function stageTotal(totals, predicate) {
  let sum = 0;
  for (const [stage, value] of Object.entries(totals ?? {})) if (predicate(stage)) sum += value.durationMs;
  return +sum.toFixed(2);
}

async function runScenario(environment, scenario, { runs, warmup }, getSpawns) {
  const total = runs + warmup;
  const ids = Array.from({ length: total }, (_, i) => `bench-${scenario.name}-${i}`);
  const cleanups = [];
  const t = { after: fn => cleanups.push(fn) };
  /** @type {Map<string, any>} */
  const states = new Map();
  const stateFor = body => {
    const text = (body.messages ?? []).filter(m => m.role === 'user').map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n');
    const match = /RUN:(bench-[a-z-]+-\d+)/.exec(text);
    return match ? states.get(match[1]) : null;
  };
  const filler = Array.from({ length: scenario.fillerChats ?? 0 }, (_, i) => `filler-${i}`);
  const fixture = await environment.fixture(t, {
    realAdapters: scenario.realAdapters === true,
    chats: Object.fromEntries([...filler, ...ids].map(id => [id, {}])),
    toolNames: scenario.toolNames,
    prepareWorkspace: scenario.git ? initGit : undefined,
    respond: async (body) => {
      const arrived = performance.now();
      const state = stateFor(body);
      if (!state) return 'Unscripted request.';
      state.arrivals.push(arrived);
      state.toolLists.add(JSON.stringify(body.tools ?? []));
      state.toolsJsonChars = Math.max(state.toolsJsonChars, JSON.stringify(body.tools ?? []).length);
      for (const message of toolResults(body)) {
        if (typeof message.content === 'string' && /not loaded/i.test(message.content)) state.notLoaded = true;
      }
      const value = scenario.respond(body, state);
      state.responded.push(performance.now());
      return value;
    },
  });
  const samples = [];
  try {
    for (let i = 0; i < total; i++) {
      const id = ids[i];
      const state = { run: i, arrivals: [], responded: [], toolLists: new Set(), toolsJsonChars: 0, notLoaded: false,
        file: n => `out-${i}-${n}.txt` };
      states.set(id, state);
      const spawnsBefore = getSpawns();
      const catalogBefore = fixture.catalogRequests;
      const started = performance.now();
      fsOps = 0; counting = true;
      let sent;
      try { sent = await fixture.request(`/api/chats/${id}/commands`, { action: 'send', text: `RUN:${id} please do the task`, clientRequestId: `send-${id}` }); }
      finally { counting = false; }
      const admissionMs = +(performance.now() - started).toFixed(2), admissionFsOps = fsOps;
      let sample;
      if (sent.status !== 202) {
        sample = { error: `send rejected ${sent.status}: ${JSON.stringify(sent.body).slice(0, 200)}` };
      } else {
        try {
          const execution = await until(() => {
            const current = fixture.repository.getActivity(id)?.agentExecution;
            return current && TERMINAL.has(current.status) ? current : null;
          });
          const finished = performance.now();
          const record = fixture.repository.getExecution(execution.executionId);
          const totals = record?.result?.timings?.totals ?? {};
          const gaps = state.responded.slice(0, -1).map((at, n) => state.arrivals[n + 1] - at).filter(Number.isFinite);
          const nudges = {};
          for (const [stage, value] of Object.entries(totals)) if (stage.startsWith('nudge_')) nudges[stage.slice(6)] = value.count;
          sample = {
            status: execution.status,
            sendToFirstRequestMs: +(state.arrivals[0] - started).toFixed(2),
            admissionMs,
            admissionFsOps,
            catalogFetches: fixture.catalogRequests - catalogBefore,
            roundGapMs: gaps.length ? +median(gaps) : null,
            totalMs: +(finished - started).toFixed(2),
            gitSpawns: (getSpawns().git ?? 0) - (spawnsBefore.git ?? 0),
            toolListVariants: state.toolLists.size,
            providerRequests: state.arrivals.length,
            toolsJsonChars: state.toolsJsonChars,
            policyMs: stageTotal(totals, s => s === 'tool_policy'),
            checkpointMs: stageTotal(totals, s => s.startsWith('checkpoint_')),
            toolExecutionMs: stageTotal(totals, s => s === 'external_tool_execution'),
            preparationMs: stageTotal(totals, s => s === 'preparation' || s === 'workspace_preparation'),
            nudges,
          };
          if (execution.status !== 'completed') sample.error = `execution ${execution.status}`;
          const problem = await scenario.verify?.(fixture.workspace, state);
          if (problem) sample.error = problem;
        } catch (error) {
          sample = { error: String(error?.message ?? error) };
        }
      }
      if (i >= warmup) samples.push(sample);
    }
  } finally {
    for (const fn of cleanups.reverse()) { try { await fn(); } catch { /* best effort */ } }
  }
  return samples;
}

/**
 * Run scenarios against a fresh production runtime and return the report.
 * Shared by the CLI and the CI speed gate (test/chats/chat-speed-gate.test.mjs).
 */
export async function runBench({ scenarios = SCENARIOS.map(s => s.name), runs = 10, warmup = 1, log = () => {} } = {}) {
  const { createProductionRuntimeTestEnvironment } = await import('../test/chats/production-runtime-fixture.mjs');
  const { getProcessSpawnCounts } = await import('../server/process-runner.js');
  const environment = await createProductionRuntimeTestEnvironment();
  const report = { version: 1, createdAt: new Date().toISOString(), node: process.version, platform: process.platform,
    runs, warmup, revision: gitRevision(), scenarios: {} };
  try {
    for (const name of scenarios) {
      const scenario = SCENARIOS.find(s => s.name === name);
      if (!scenario) throw new Error(`Unknown scenario: ${name}`);
      log(`[bench] ${name} × ${runs}…`);
      const samples = await runScenario(environment, scenario, { runs, warmup }, getProcessSpawnCounts);
      report.scenarios[name] = { summary: summarize(samples), samples };
      const s = report.scenarios[name].summary;
      log(`[bench] ${name}: first request p50 ${s.sendToFirstRequestMs.p50} ms · gap p50 ${s.roundGapMs.p50} ms · total p50 ${s.totalMs.p50} ms · git ${s.gitSpawns.p50} · tool lists ${s.toolListVariants.p50} · admit p50 ${s.admissionMs.p50} ms / ${s.admissionFsOps.p50} fs ops / ${s.catalogFetches.p50} catalog fetches${s.failures.length ? ` · ${s.failures.length} failed` : ''}`);
    }
  } finally {
    await environment.dispose();
  }
  return report;
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const report = await runBench({ scenarios: options.scenarios, runs: options.runs, warmup: options.warmup,
    log: line => process.stderr.write(`${line}\n`) });
  const text = `${JSON.stringify(report, null, 2)}\n`;
  if (options.out) await fs.writeFile(path.resolve(ROOT, options.out), text);
  else process.stdout.write(text);
  const failed = Object.values(report.scenarios).some(s => s.summary.failures.length);
  process.exitCode = failed ? 1 : 0;
}

function gitRevision() {
  try { return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim(); }
  catch { return null; }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
