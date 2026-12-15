/**
 * Model servers setup looks for on this computer. The tool server probes them
 * (GET /api/providers/local-probe): a probe from the page would log a refused
 * connection in devtools for every server that is not running, and LM Studio
 * answers a page only when its CORS switch is on.
 */
export const LOCAL_PROVIDER_TARGETS = Object.freeze([
  Object.freeze({ id: 'lm-studio-local', label: 'LM Studio', baseUrl: 'http://localhost:1234', apiKind: 'lm-studio-v0', modelsPath: '/api/v0/models' }),
  Object.freeze({ id: 'ollama-local', label: 'Ollama', baseUrl: 'http://localhost:11434', apiKind: 'openai-v1', modelsPath: '/v1/models' }),
  Object.freeze({ id: 'llama-cpp-local', label: 'llama.cpp', baseUrl: 'http://127.0.0.1:8085', apiKind: 'openai-v1', modelsPath: '/v1/models' }),
]);
