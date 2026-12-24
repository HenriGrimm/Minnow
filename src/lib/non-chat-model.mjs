/**
 * Many OpenAI-compatible catalogs (OpenAI itself, Mistral, Ollama, most
 * gateways) list embedding, image and speech models beside the chat models with
 * nothing but an id. These helpers name the ones that cannot hold a chat.
 */

/** Whole words of a model id, by what the model does instead of chatting. */
const NAME_PATTERNS = [
  ['embedding', /(?:^|[^a-z0-9])(?:embed|embedding|embeddings|embedder|bge|minilm)(?=$|[^a-z0-9])/],
  ['rerank', /(?:^|[^a-z0-9])(?:rerank|reranker)(?=$|[^a-z0-9])/],
  ['image', /(?:^|[^a-z0-9])(?:image|imagen|dall-e|dalle|stable-diffusion|sdxl)(?=$|[^a-z0-9])/],
  ['video', /(?:^|[^a-z0-9])(?:sora|veo)(?=$|[^a-z0-9])/],
  ['audio', /(?:^|[^a-z0-9])(?:tts|stt|whisper|transcribe|realtime)(?=$|[^a-z0-9])/],
  ['moderation', /(?:^|[^a-z0-9])moderation(?=$|[^a-z0-9])/],
];

/** Catalog `type` values for models that are never offered for chat. */
export const NON_CHAT_MODEL_TYPES = new Set([
  'embedding', 'embeddings', 'rerank', 'image', 'imagegen', 'video', 'audio', 'moderation',
]);

/** @param {Record<string, unknown>} row */
function outputModalities(row) {
  const architecture = row.architecture && typeof row.architecture === 'object'
    ? /** @type {Record<string, unknown>} */ (row.architecture)
    : null;
  const list = row.output_modalities ?? architecture?.output_modalities;
  return Array.isArray(list) && list.length ? list.map((value) => String(value).toLowerCase()) : null;
}

/**
 * What a catalog row that declares no `type` is for, or null for a chat model.
 * Declared output modalities decide; the name is only used without them.
 * @param {Record<string, unknown>} row
 * @returns {string | null}
 */
export function inferNonChatModelType(row) {
  const outputs = outputModalities(row);
  if (outputs) {
    if (outputs.includes('text')) return null;
    return ['image', 'video', 'audio'].find((kind) => outputs.includes(kind))
      ?? (outputs.some((kind) => kind.startsWith('embedding')) ? 'embedding' : null);
  }
  // Only the model's own name counts, not the publisher in front of it.
  const name = String(row.id ?? '').toLowerCase().split('/').pop() ?? '';
  return NAME_PATTERNS.find(([, pattern]) => pattern.test(name))?.[0] ?? null;
}
