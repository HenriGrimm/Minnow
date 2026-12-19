function text(value, fallback = null) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, 120) : fallback;
}

function percent(value) {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function reset(value) {
  if (value == null) return null;
  const date = new Date(typeof value === 'number' && value < 1e12 ? value * 1000 : value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function durationLabel(minutes) {
  if (minutes === 10080) return 'Weekly';
  if (minutes && minutes % 1440 === 0) return `${minutes / 1440}-day`;
  if (minutes && minutes % 60 === 0) return `${minutes / 60}-hour`;
  return minutes ? `${minutes}-minute` : 'Usage window';
}

export function normalizeCodexUsage(data, account) {
  const buckets = data?.rateLimitsByLimitId && Object.keys(data.rateLimitsByLimitId).length
    ? Object.entries(data.rateLimitsByLimitId) : [[text(data?.rateLimits?.limitId, 'codex'), data?.rateLimits]];
  const windows = [];
  for (const [id, bucket] of buckets.slice(0, 32)) {
    for (const name of ['primary', 'secondary']) {
      const row = bucket?.[name];
      if (percent(row?.usedPercent) == null) continue;
      const windowMinutes = typeof row.windowDurationMins === 'number'
        && Number.isFinite(row.windowDurationMins) && row.windowDurationMins > 0 ? row.windowDurationMins : null;
      const label = durationLabel(windowMinutes);
      windows.push({ id: `${id}:${name}`.slice(0, 160),
        label: id === 'codex' ? label : `${text(bucket.limitName, id)} · ${label}`,
        usedPercent: percent(row.usedPercent), windowMinutes, resetsAt: reset(row.resetsAt) });
    }
  }
  const credits = data?.rateLimits?.credits;
  return { windows, plan: text(account?.planType ?? data?.rateLimits?.planType),
    ...(credits && typeof credits.unlimited === 'boolean' ? { credits: {
      unlimited: credits.unlimited, balance: text(credits.balance),
    } } : {}) };
}

const CLAUDE_WINDOWS = {
  five_hour: ['5-hour', 300], seven_day: ['Weekly', 10080],
  seven_day_opus: ['Weekly · Opus', 10080], seven_day_sonnet: ['Weekly · Sonnet', 10080],
  seven_day_oauth_apps: ['Weekly · OAuth apps', 10080], seven_day_cowork: ['Weekly · Cowork', 10080],
};

export function normalizeClaudeUsage(data, plan) {
  const windows = [];
  for (const [id, [label, windowMinutes]] of Object.entries(CLAUDE_WINDOWS)) {
    const row = data?.[id];
    if (percent(row?.utilization) == null) continue;
    windows.push({ id, label, windowMinutes, usedPercent: percent(row.utilization), resetsAt: reset(row.resets_at) });
  }
  return { windows, plan: text(plan) };
}

export function normalizeClaudeRateLimitUsage(rateLimit) {
  const windows = {};
  for (const [id, row] of Object.entries(rateLimit.windows ?? {})) {
    if (row.utilization != null) windows[id] = { utilization: row.utilization * 100, resets_at: row.resets_at };
  }
  if (rateLimit.window && rateLimit.utilization != null) windows[rateLimit.window] = {
    utilization: rateLimit.utilization * 100, resets_at: rateLimit.resets_at ?? windows[rateLimit.window]?.resets_at,
  };
  return normalizeClaudeUsage(windows);
}

function epochMs(value) {
  const ms = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;
  return typeof ms === 'number' && Number.isFinite(ms) && ms > 0 ? ms : null;
}

const CURSOR_WINDOWS = [['total', 'totalPercentUsed', 'Total'], ['auto', 'autoPercentUsed', 'Auto'], ['api', 'apiPercentUsed', 'API']];

/** Cursor meters included usage per billing cycle; cycle bounds are epoch-ms strings. */
export function normalizeCursorUsage(data, planInfo) {
  const start = epochMs(data?.billingCycleStart);
  const end = epochMs(data?.billingCycleEnd ?? planInfo?.billingCycleEnd);
  const windowMinutes = start && end && end > start ? Math.round((end - start) / 60_000) : null;
  const windows = [];
  for (const [id, field, label] of CURSOR_WINDOWS) {
    const usedPercent = percent(data?.planUsage?.[field]);
    if (usedPercent == null) continue;
    windows.push({ id, label, usedPercent, windowMinutes, resetsAt: end ? new Date(end).toISOString() : null });
  }
  return { windows, plan: text(planInfo?.planName) };
}

const ANTIGRAVITY_WINDOW_MINUTES = { weekly: 10_080, daily: 1_440, '5h': 300, five_hour: 300 };

/** `agy usage --json`: model groups, each with buckets that report the fraction still left. */
export function normalizeAntigravityUsage(data) {
  const groups = Array.isArray(data?.command?.data?.groups) ? data.command.data.groups.slice(0, 16) : [];
  const windows = [];
  for (const group of groups) {
    for (const bucket of Array.isArray(group?.buckets) ? group.buckets.slice(0, 16) : []) {
      const left = percent(bucket?.remaining_fraction);
      const id = text(bucket?.id);
      if (left == null || !id) continue;
      const windowMinutes = ANTIGRAVITY_WINDOW_MINUTES[String(bucket.window ?? '').toLowerCase()] ?? null;
      const window = windowMinutes ? durationLabel(windowMinutes) : text(bucket.name, 'Usage window').replace(/ Limit Remaining$/i, '');
      windows.push({ id, label: groups.length > 1 && text(group.name) ? `${text(group.name)} · ${window}` : window,
        usedPercent: Math.round((1 - Math.min(1, left)) * 10_000) / 100, windowMinutes, resetsAt: reset(bucket.reset_time) });
    }
  }
  return { windows, plan: null };
}
