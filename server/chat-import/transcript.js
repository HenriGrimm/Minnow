/**
 * Turns the calls and messages of another app into Minnow transcript rows.
 * Everything here is a record of what already happened: nothing runs again.
 */

const MAX_RESULT_CHARS = 6000;
const MAX_ARGUMENT_CHARS = 20_000;
const NO_RESULT = 'No result was saved in the original chat.';

/** Keep the start and the end, where commands say what they did and how it went. */
function shorten(text, max) {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.7), tail = max - head;
  return `${text.slice(0, head)}\n\n[${text.length - max} characters left out when this chat was imported]\n\n${text.slice(-tail)}`;
}

function shortenStrings(value) {
  if (typeof value === 'string') return shorten(value, MAX_ARGUMENT_CHARS);
  if (Array.isArray(value)) return value.map(shortenStrings);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, shortenStrings(entry)]));
  return value;
}

/** A file inside the original folder, written the way Minnow's tools write it. */
export function relativePath(file, cwd) {
  if (typeof file !== 'string' || !cwd) return file;
  const from = cwd.replace(/\\/g, '/').replace(/\/+$/, ''), to = file.replace(/\\/g, '/');
  if (to === from) return '.';
  return to.startsWith(from + '/') ? to.slice(from.length + 1) : file;
}

/** The result of a command as Minnow's own runner reports it, so the chat shows it the same way. */
export function commandResult(command, output, exitCode) {
  return `${command} (exit ${exitCode})\n\nstdout:\n${output}`;
}

export function createTranscriptBuilder() {
  /** @type {Array<{ role: 'user', text: string, at?: number } | { role: 'assistant', text: string, at?: number, key?: string, calls: any[], answered: boolean }>} */
  let entries = [];
  const results = new Map(), used = new Set();
  let summary = null;
  const last = () => entries.at(-1);
  const round = (at, key) => {
    const current = last();
    if (current?.role === 'assistant' && (key ? current.key === key : !current.answered)) return current;
    const next = { role: 'assistant', text: '', at, key, calls: [], answered: false };
    entries.push(next);
    return next;
  };
  return {
    user(text, at) { if (text.trim()) entries.push({ role: 'user', text: text.trim(), at }); },
    /** `key` joins the pieces of one reply that the source saved separately. */
    assistant(text, at, key) {
      if (!text.trim()) return;
      const current = last();
      const target = !key && current?.role === 'assistant' && current.calls.length ? null : round(at, key);
      if (target) target.text = target.text ? `${target.text}\n\n${text.trim()}` : text.trim();
      else entries.push({ role: 'assistant', text: text.trim(), at, calls: [], answered: false });
    },
    call(id, name, args, at, key) { round(at, key).calls.push({ id, name, args }); },
    result(id, text) {
      results.set(id, text);
      const current = last();
      if (current?.role === 'assistant') current.answered = true;
    },
    /** The source's own summary of everything so far, which its model read in place of those messages. */
    summarize(text) { if (text.trim()) summary = { text: text.trim(), after: entries.length }; },
    /** The person took back their latest messages in the source app. */
    dropTurns(count) {
      for (let left = count; left > 0; left -= 1) {
        const at = entries.findLastIndex(entry => entry.role === 'user');
        if (at < 0) break;
        entries = entries.slice(0, at);
      }
      if (summary) summary.after = Math.min(summary.after, entries.length);
    },
    /** @returns {{ messages: any[], summary: { text: string, after: number } | null }} */
    finish() {
      const messages = [];
      let after = 0;
      entries.forEach((entry, index) => {
        if (index === summary?.after) after = messages.length;
        const stamp = Number.isFinite(entry.at) ? { createdAt: entry.at } : {};
        if (entry.role === 'user') { messages.push({ role: 'user', content: entry.text, ...stamp }); return; }
        const calls = entry.calls.map(call => {
          const base = String(call.id ?? '').replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 100) || 'call';
          let id = base;
          for (let copy = 2; used.has(id); copy += 1) id = `${base}_${copy}`;
          used.add(id);
          return { ...call, saved: id };
        });
        messages.push({ role: 'assistant', content: entry.text, ...stamp, ...(calls.length ? { tool_calls: calls.map(call => ({
          id: call.saved, type: 'function', function: { name: call.name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64) || 'tool', arguments: JSON.stringify(shortenStrings(call.args ?? {})) } })) } : {}) });
        for (const call of calls) messages.push({ role: 'tool', tool_call_id: call.saved, content: shorten(results.get(call.id) ?? NO_RESULT, MAX_RESULT_CHARS) || '(no output)' });
      });
      if (summary && summary.after >= entries.length) after = messages.length;
      return { messages, summary: summary && { text: summary.text, after } };
    },
  };
}
