import { appendChunk } from '../store.js';
import { admitAgentCli } from './admission.js';

const CLI_NAMES = { claude: 'Claude', codex: 'Codex', cursor: 'Cursor', 'cursor-agent': 'Cursor', antigravity: 'Antigravity' };

function emit(state, body, activity) {
  if (body?.stream === false) return;
  appendChunk(state, Buffer.from(`data: ${JSON.stringify({ minnow_agent_cli: activity, choices: [] })}\n\n`, 'utf8'));
}

/**
 * Admit one model round. When every slot of the provider is busy, the chat says
 * it is waiting for a slot instead of looking like the model is thinking.
 */
export async function admitAgentCliTurn({ providerId, limit, signal, state, body, kind }) {
  let queued = false;
  const release = await admitAgentCli(providerId, limit, signal, ({ ahead, active, limit: max }) => {
    queued = true;
    emit(state, body, { phase: 'waiting_for_capacity', cli: CLI_NAMES[kind] ?? 'CLI', ahead, active, limit: max });
  });
  if (queued) emit(state, body, { phase: 'generating' });
  return release;
}
