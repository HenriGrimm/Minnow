import { isQwen4ModelId, normalizeQwen4Effort } from './reasoning-effort.js';
import { samplerToCompletionFields } from './sampler-types.js';

export function qwen4SamplerPreset(modelId, thinking) {
  const smallQuant = /(?:^|[^a-z0-9])ud[-_]iq(?:1[-_][sm]|2[-_]xxs)(?![a-z0-9])/i.test(modelId);
  return {
    temperature: thinking ? 1 : 0.7,
    topP: thinking ? 0.95 : 0.8,
    topK: 20,
    minP: smallQuant ? 0.01 : 0,
    presencePenalty: thinking && !smallQuant ? 0 : 1.5,
    repetitionPenalty: 1,
  };
}

export function applyQwen4SamplerDefaults(body, modelId, thinking, replaceBaseline = false) {
  const baseline = samplerToCompletionFields(qwen4SamplerPreset('', true));
  const { max_tokens, ...defaults } = samplerToCompletionFields(qwen4SamplerPreset(modelId, thinking));
  for (const [key, value] of Object.entries(defaults)) {
    if (body[key] == null || (replaceBaseline && body[key] === baseline[key])) body[key] = value;
  }
}

function providerUrl(baseUrl) {
  try {
    return new URL(baseUrl);
  } catch {
    return null;
  }
}

// Both the renderer and the generation proxy sanitize requests. Accept the
// provider-native fields on the second pass so the conversion is idempotent.
export function rewriteQwen4Completion(body, provider, local, modelCapabilities) {
  if (!isQwen4ModelId(body.model)) return false;

  const url = providerUrl(provider.baseUrl);
  const host = url?.hostname ?? '';
  const id = provider.id ?? '';
  const llamaCpp = id === 'llama-cpp-local';
  const lmStudio = provider.apiKind === 'lm-studio-v0' ||
    (local && (/^lm-?studio(?:-|$)/i.test(id) || url?.port === '1234'));
  const ollama = /^ollama(?:-|$)/i.test(id) || (local && url?.port === '11434');
  const unsloth = /^unsloth(?:-|$)/i.test(id);
  const gateway = host === 'openrouter.ai' || host === 'ai-gateway.vercel.sh';
  const qwenCloud = host.endsWith('.qwencloudapi.com') || /^dashscope(?:-[a-z]+)?\.aliyuncs\.com$/.test(host);
  const useTemplate = local && !lmStudio && !ollama && !unsloth;
  const kwargs = { ...body.chat_template_kwargs };
  const thinking = body.enable_thinking ?? kwargs.enable_thinking;
  const rawEffort = body.reasoning_effort ?? body.reasoning?.effort ?? kwargs.reasoning_effort;
  const effort = normalizeQwen4Effort(rawEffort)
    ?? (body.reasoning?.enabled === false || body.thinking?.type === 'disabled' || thinking === false ? 'off'
      : thinking === true || body.thinking?.type === 'enabled' || body.reasoning?.enabled === true ? 'high' : undefined);

  applyQwen4SamplerDefaults(body, body.model, effort !== 'off');
  if (llamaCpp || lmStudio) {
    body.repeat_penalty ??= body.repetition_penalty;
    delete body.repetition_penalty;
  }
  if (ollama) {
    // Ollama's OpenAI endpoint exposes temperature, top_p and presence_penalty.
    delete body.top_k;
    delete body.min_p;
    delete body.repetition_penalty;
  }

  delete body.thinking;
  delete body.reasoning;
  delete body.reasoning_effort;
  delete body.enable_thinking;
  delete body.chat_template_kwargs;

  if (lmStudio) {
    const allowed = modelCapabilities?.reasoningAllowedOptions ?? [];
    if (effort === 'off' && (!allowed.length || allowed.includes('off'))) body.reasoning_effort = 'none';
    else if (effort && allowed.includes(effort)) body.reasoning_effort = effort;
    // For binary-only catalogs, letting the runtime use its On default avoids
    // sending a numeric tier the template can't honor.
  } else if (ollama) {
    if (effort) body.reasoning_effort = effort === 'off' ? 'none' : effort;
  } else if (unsloth) {
    if (effort) {
      body.enable_thinking = effort !== 'off';
      body.reasoning_effort = effort === 'off' ? 'none' : effort;
    }
  } else if (useTemplate) {
    if (effort) {
      kwargs.enable_thinking = effort !== 'off';
      kwargs.reasoning_effort = effort;
    }
    if (Object.keys(kwargs).length) body.chat_template_kwargs = kwargs;
  } else if (gateway) {
    if (effort) body.reasoning = { effort: effort === 'off' ? 'none' : effort };
  } else if (qwenCloud) {
    if (effort) body.enable_thinking = effort !== 'off';
    if (effort && effort !== 'off') body.reasoning_effort = effort;
  } else if (effort) {
    body.reasoning_effort = effort === 'off' ? 'none' : effort;
  }

  if ((useTemplate || lmStudio || ollama || unsloth || qwenCloud) && Array.isArray(body.messages)) {
    body.messages = body.messages.map((message) => {
      if (message?.role !== 'assistant' || typeof message.reasoning !== 'string') return message;
      const { reasoning, ...rest } = message;
      return { ...rest, reasoning_content: rest.reasoning_content || reasoning };
    });
  }
  if (!qwenCloud && !unsloth) delete body.preserve_thinking;
  return true;
}
