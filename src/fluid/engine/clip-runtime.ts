/**
 * One clip's data and uploads, from the first frame to the frozen storyboard.
 * The recording session fills it; the engine plans, previews and freezes it.
 */

import {
  buildStoryboard,
  planStoryboard,
  type FluidCandidate,
  type FluidEvent,
  type FluidLowresFrame,
  type FluidMotionSpan,
  type FluidPlan,
  type FluidPointerSample,
  type FluidSegment,
  type FluidSourceInfo,
  type FluidDetail,
} from '../../lib/fluid-storyboard.mjs';
import type { FluidPlanPreview, FluidPlanRequest, FluidStagedClip } from '../types';
import { frameRoute, mediaUrl, videoRoute, type FluidClipApi } from './api';
import { FrameStore } from './frame-store';
import {
  assetIdFor,
  keyframeKey,
  motionKey,
  readPalette,
  renderKeyframe,
  renderSheet,
  type RenderPalette,
} from './render';
import { UploadQueue, VideoUploader, withRetry } from './upload-queue';

interface Render {
  blob: Promise<Blob>;
  url?: string;
  assetId?: Promise<string>;
}

export class ClipRuntime {
  readonly clipId: string;
  readonly chatId: string;
  source: FluidSourceInfo;
  detail: FluidDetail;
  readonly queue: UploadQueue;
  readonly assetQueue: UploadQueue;
  readonly frames: FrameStore;
  readonly video: VideoUploader;
  readonly candidates: FluidCandidate[] = [];
  readonly lowres: FluidLowresFrame[] = [];
  readonly events: FluidEvent[] = [];
  readonly pointer: FluidPointerSample[] = [];
  motion: FluidMotionSpan[] = [];
  segments: FluidSegment[] = [];
  transcriptSource: 'stream' | 'batch' | 'none' = 'none';
  durationMs = 0;
  staged: FluidStagedClip | null = null;
  /** The manifest PATCH after Stop, and any later transcript PATCH, in order. */
  private saving: Promise<void> = Promise.resolve();
  private saveError: unknown = null;
  private readonly renders = new Map<string, Render>();
  private readonly refinedListeners = new Set<(segments: FluidSegment[]) => void>();
  private refined = false;
  private userEditedTranscript = false;
  private palette: RenderPalette | null = null;
  private released = false;

  constructor(readonly api: FluidClipApi, init: { clipId: string; chatId: string; source: FluidSourceInfo; detail: FluidDetail }) {
    this.clipId = init.clipId;
    this.chatId = init.chatId;
    this.source = init.source;
    this.detail = init.detail;
    this.queue = new UploadQueue({ concurrency: 2 });
    this.assetQueue = new UploadQueue({ concurrency: 2 });
    this.frames = new FrameStore(this.clipId, api, this.queue);
    this.video = new VideoUploader({ fetch: api.fetch, url: videoRoute(this.clipId) });
  }

  /** Writes everything recorded once the frames it names are on the server. */
  saveManifest(): void {
    this.enqueueSave(async () => {
      await this.queue.idle();
      const uploaded = (kind: 'frame' | 'lowres', t: number) => this.queue.isDone(`upload:${kind}:${t}`);
      await withRetry(() => this.api.patch(this.clipId, {
        state: 'ready',
        detail: this.detail,
        durationMs: this.durationMs,
        source: this.source,
        // A frame whose upload failed for good is left out rather than named and missing.
        candidates: this.candidates.filter(candidate => uploaded('frame', candidate.t)),
        lowres: this.lowres.filter(frame => uploaded('lowres', frame.t)),
        motion: this.motion,
        segments: this.segments,
        transcriptSource: this.transcriptSource,
        events: this.events,
        pointer: this.pointer,
      }));
    });
  }

  /** A better transcript arrived after Stop. Ignored once the user has edited the words. */
  applyRefined(segments: FluidSegment[], source: 'stream' | 'batch'): void {
    if (this.refined || this.released || this.userEditedTranscript) return;
    this.refined = true;
    this.segments = segments;
    this.transcriptSource = source;
    if (this.staged) {
      this.staged.segments = segments;
      this.staged.transcriptSource = source;
    }
    this.enqueueSave(() => withRetry(() => this.api.patch(this.clipId, { segments, transcriptSource: source })).then(() => undefined));
    for (const listener of this.refinedListeners) listener(segments);
    this.refinedListeners.clear();
  }

  onSegmentsRefined(listener: (segments: FluidSegment[]) => void): () => void {
    if (this.refined) return () => undefined;
    this.refinedListeners.add(listener);
    return () => this.refinedListeners.delete(listener);
  }

  stage(): FluidStagedClip {
    const staged: FluidStagedClip = {
      clipId: this.clipId,
      chatId: this.chatId,
      source: this.source,
      durationMs: this.durationMs,
      candidates: this.candidates.slice(),
      lowres: this.lowres.slice(),
      motion: this.motion.slice(),
      segments: this.segments.slice(),
      transcriptSource: this.transcriptSource,
      events: this.events.slice(),
      pointer: this.pointer.slice(),
      videoUrl: this.video.uploadedChunks > 0 || this.video.failed === null ? mediaUrl(videoRoute(this.clipId)) : null,
      frameUrl: async (t, kind) => this.frames.url(kind, t, (k, at) => mediaUrl(frameRoute(this.clipId, k, at))),
      onSegmentsRefined: listener => this.onSegmentsRefined(listener),
    };
    this.staged = staged;
    return staged;
  }

