/**
 * Upstream LLM fetch with undici timeouts disabled.
 *
 * Node's built-in fetch (undici) defaults to a 300s body idle timeout between
 * chunks. LM Studio and other local providers can pause longer than that during
 * reasoning or slow token generation. Minnow enforces its own idle/max limits
 * in upstream.js via AbortController — undici must not cut the stream early.
 */

import { Agent, request } from 'undici';
import { isLocalProviderHostname } from '../providers/provider-host.js';

/** Shared dispatcher for all generation upstream requests. */
const upstreamAgent = new Agent({
  bodyTimeout: 0,
  headersTimeout: 0,
  connectTimeout: 60_000,
});

/**
 * Fetch helper for provider chat/completions streams.
 *
 * @param {string | URL} url
 * @param {RequestInit} init
 * @returns {Promise<Response>}
 */
export function upstreamFetch(url, init = {}) {
  return fetch(url, { ...init, dispatcher: upstreamAgent });
}

/** The managed llama.cpp child expects a server HTTP client on loopback. */
export async function llamaServerFetch(url, init = {}) {
  const target = new URL(url);
  if (target.protocol !== 'http:' || !isLocalProviderHostname(target.hostname)) {
    throw new Error('The managed llama.cpp endpoint must be HTTP on loopback');
  }
  const result = await request(target, { ...init, dispatcher: upstreamAgent });
  const noBody = init.method === 'HEAD' || [204, 205, 304].includes(result.statusCode);
  if (noBody) await result.body.dump();
  return new Response(noBody ? null : result.body.body, {
    status: result.statusCode,
    headers: result.headers,
  });
}

/** @internal Test hook — verify undici is not enforcing short body timeouts. */
export function getUpstreamAgentForTests() {
  return upstreamAgent;
}
