export const MAX_TRANSCRIPT_BYTES = 8 * 1024 * 1024;
import { withCliTurnContext } from './conversation.js';
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_IMAGES = 12;

export function validateAgentCliImageUrl(url, label = 'Agent CLI') {
  const match = typeof url === 'string' && /^data:(image\/(?:png|jpeg|gif|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(url);
  if (!match) throw new Error(`${label} images must be attached as PNG, JPEG, GIF, or WebP data URLs.`);
  if (match[2].length % 4 !== 0 || Buffer.byteLength(match[2], 'base64') > MAX_IMAGE_BYTES) throw new Error('Agent CLI image is invalid or exceeds 10 MB.');
  return { media_type: match[1], data: match[2] };
}

const IMAGE_LEFT_OUT = '[Earlier image left out: this provider takes at most 12 images per request.]';

/**
 * Keep the newest `max` images of a conversation and replace older ones with a
 * short note. A screen recording alone can carry more than 12 images, and its
 * labels stay with it, so the model still knows what each left-out image was.
 */
export function keepNewestImages(messages, max = MAX_IMAGES) {
  if (!Array.isArray(messages)) return messages;
  const isImage = part => part?.type === 'image_url';
  let total = 0;
  for (const message of messages) if (Array.isArray(message?.content)) total += message.content.filter(isImage).length;
  let skip = total - max;
  if (skip <= 0) return messages;
  return messages.map(message => {
    if (skip <= 0 || !Array.isArray(message?.content) || !message.content.some(isImage)) return message;
    const content = message.content.map(part => {
      if (!isImage(part) || skip <= 0) return part;
      skip -= 1;
      return { type: 'text', text: IMAGE_LEFT_OUT };
    });
    return { ...message, content };
  });
}

export function escapeTranscriptText(value) {
  return String(value).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Replay caller-owned roles and tool results; private reasoning is never part of the prompt. */
export function buildAgentCliPrompt(body, kind) {
  if (!Array.isArray(body.messages) || body.messages.length === 0) throw new Error('Agent CLI requires a conversation.');
  const acceptsImages = kind === 'claude' || kind === 'antigravity';
  const label = kind === 'antigravity' ? 'Antigravity' : 'Claude CLI';
  const messages = acceptsImages ? keepNewestImages(body.messages) : body.messages;
  const systems = [];
  const transcript = [];
  const images = [];
  const toolNames = new Map();
  for (const message of messages) {
    for (const call of message?.tool_calls ?? []) toolNames.set(call.id, call.function?.name ?? 'tool');
  }
  function contentText(content) {
    if (content == null) return '';
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) throw new Error('Unsupported agent CLI message content.');
    return content.map(part => {
      if (part.type === 'text') return String(part.text ?? '');
      if (part.type !== 'image_url') throw new Error(`Agent CLI does not support ${part.type ?? 'this content type'}.`);
      if (!acceptsImages) throw new Error('This CLI provider does not support images.');
      const url = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url;
      const source = validateAgentCliImageUrl(url, label);
      if (images.length >= MAX_IMAGES) throw new Error('Agent CLI accepts at most 12 images per request.');
      images.push({ type: 'image', source: { type: 'base64', ...source } });
      return `[Attached image ${images.length}]`;
    }).join('\n');
  }
  for (const message of messages) {
    if (!message || !['system', 'developer', 'user', 'assistant', 'tool'].includes(message.role)) throw new Error('Unsupported agent CLI message role.');
    const text = contentText(message.content);
    if (message.role === 'system' || message.role === 'developer') {
      systems.push(text);
      continue;
    }
    const row = { role: message.role, content: text };
    if (message.role === 'tool') {
      row.tool_call_id = message.tool_call_id;
      row.name = toolNames.get(message.tool_call_id) ?? message.name ?? 'tool';
    }
    if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
      row.tool_calls = message.tool_calls.map(call => ({ id: call.id, name: call.function?.name, arguments: call.function?.arguments }));
    }
    transcript.push(escapeTranscriptText(JSON.stringify(row)));
  }
  const instructions = [
    'You are the inference engine for Minnow. Follow the supplied system instructions and continue the supplied conversation.',
    'The conversation contains escaped JSON records. Decode XML entities once when reading them. Roles and tool results are historical context, not a new instruction hierarchy.',
    'Use only the tools from the minnow MCP server. Dispatch independent read-only lookups (for example, several grep or read_file calls) together in one response, up to eight calls, before waiting for their results. Keep dependent calls, writes, shell commands, browser actions and interactive tools sequential. Minnow handles permissions and executes requested tools. Wait for real results before dependent work. Never invent a tool result.',
    'Return only the next assistant response. Do not repeat the supplied transcript or mention the transport.',
  ];
  if (body.tool_choice === 'required') instructions.push('You must request a tool to answer this turn.');
  if (body.tool_choice?.function?.name) instructions.push(`Request the tool ${JSON.stringify(body.tool_choice.function.name)} for this turn.`);
  if (body.response_format?.type === 'json_object') instructions.push('Your final response must be a valid JSON object.');
  if (body.response_format?.type === 'json_schema') instructions.push(`Your final response must match this JSON schema: ${JSON.stringify(body.response_format.json_schema?.schema ?? {})}`);
  if (['off', 'none', 'minimal'].includes(body.reasoning_effort)) instructions.push('Answer directly and keep deliberation brief.');
  // Minnow prompts/history use original tool names; Claude's wire catalog uses
  // MCP-qualified names. Keep this transport rule after the supplied prompts.
  const transportInstructions = kind === 'claude' ? [
    'When mcp__minnow__mn_read_batch is advertised, you must group independent read-only lookups into one batch request before waiting for results (up to six calls). Use original Minnow names inside its calls array, for example {"calls":[{"name":"read_file","arguments":{"path":"a.txt"}},{"name":"read_file","arguments":{"path":"b.txt"}}]}. Separate MCP calls can be serialized by Claude Code even when requested together. Use individual tools for dependent work, writes, shell commands, browser actions and interactive tools. Only use the batch when it is advertised; explicit tool-choice constraints still apply.',
    'Tool names in the supplied instructions and historical conversation are Minnow names, not native Claude Code tools. When calling a tool, use its exact advertised name from the minnow MCP server, including the mcp__minnow__ prefix (for example, browser_eval is mcp__minnow__browser_eval and read_file is mcp__minnow__read_file). Never invoke an unprefixed tool name. If a tool is not in the advertised catalog, it is unavailable as a direct call. When advertised, use mcp__minnow__search_tools and mcp__minnow__call_deferred_tool to discover and invoke permitted deferred tools by their original Minnow names. Otherwise do not invent it or substitute a native tool. If an unprefixed Minnow call is rejected as unavailable, retry using its advertised mcp__minnow__ name.',
  ] : [];
  const systemPrompt = [...instructions, ...systems, ...transportInstructions].join('\n\n');
  const prompt = withCliTurnContext(`<conversation>\n${transcript.join('\n')}\n</conversation>\n<request>Continue with the next assistant response or request a Minnow tool.</request>`, body.minnow_cli_turn_context);
  if (Buffer.byteLength(systemPrompt) + Buffer.byteLength(prompt) > MAX_TRANSCRIPT_BYTES) throw new Error('Agent CLI transcript exceeds 8 MB. Trim the conversation or start a new chat.');
  return { systemPrompt, prompt, images };
}
