/**
 * Client for `/api/fluid/*` (server/fluid). JSON calls go through the app's
 * fetch, which adds the session header; URLs handed to `<img>` and `<video>`
 * carry the token in the query string, since those cannot set headers.
 */

import { withSessionToken } from '../../api/session-token';
import type {
  FluidClipManifest,
  FluidCreateClipRequest,
  FluidPatchClipRequest,
  FluidStoryboard,
} from '../../lib/fluid-storyboard.mjs';
import { UploadError, type FetchLike } from './upload-queue';

const ROOT = '/api/fluid/clips';

export function clipUrl(clipId: string): string {
  return `${ROOT}/${encodeURIComponent(clipId)}`;
}

export function frameRoute(clipId: string, kind: 'frame' | 'lowres', t: number): string {
  return `${clipUrl(clipId)}/frames/${Math.round(t)}?kind=${kind}`;
}

export function videoRoute(clipId: string): string {
  return `${clipUrl(clipId)}/video`;
}

export function assetRoute(clipId: string, assetId: string): string {
  return `${clipUrl(clipId)}/assets/${encodeURIComponent(assetId)}`;
}

/** For `<img src>` / `<video src>`. */
export function mediaUrl(route: string): string {
  return withSessionToken(route);
}

async function errorFrom(response: Response, fallback: string): Promise<UploadError> {
  const body = (await response.json().catch(() => null)) as { error?: unknown } | null;
  const detail = typeof body?.error === 'string'
    ? body.error
    : typeof (body?.error as { message?: unknown } | undefined)?.message === 'string'
      ? String((body!.error as { message: string }).message)
      : '';
  return new UploadError(detail || `${fallback} (HTTP ${response.status})`, response.status);
}

async function call(fetchImpl: FetchLike, url: string, init: RequestInit, fallback: string): Promise<Response> {
  let response: Response;
  try {
    response = await fetchImpl(url, init);
  } catch (error) {
    throw new UploadError(error instanceof Error ? error.message : String(error), 0);
  }
  if (!response.ok) throw await errorFrom(response, fallback);
  return response;
}

export interface FluidClipApi {
  create: (body: FluidCreateClipRequest) => Promise<FluidClipManifest>;
  patch: (clipId: string, body: FluidPatchClipRequest) => Promise<FluidClipManifest>;
  remove: (clipId: string) => Promise<void>;
  putFrame: (clipId: string, kind: 'frame' | 'lowres', t: number, blob: Blob) => Promise<void>;
  putAsset: (clipId: string, assetId: string, blob: Blob) => Promise<void>;
  putStoryboard: (clipId: string, storyboard: FluidStoryboard) => Promise<string>;
  getFrame: (clipId: string, kind: 'frame' | 'lowres', t: number) => Promise<Blob>;
  fetch: FetchLike;
}

export function createClipApi(fetchImpl: FetchLike = (input, init) => fetch(input, init)): FluidClipApi {
  const json = (method: string, body: unknown): RequestInit => ({
    method,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return {
    fetch: fetchImpl,
    async create(body) {
      const response = await call(fetchImpl, ROOT, json('POST', body), 'Could not start the recording');
      const payload = (await response.json()) as { clip?: FluidClipManifest };
      if (!payload?.clip?.clipId) throw new UploadError('The server did not return a clip', 500);
      return payload.clip;
    },
    async patch(clipId, body) {
      const response = await call(fetchImpl, clipUrl(clipId), json('PATCH', body), 'Could not save the recording');
      const payload = (await response.json()) as { clip?: FluidClipManifest };
      return payload.clip as FluidClipManifest;
    },
    async remove(clipId) {
      try {
        await call(fetchImpl, clipUrl(clipId), { method: 'DELETE' }, 'Could not delete the recording');
      } catch (error) {
        if (error instanceof UploadError && error.status === 404) return;
        throw error;
      }
    },
    async putFrame(clipId, kind, t, blob) {
      await call(fetchImpl, frameRoute(clipId, kind, t), {
        method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, body: blob,
      }, 'Could not upload a frame');
    },
    async putAsset(clipId, assetId, blob) {
      await call(fetchImpl, assetRoute(clipId, assetId), {
        method: 'PUT', headers: { 'Content-Type': 'image/jpeg' }, body: blob,
      }, 'Could not upload an image');
    },
    async putStoryboard(clipId, storyboard) {
      const response = await call(fetchImpl, `${clipUrl(clipId)}/storyboard`, json('PUT', storyboard), 'Could not save the storyboard');
      const payload = (await response.json()) as { hash?: unknown };
      if (typeof payload?.hash !== 'string') throw new UploadError('The server did not return a storyboard hash', 500);
      return payload.hash;
    },
    async getFrame(clipId, kind, t) {
      const response = await call(fetchImpl, frameRoute(clipId, kind, t), { method: 'GET' }, 'Could not load a frame');
      return response.blob();
    },
  };
}
