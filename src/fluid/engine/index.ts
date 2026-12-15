/**
 * Fluid's capture engine: the only module the composer UI talks to.
 * Lazy-loaded on the first press; nothing here runs until then.
 */

import type { FluidPlan } from '../../lib/fluid-storyboard.mjs';
import { FluidStartError, type FluidEngine, type FluidPlanRequest, type FluidStagedClip } from '../types';
import { createClipApi, type FluidClipApi } from './api';
import { ClipRuntime } from './clip-runtime';
import { FluidRecording } from './session';

export interface FluidEngineOptions {
  /** The in-window shortcut, registered globally while recording so it can stop from anywhere. */
  stopAccelerator?: () => string | undefined;
  /** Tests inject a fake transport. */
  api?: FluidClipApi;
}

export interface FluidEngineWithRelease extends FluidEngine {
  /** Revokes the clip's object URLs and drops its in-memory frames (after send or discard). */
  release: (clipId: string) => void;
}

export function createFluidEngine(options: FluidEngineOptions = {}): FluidEngineWithRelease {
  const api = options.api ?? createClipApi();
  const runtimes = new Map<string, ClipRuntime>();
  let active: FluidRecording | null = null;

  const runtimeFor = (clip: FluidStagedClip): ClipRuntime => {
    const runtime = runtimes.get(clip.clipId);
    if (runtime) return runtime;
    // A clip staged by an earlier engine: frames come from the server.
    const adopted = new ClipRuntime(api, { clipId: clip.clipId, chatId: clip.chatId, source: clip.source, detail: 'standard' });
    adopted.durationMs = clip.durationMs;
    runtimes.set(clip.clipId, adopted);
    return adopted;
  };

  return {
    async listSources() {
      const bridge = typeof window !== 'undefined' ? window.minnow?.fluid : undefined;
      if (!bridge) return null;
      return bridge.listSources({ thumbnails: true });
    },

    async start(chatId, choice) {
      if (active) throw new FluidStartError('busy', 'Another recording is running.');
      const bridge = typeof window !== 'undefined' ? window.minnow?.fluid ?? null : null;
      const recording = await FluidRecording.start(chatId, choice, {
        api,
        bridge,
        ...(options.stopAccelerator ? { stopAccelerator: options.stopAccelerator } : {}),
      });
      active = recording;
      runtimes.set(recording.clipId, recording.runtime);
      const stop = recording.stop.bind(recording);
      const discard = recording.discard.bind(recording);
      // The engine is free again once the recording has stopped or been thrown away.
      recording.stop = () => stop().finally(() => {
        if (active === recording) active = null;
      });
      recording.discard = () => discard().finally(() => {
        if (active === recording) active = null;
        runtimes.delete(recording.clipId);
      });
      return recording;
    },

    plan(clip: FluidStagedClip, request: FluidPlanRequest): FluidPlan {
      return runtimeFor(clip).plan(clip, request);
    },

    preview(clip, plan) {
      return runtimeFor(clip).preview(plan);
    },

    freeze(clip, plan, request) {
      return runtimeFor(clip).freeze(clip, plan, request);
    },

    async discard(clipId) {
      if (active?.clipId === clipId) {
        await active.discard();
        return;
      }
      const runtime = runtimes.get(clipId);
      runtimes.delete(clipId);
      runtime?.release();
      await api.remove(clipId);
    },

    release(clipId) {
      runtimes.get(clipId)?.release();
      runtimes.delete(clipId);
    },
  };
}
