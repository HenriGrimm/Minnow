/** Availability is an enforcement contract, not a CLI feature/version check. */
export function agentCliNativeCodingCapability(kind, { platform = process.platform, version, installed = true } = {}) {
  const available = kind === 'codex' && platform === 'win32' && installed && /^(?:codex-cli\s+)?0\.166\.0(?:\s|$)/.test(version ?? '');
  return {
    available,
    effective: 'minnow',
    reason: kind === 'codex'
      ? available ? 'Experimental. Works with gpt-5.5 in a Git project with Full access. Codex can’t use the network or ask for more access, and with /plan it only reads. Anything it can’t do safely stops the reply with an explanation.'
        : 'Needs Codex CLI 0.166.0 on Windows. Until then, Codex uses Minnow’s tools.'
      : 'Not available for this subscription. It uses Minnow’s tools.',
  };
}

/** Fail before process creation, including profiles not loaded through Settings. */
export function assertMinnowToolMode(settings) {
  if (settings?.nativeCodingTools !== undefined && settings.nativeCodingTools !== false) {
    throw Object.assign(new Error('Codex native coding tools require private server execution admission; this request has none.'), { cliPolicyRejected: true });
  }
}

// A matching native digest proves integrity, not that effects are safe to replay.
const MINNOW_CODEX_ITEMS = new Set(['userMessage', 'agentMessage', 'reasoning', 'dynamicToolCall', 'functionCallOutput']);
export const isMinnowCodexItem = item => MINNOW_CODEX_ITEMS.has(item?.type);
export function hasUnsupportedCodexHistory(thread) {
  return Array.isArray(thread?.turns) && thread.turns.some(turn => !turn || typeof turn !== 'object'
    || turn.items !== undefined && (!Array.isArray(turn.items) || turn.items.some(item => !isMinnowCodexItem(item))));
}
