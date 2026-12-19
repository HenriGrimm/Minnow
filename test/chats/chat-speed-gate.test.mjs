/**
 * CI speed gate for the managed chat engine (chat-v3 plan, Phase 6 step 2).
 *
 * Runs scripts/bench-chat.mjs scenarios against the real production runtime
 * with an instant scripted model, so every millisecond is Minnow's own
 * overhead. Process counts and tool-list stability are exact; time limits are
 * several times the local targets because shared CI runners are slow and
 * noisy. A timing miss is re-measured once on its own, because npm test runs
 * this beside every other batch and a load spike is not a regression.
 * MINNOW_SPEED_GATE_SCALE multiplies the time limits.
 */
import assert from 'node:assert/strict';
import test from 'node:test';
import { runBench } from '../../scripts/bench-chat.mjs';

// Any Git discovery override turns off the discovery cache by design
// (gitDiscoveryStamp in server/chats/context.js), so every send would spawn
// Git. Agent worktree shells set GIT_CEILING_DIRECTORIES; the bench's scratch
// repositories need none of them.
for (const name of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_CEILING_DIRECTORIES', 'GIT_DISCOVERY_ACROSS_FILESYSTEM']) delete process.env[name];

// Windows issues about 1.5× the filesystem requests per send (see ADMISSION_FS_OPS) and each
// costs more there; a busy Windows runner measured 258 ms for a save against the 250 ms limit.
const PLATFORM_SCALE = process.platform === 'win32' ? 1.5 : 1;
const SCALE = (Number(process.env.MINNOW_SPEED_GATE_SCALE) || 1) * PLATFORM_SCALE;
const RUNS = 5;

// Local targets (documentation/plans/chat-v3-rebuild.md § Targets) are
// < 50 ms to first request and < 100 ms between requests. CI gets 5×.
const LIMITS = {
  sendToFirstRequestMs: 250 * SCALE,
  roundGapMs: 500 * SCALE,
};
// Admitting one send with the production readers took about 770 filesystem
// calls and two provider catalog fetches before they were shared (~390 and 0).
// On a busy host every call waits behind the event loop, so counts are gated
// exactly rather than by time. Windows resolves the same paths with more
// requests (538 on a CI runner where Linux issues 362), so it gets its own limit.
const ADMISSION_FS_OPS = process.platform === 'win32' ? 600 : 500;

test('chat speed gate', { timeout: 300_000 }, async () => {
  const report = await runBench({ scenarios: ['plain-chat', 'save-git', 'ten-saves-git', 'deferred-tool', 'admission-large-store'], runs: RUNS, warmup: 1 });
  const summary = name => report.scenarios[name].summary;

  for (const [name, { summary: s }] of Object.entries(report.scenarios)) {
    assert.deepEqual(s.failures, [], `${name}: every run completes with the expected file bytes`);
  }

  // Exact: covered file tools never spawn Git, and the tool list never changes.
  assert.equal(summary('save-git').gitSpawns.p95, 0, 'a covered save in a Git checkout spawns no Git process');
  assert.equal(summary('ten-saves-git').gitSpawns.p95, 0, 'ten covered saves spawn no Git process');
  for (const name of Object.keys(report.scenarios)) {
    assert.ok(summary(name).toolListVariants.p95 <= 1, `${name}: the tool list stays fixed for the whole chat`);
  }
  const admission = summary('admission-large-store');
  assert.equal(admission.catalogFetches.p95, 0, 'a warm send reuses the provider catalog instead of fetching /models');
  assert.ok(admission.admissionFsOps.p95 <= ADMISSION_FS_OPS,
    `admitting one send issues ${admission.admissionFsOps.p95} filesystem calls (limit ${ADMISSION_FS_OPS}); policy snapshots should share catalog reads`);

  // Timing, p50 so one slow run on a shared runner does not fail the gate.
  const checks = [
    ...['plain-chat', 'save-git'].map(name => ({ name, metric: 'sendToFirstRequestMs', limit: LIMITS.sendToFirstRequestMs, label: 'Send to first request' })),
    ...['save-git', 'ten-saves-git'].map(name => ({ name, metric: 'roundGapMs', limit: LIMITS.roundGapMs, label: 'gap between model requests' })),
  ];
  const missed = checks.filter(check => summary(check.name)[check.metric].p50 >= check.limit);
  if (!missed.length) return;
  const retry = await runBench({ scenarios: [...new Set(missed.map(check => check.name))], runs: RUNS * 2, warmup: 1 });
  for (const check of missed) {
    const value = Math.min(summary(check.name)[check.metric].p50, retry.scenarios[check.name].summary[check.metric].p50);
    assert.ok(value < check.limit, `${check.name}: ${check.label} p50 ${value} ms ≥ ${check.limit} ms (best of two measurements)`);
  }
});
