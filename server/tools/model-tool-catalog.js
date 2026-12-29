/** Agent tool schemas for providers and local models; handlers live in server/models/agent-tools.js. */
import { PROVIDER_PRESETS, SETTINGS_LOCAL_PRESETS } from '../../src/providers/preset-catalog.mjs';

export const MODEL_READ_TOOLS = ['provider_list', 'model_list', 'model_search'];
export const MODEL_WRITE_TOOLS = [
  'provider_add', 'provider_update', 'provider_remove',
  'model_download', 'model_configure', 'model_start', 'model_stop',
];

const providerId = { type: 'string', description: 'Provider id from provider_list' };
const model = { type: 'string', description: 'Local model id from model_list (its repository or file name also works when only one model matches)' };
const name = { type: 'string', description: 'Name shown in the model picker' };
const baseUrl = { type: 'string', description: 'Server address without the /v1 path, e.g. "https://api.example.com" or "http://localhost:8000"' };
const api = { type: 'string', enum: ['openai-v1', 'anthropic-v1', 'lm-studio-v0'], description: 'API the server speaks (default openai-v1)' };
const auth = { type: 'string', enum: ['bearer', 'x-api-key', 'api-key'], description: 'How the key is sent, if the server needs one (default bearer)' };
const enabled = { type: 'boolean', description: 'false hides its models from the picker' };

const definitions = [
  ['provider_list', 'List providers',
    'List the model providers set up in Minnow: address, API, whether they are on and whether a key is saved. Pass id to connect to one and list the models it offers.',
    { id: providerId, query: { type: 'string', description: 'With id: only models whose id contains this' } }, []],
  ['provider_add', 'Add provider',
    'Add a model provider from a preset or by address, then test it. Never ask for or accept an API key: the user types it in Models → Providers. Only when the user asks. The user approves it first unless the chat has Full access.',
    {
      preset: { type: 'string', enum: [...PROVIDER_PRESETS, ...SETTINGS_LOCAL_PRESETS].map((row) => row.id), description: 'Known service; fills in the address, API and key style' },
      id: { type: 'string', description: 'Short id, lowercase letters, digits and dashes. Defaults to the preset or the name' },
      name, base_url: baseUrl, api, auth,
    }, []],
  ['provider_update', 'Edit provider',
    'Change a provider: its name, address, API, key style, or turn it on or off. Moving it to a different server removes the saved key, so the user enters it again. Needs the user’s approval unless the chat has Full access.',
    { id: providerId, name, base_url: baseUrl, api, auth, enabled }, ['id']],
  ['provider_remove', 'Remove provider',
    'Remove a provider and its saved key. Needs the user’s approval unless the chat has Full access.',
    { id: providerId }, ['id']],
  ['model_list', 'List local models',
    'List models downloaded to this computer, which are running, their saved settings, downloads in progress, and the model new chats start with.',
    {}, []],
  ['model_search', 'Find models to download',
    'Search Hugging Face for models that run on this computer, or pass repo to list one repository’s downloadable files with sizes.',
    {
      query: { type: 'string', description: 'Search words' },
      repo: { type: 'string', description: 'Repository "owner/name"' },
      format: { type: 'string', enum: ['gguf', 'mlx'], description: 'gguf (default) or mlx (Apple silicon)' },
    }, []],
  ['model_download', 'Download model',
    'Download a model from Hugging Face in the background; follow it with model_list. Pick a file with model_search first so the size is known. Pass cancel to stop a download. Needs the user’s approval unless the chat has Full access.',
    {
      repo: { type: 'string', description: 'Repository "owner/name"' },
      file: { type: 'string', description: 'GGUF file name from model_search' },
      quant: { type: 'string', description: 'Quantization to pick when file is left out, e.g. "Q4_K_M"' },
      format: { type: 'string', enum: ['gguf', 'mlx'] },
      cancel: { type: 'string', description: 'Download id to cancel' },
    }, []],
  ['model_configure', 'Configure model',
    'Save settings for a local model, or set the model new chats start with. Only the settings you pass change; null puts one back to automatic. Load settings apply the next time the model starts.',
    {
      model: { type: 'string', description: 'Local model id from model_list. With provider: a model id that provider offers' },
      provider: { type: 'string', description: 'Provider id, only with use_for_new_chats for a model that is not local' },
      context_tokens: { type: ['integer', 'null'], description: 'Context size in tokens' },
      gpu_layers: { type: ['integer', 'null'], description: 'Layers kept on the graphics card' },
      parallel: { type: ['integer', 'null'], description: 'Requests served at once' },
      threads: { type: ['integer', 'null'], description: 'CPU threads' },
      unload_after_minutes: { type: ['integer', 'null'], description: 'Unload after this long unused' },
      temperature: { type: ['number', 'null'] },
      top_p: { type: ['number', 'null'] },
      top_k: { type: ['integer', 'null'] },
      min_p: { type: ['number', 'null'] },
      repetition_penalty: { type: ['number', 'null'] },
      max_tokens: { type: ['integer', 'null'], description: 'Longest reply in tokens' },
      use_for_new_chats: { type: 'boolean', description: 'true makes this the model new chats start with' },
    }, ['model']],
  ['model_start', 'Start model',
    'Load a downloaded model so chats can use it. Returns once it is ready, or says it is still loading; check model_list.',
    { model }, ['model']],
  ['model_stop', 'Stop model',
    'Unload a running local model and free its memory.',
    { model }, ['model']],
];

/** @type {import('../../src/tools/definitions').ToolDefinition[]} */
export const MODEL_TOOLS = definitions.map(([id, label, description, properties, required]) => ({
  id,
  label,
  description,
  category: 'agents',
  serverRequired: true,
  definition: {
    type: 'function',
    function: { name: id, description, parameters: { type: 'object', properties, required } },
  },
}));
