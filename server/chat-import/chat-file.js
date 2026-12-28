/**
 * A chat written down for Minnow by the assistant it was held with. For chats that
 * live on a website, such as a project conversation on claude.ai, this is the way out:
 * the assistant there can read its conversation, and Minnow cannot.
 *
 * JSONL: `{"type":"minnow-chat","version":1,"title","source"}`, then an optional
 * `{"type":"summary","text"}` and `{"type":"message","role","text","at"}` lines.
 */
import { readRecords } from './lines.js';
import { createTranscriptBuilder } from './transcript.js';

export const recognizes = record => record.type === 'minnow-chat';

export async function read(file) {
  const transcript = createTranscriptBuilder();
  let title = '', source = '', handover = '';
  for await (const record of readRecords(file)) {
    if (recognizes(record)) { title = String(record.title ?? ''); source = String(record.source ?? ''); }
    if (record.type === 'summary') handover = String(record.text ?? '').trim();
    if (record.type !== 'message' || typeof record.text !== 'string') continue;
    const at = Date.parse(record.at);
    if (record.role === 'user') transcript.user(record.text, at);
    if (record.role === 'assistant') transcript.assistant(record.text, at);
  }
  // This summary adds to the messages; unlike a compaction it does not stand in for any of them.
  return { title, source, cwd: '', model: '', messages: transcript.finish().messages, summary: handover ? { text: handover, after: 0 } : null };
}
