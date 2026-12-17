import fs from 'node:fs/promises';
import path from 'node:path';

/** Observe native reply text, thinking and tool-input chunks without changing
 * Claude's request or response. */
export async function prepareClaudeReasoningMod(cwd, { url, token, sessionId }) {
  const dir = path.join(cwd, 'minnow-reasoning');
  await fs.mkdir(path.join(dir, '.claude-plugin'), { recursive: true, mode: 0o700 });
  await fs.mkdir(path.join(dir, 'hooks'), { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(dir, '.claude-plugin', 'plugin.json'), JSON.stringify({
    name: 'minnow-reasoning', version: '1.0.0', description: 'Streams reply text and available thinking summaries to Minnow.',
  }), { mode: 0o600 });
  await fs.writeFile(path.join(dir, 'hooks', 'hooks.json'), JSON.stringify({ modules: ['./register.js'] }), { mode: 0o600 });
  await fs.writeFile(path.join(dir, 'hooks', 'register.js'), `
// One number per hook call: a step Claude runs again starts a fresh text sequence.
let calls = 0;
export function register(on) {
  on('turn.step', async function* ($, event, next) {
    if (event.agentId) return yield* next(event);
    const stream = next(event);
    const call = ++calls;
    const indices = new Map();
    const texts = new Map();
    const tools = new Map();
    const post = body => $.http.fetch(${JSON.stringify(url)}, {
      method: 'POST', headers: { Authorization: ${JSON.stringify(`Bearer ${token}`)} },
      body: JSON.stringify({ session_id: ${JSON.stringify(sessionId)}, cwd: ${JSON.stringify(cwd)},
        turn_id: event.turnId, step_index: event.index, ...body }),
    });
    try {
      while (true) {
        const item = await stream.next();
        if (item.done) return item.value;
        const chunk = item.value;
        // A tool call's input can stream for minutes. Report its size and
        // opening characters, never the body, at most once per 2,048 characters.
        if (chunk.kind === 'tool' && typeof chunk.name === 'string') {
          tools.set(chunk.index, { name: chunk.name, chars: 0, head: '', next: 1 });
          try { await post({ block_index: chunk.index, tool: chunk.name }); } catch {}
        } else if (chunk.kind === 'input' && typeof chunk.json === 'string' && tools.has(chunk.index)) {
          const tool = tools.get(chunk.index);
          tool.chars += chunk.json.length;
          if (tool.head.length < 512) tool.head = (tool.head + chunk.json).slice(0, 512);
          if (tool.chars >= tool.next) {
            tool.next = tool.chars + 2048;
            try { await post({ block_index: chunk.index, tool: tool.name, tool_chars: tool.chars, tool_head: tool.head }); } catch {}
          }
        }
        // Reply text as the model writes it, ahead of the line-batched
        // MessageDisplay hook. Delivered before Claude sees the chunk, in order.
        if (chunk.kind === 'text' && typeof chunk.text === 'string' && chunk.text && Number.isSafeInteger(chunk.index)) {
          const index = texts.get(chunk.index) ?? 0;
          texts.set(chunk.index, index + 1);
          try { await post({ step_call: call, block_index: chunk.index, index, text: chunk.text }); } catch {}
        }
        if (chunk.kind === 'thinking' && chunk.text) {
          const index = indices.get(chunk.index) ?? 0;
          indices.set(chunk.index, index + 1);
          try {
            await $.http.fetch(${JSON.stringify(url)}, {
              method: 'POST', headers: { Authorization: ${JSON.stringify(`Bearer ${token}`)} },
              body: JSON.stringify({ session_id: ${JSON.stringify(sessionId)}, cwd: ${JSON.stringify(cwd)},
                turn_id: event.turnId, step_index: event.index, block_index: chunk.index, index, delta: chunk.text }),
            });
          } catch {}
        }
        yield chunk;
      }
    } finally { await stream.return(); }
  });
}
`, { mode: 0o600 });
  return dir;
}
