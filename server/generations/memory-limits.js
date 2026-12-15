/** Fixed host RAM budgets; overflow fails explicitly rather than truncating replay. */
export const GENERATION_REPLAY_BYTES = 32 * 1024 * 1024;
/**
 * In-process generations (`persist: false`) are read live by the server runner
 * and never checkpointed. Long local reasoning plus a large tool call can pass
 * 32 MiB of SSE well inside a 131k-token output budget; the 512 MiB aggregate
 * cap still bounds the host.
 */
export const GENERATION_REPLAY_BYTES_EPHEMERAL = 128 * 1024 * 1024;
export const GENERATION_REQUEST_BYTES = 32 * 1024 * 1024;
export const GENERATIONS_TOTAL_BYTES = 512 * 1024 * 1024;
export const GENERATIONS_MAX_COUNT = 1024;
export const SUBSCRIBER_BACKLOG_BYTES = 4 * 1024 * 1024;
export const SUBSCRIBER_STALL_MS = 30_000;
export const SUBSCRIBERS_MAX_COUNT = 128;
export const CHUNK_OVERHEAD_BYTES = 256;
/**
 * Small SSE reads (one per token on a local server) are merged into slabs of
 * about this size, so a retained reply costs its bytes plus one overhead per
 * slab rather than one per token.
 */
export const REPLAY_SLAB_BYTES = 64 * 1024;
export const GENERATION_OVERHEAD_BYTES = 512;
export const REPLAY_LIMIT_MESSAGE = 'Reply stopped because the generation replay memory limit was reached. Start a new turn with a smaller output budget.';
export const CHECKPOINT_LIMIT_MESSAGE = 'Saved reply exceeds the available replay memory budget; its content was not loaded.';
