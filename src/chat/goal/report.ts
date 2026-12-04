import type { GoalCheck } from '../../types';
import { normalizeGoalChecks } from '../../state/session-schema.mjs';
import { isToolResultFailure } from '../../lib/tool-result-failure';
import { STOPPED_TOOL_MSG, type ToolCallOutcome } from '../../tools/execute-tool-batch';
import { tryParseGoalEvalVerdict } from './parse-response';
import { isGoalEvalVerificationTool } from './verification-tools';

export interface GoalDecision {
  met: boolean;
  reason: string;
  checks: GoalCheck[];
  failed?: boolean;
  retry?: boolean;
}

export function successfulVerification(outcome: ToolCallOutcome): boolean {
  const name = outcome.toolCall.function.name;
  const text = outcome.result?.content.trim();
  if (!isGoalEvalVerificationTool(name) || outcome.parseError || !text || text === STOPPED_TOOL_MSG
    || isToolResultFailure(text) || /^(?:error\b|not implemented|permission denied|cancelled|denied\b|\(empty page\))/i.test(text)) return false;
  if (name === 'execute_command') {
    const header = text.split(/\n\n(?:stdout|stderr):/, 1)[0];
    return /\(exit 0\)$/.test(header.trim());
  }
  return !name.startsWith('browser_') || !text.includes('Navigation stopped at');
}

const observations = new Set(['browser_snapshot', 'browser_eval']);
const interactions = new Set(['browser_click', 'browser_fill']);
const strength = { tool: 0, browser: 1, interaction: 2 };

function covers(method: GoalCheck['method'], calls: string[]): boolean {
  if (!calls.length || calls.some(name => !isGoalEvalVerificationTool(name))) return false;
  if (method === 'tool') return calls.some(name => !name.startsWith('browser_') || observations.has(name));
  const action = calls.findIndex(name => interactions.has(name));
  if (method === 'interaction' && action < 0) return false;
  return calls.slice(method === 'interaction' ? action + 1 : 0).some(name => observations.has(name));
}

function contradiction(text: string): boolean {
  return /\b(?:goal (?:is |remains )?(?:incomplete|unmet|unfinished|ongoing|not (?:yet )?(?:met|complete|achieved))|remains an ongoing goal|still open|only partially (?:met|complete|implemented)|required work remains|could not verify|unable to verify)\b/i.test(text);
}

function invalid(reason: string, checks: GoalCheck[]): GoalDecision {
  return { met: false, failed: true, retry: true, reason, checks };
}

/** Evidence numbers are assigned by the runner, starting at one for each fresh pass. */
export function assessGoalReport(raw: string, condition: string, prior: GoalCheck[], tools: string[]): GoalDecision {
  const text = raw.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1');
  let report;
  try {
    report = JSON.parse(text);
  } catch {
    const legacy = tryParseGoalEvalVerdict(text);
    if (legacy && (!legacy.met || contradiction(legacy.reason))) {
      return { met: false, reason: legacy.reason, checks: prior };
    }
    return invalid('Return the full checklist as JSON. A prose verdict cannot establish completion.', prior);
  }

  const checks = normalizeGoalChecks(report?.checks);
  if (!checks?.length || typeof report?.met !== 'boolean' || typeof report.reason !== 'string'
    || !report.reason.trim() || !Array.isArray(report.remaining)
    || !report.remaining.every((item: unknown) => typeof item === 'string' && item.trim())) {
    return invalid('Provide met, reason, remaining and a nonempty checklist in the requested format.', prior);
  }

  // Convert extra gaps into durable requirements before another pass can forget them.
  for (const item of report.remaining as string[]) {
    const requirement = item.trim();
    const existing = checks.find(check => check.requirement.toLowerCase() === requirement.toLowerCase());
    if (existing) {
      if (existing.status === 'verified') {
        existing.status = 'open';
        existing.detail = 'The evaluator also listed this requirement as unfinished.';
        existing.evidence = [];
      }
      continue;
    }
    if (requirement.length > 400 || checks.length >= 64) return invalid('Group remaining work into concise checks.', prior);
    checks.push({ requirement, method: 'tool', status: 'open', detail: 'Reported as remaining work.', evidence: [] });
  }
  const missing: string[] = [];
  for (const old of prior) {
    const check = checks.find(item => item.requirement.toLowerCase() === old.requirement.toLowerCase());
    if (!check) {
      missing.push(old.requirement);
    } else if (strength[old.method] > strength[check.method]) {
      check.method = old.method;
    }
  }
  if (missing.length) return invalid('Reassess omitted requirements: ' + missing.join(', '), prior);

  const issues: string[] = [];
  for (const check of checks) {
    if (check.status !== 'verified') continue;
    const calls = [...check.evidence].sort((a, b) => a - b).map(id => tools[id - 1]);
    if (!covers(check.method, calls)) {
      check.status = 'blocked';
      check.detail = ('Missing successful ' + check.method + ' evidence. ' + check.detail).slice(0, 800);
      check.evidence = [];
      issues.push(check.requirement);
    }
  }

  const reason = report.reason.trim();
  const pending = checks.filter(item => item.status !== 'verified');
  const actionable = pending.some(item => item.status === 'open');
  if (actionable) {
    return { met: false, reason, checks };
  }
  if (issues.length) return invalid('Supply successful current evidence or mark blocked: ' + issues.join(', '), checks);
  if (pending.length) {
    return { met: false, failed: true, reason: pending.map(item => item.requirement + ' — ' + item.detail).join('\n'), checks };
  }
  if (!report.met || contradiction([reason, ...checks.map(item => item.detail)].join('\n'))) {
    return invalid('The report describes unfinished work. Mark the affected checks open or blocked. ' + reason, checks);
  }
  const uiGoal = /\b(?:UI|UX|user interface|web app|website|browser interaction)\b/i.test(condition)
    && /\b(?:build|implement|working|interactive|production.ready|verify|test|fix)\b/i.test(condition);
  const interactive = /\b(?:interactive|interaction|fully working|click|drag|fill|toggle)\b/i.test(condition);
  if (uiGoal && !checks.some(item => interactive ? item.method === 'interaction' : item.method !== 'tool')) {
    return invalid('Verify the live UI with browser evidence or mark it blocked.', checks);
  }
  return { met: true, reason, checks };
}