  plan(clip: FluidStagedClip, request: FluidPlanRequest): FluidPlan {
    return planStoryboard({
      durationMs: clip.durationMs,
      width: clip.source.width,
      height: clip.source.height,
      detail: request.quality,
      candidates: clip.candidates,
      lowres: clip.lowres,
      motion: clip.motion,
      segments: request.segments ?? clip.segments,
      events: clip.events,
      pointer: clip.pointer,
      ...(request.removed ? { removed: request.removed } : {}),
      vision: request.vision,
    });
  }

  async preview(plan: FluidPlan): Promise<FluidPlanPreview> {
    const keyframes = await Promise.all(plan.keyframes.map(keyframe => this.urlFor(this.keyframeRender(keyframe))));
    const motion = await Promise.all(plan.motion.map(entry => this.urlFor(this.motionRender(entry))));
    return { keyframes, motion };
  }

  async freeze(clip: FluidStagedClip, plan: FluidPlan, request: FluidPlanRequest): Promise<{ storyboard: string }> {
    if (request.segments) this.userEditedTranscript = true;
    await this.saving;
    if (this.saveError) {
      // Retry the manifest once more before giving up on the send.
      this.saveError = null;
      this.saveManifest();
      await this.saving;
      if (this.saveError) throw this.saveError;
    }
    const keyframeIds = await Promise.all(plan.keyframes.map(keyframe => this.upload(this.keyframeRender(keyframe))));
    const motionIds = await Promise.all(plan.motion.map(entry => this.upload(this.motionRender(entry))));
    await this.assetQueue.idle();
    const failed = this.assetQueue.failures.find(failure => [...keyframeIds, ...motionIds].some(id => failure.key === `asset:${id}`) && !this.assetQueue.isDone(failure.key));
    if (failed) throw failed.error instanceof Error ? failed.error : new Error('Could not upload the recording images');
    const edits: Parameters<FluidClipApi['patch']>[1] = {};
    if (request.quality !== this.detail) edits.detail = request.quality;
    if (request.segments) {
      edits.segments = request.segments;
      edits.transcriptEdited = true;
    }
    if (Object.keys(edits).length) {
      await withRetry(() => this.api.patch(this.clipId, edits));
      if (edits.detail) this.detail = edits.detail;
    }
    const storyboard = buildStoryboard(plan, {
      clipId: this.clipId,
      source: clip.source,
      durationMs: clip.durationMs,
      detail: request.quality,
      assets: { keyframes: keyframeIds, motion: motionIds },
    });
    const hash = await withRetry(() => this.api.putStoryboard(this.clipId, storyboard));
    return { storyboard: hash };
  }

  /** Revokes every object URL and drops in-memory frames and renders. */
  release(): void {
    if (this.released) return;
    this.released = true;
    for (const render of this.renders.values()) if (render.url) URL.revokeObjectURL(render.url);
    this.renders.clear();
    this.frames.release();
    this.refinedListeners.clear();
  }

  private enqueueSave(task: () => Promise<void>): void {
    this.saving = this.saving.then(task).then(() => {
      this.saveError = null;
    }, (error: unknown) => {
      this.saveError = error;
    });
  }

  private paletteNow(): RenderPalette {
    this.palette ??= readPalette();
    return this.palette;
  }

  private async bitmap(kind: 'frame' | 'lowres', t: number): Promise<ImageBitmap | null> {
    try {
      return await createImageBitmap(await this.frames.blob(kind, t));
    } catch {
      return null;
    }
  }

  private keyframeRender(keyframe: FluidPlanForRender['keyframes'][number]): Render {
    const key = keyframeKey(keyframe);
    let render = this.renders.get(key);
    if (!render) {
      const blob = (async () => {
        const image = await this.bitmap('frame', keyframe.t);
        if (!image) throw new Error(`Frame ${keyframe.t} is missing`);
        try {
          return await renderKeyframe(image, keyframe, this.paletteNow());
        } finally {
          image.close();
        }
      })();
      render = { blob };
      this.renders.set(key, render);
      blob.catch(() => this.renders.delete(key));
    }
    return render;
  }

  private motionRender(entry: FluidPlanForRender['motion'][number]): Render {
    const key = motionKey(entry);
    let render = this.renders.get(key);
    if (!render) {
      const blob = (async () => {
        const images = await Promise.all(entry.frames.map(t => this.bitmap('lowres', t)));
        try {
          return await renderSheet(images, entry, this.paletteNow());
        } finally {
          for (const image of images) image?.close();
        }
      })();
      render = { blob };
      this.renders.set(key, render);
      blob.catch(() => this.renders.delete(key));
    }
    return render;
  }

  private async urlFor(render: Render): Promise<string> {
    const blob = await render.blob;
    render.url ??= URL.createObjectURL(blob);
    return render.url;
  }

  /** Queues the asset unless it is already up (or queued); a failed one is queued again. */
  private async upload(render: Render): Promise<string> {
    const blob = await render.blob;
    render.assetId ??= assetIdFor(blob);
    const assetId = await render.assetId;
    this.assetQueue.add({ key: `asset:${assetId}`, run: () => this.api.putAsset(this.clipId, assetId, blob) });
    return assetId;
  }
}

type FluidPlanForRender = FluidPlan;
