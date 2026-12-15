/**
 * One recording, from the press to Stop: the display stream, the mic, the
 * playback video, the sampler, words, and the shell's context events, all
 * stamped on one clip clock that leaves paused stretches out.
 */

import type { MinnowFluidApi, MinnowFluidCommand, MinnowFluidContextEvent, MinnowFluidSessionOptions } from '../../electron';
import { readAudioLevel } from '../../voice/silence-detector';
import {
  alignSegmentsToBursts,
  detectMotionSpans,
  FLUID_DETAILS,
  formatFluidEvent,
  type FluidActivitySample,
  type FluidEvent,
  type FluidSourceInfo,
} from '../../lib/fluid-storyboard.mjs';
import {
  FluidStartError,
  type FluidChoice,
  type FluidLiveSnapshot,
  type FluidPip,
  type FluidRecordingSession,
  type FluidStagedClip,
} from '../types';
import type { FluidClipApi } from './api';
import { acquireDisplay, type DisplayCapture } from './capture';
import { ClipClock, EpochMap, wallNow } from './clock';
import { ClipRuntime } from './clip-runtime';
import {
  LEVEL_SAMPLE_MS,
  MAX_EVENTS,
  POINTER_MIN_MOVE,
  POINTER_MIN_MS,
} from './constants';
import { LevelTracker } from './levels';
import { mergePips } from './pips';
import { startSampler, type SamplerClient, type SamplerMessage } from './sampler-client';
import { FluidTranscriber, loadAudioSettings } from './transcribe';

export interface SessionDeps {
  api: FluidClipApi;
  bridge: MinnowFluidApi | null;
  stopAccelerator?: () => string | undefined;
}

const SNAPSHOT_MS = 100;
const PILL_MS = 250;
/** Events from main may trail Stop by a beat; they still map to the clip's end. */
const EVENT_SLACK_MS = 500;
/** How long Stop waits for the shell's last event batch (a click's element lookup takes up to 400 ms). */
const SHELL_STOP_WAIT_MS = 600;

function pickVideoMime(): string {
  for (const mime of ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9', 'video/webm']) {
    if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(mime)) return mime;
  }
  return '';
}

/** Pill colours from the app's tokens, resolved to computed values. */
function readTheme(): MinnowFluidSessionOptions['theme'] {
  if (typeof document === 'undefined' || !document.body) return undefined;
  const probe = document.createElement('span');
  probe.style.position = 'absolute';
  probe.style.visibility = 'hidden';
  document.body.appendChild(probe);
  const color = (token: string) => {
    probe.style.color = '';
    probe.style.color = `var(${token})`;
    return getComputedStyle(probe).color;
  };
  const root = getComputedStyle(document.documentElement);
  const theme = {
    bg: color('--mn-surface-elevated'),
    fg: color('--mn-fg'),
    muted: color('--mn-fg-muted'),
    accent: color('--mn-accent'),
    danger: color('--mn-danger'),
    border: color('--mn-border'),
    font: root.getPropertyValue('--font-ui').trim() || 'system-ui, sans-serif',
    mono: root.getPropertyValue('--font-mono').trim() || 'monospace',
  };
  probe.remove();
  return theme;
}

async function openMic(deviceId: string): Promise<MediaStream> {
  const audio = await loadAudioSettings();
  const constraints: MediaTrackConstraints = {
    echoCancellation: audio?.echoCancellation ?? true,
    noiseSuppression: audio?.noiseSuppression ?? true,
    autoGainControl: audio?.autoGainControl ?? true,
  };
  const device = deviceId || audio?.inputDeviceId || '';
  if (device) constraints.deviceId = { exact: device };
  try {
    return await navigator.mediaDevices.getUserMedia({ audio: constraints });
  } catch (error) {
    // A remembered device that is gone falls back to the default one.
    if (device && (error as { name?: string })?.name === 'OverconstrainedError') {
      delete constraints.deviceId;
      return navigator.mediaDevices.getUserMedia({ audio: constraints });
    }
    throw error;
  }
}

function sourceInfo(choice: FluidChoice, capture: DisplayCapture): FluidSourceInfo {
  const label = choice.label?.trim() || (capture.kind === 'tab' ? 'Shared screen' : 'Recording');
  const detail = choice.detail?.trim();
  return {
    kind: capture.kind,
    label: label.slice(0, 120),
    ...(detail ? { detail: detail.slice(0, 500) } : {}),
    width: capture.width,
    height: capture.height,
  };
}

const PIP_REASON: Record<string, string | undefined> = { start: 'start', settle: 'change', click: 'click' };

export class FluidRecording implements FluidRecordingSession {
  readonly clipId: string;
  readonly chatId: string;
  readonly choice: FluidChoice;
  readonly stream: MediaStream;
  readonly runtime: ClipRuntime;

  private state: FluidLiveSnapshot['state'] = 'starting';
  private readonly clock = new ClipClock();
  private readonly levels = new LevelTracker();
  private readonly activity: FluidActivitySample[] = [];
  private readonly listeners = new Set<(snapshot: FluidLiveSnapshot) => void>();
  private readonly commandListeners = new Set<(command: MinnowFluidCommand) => void>();
  private readonly notes: string[] = [];
  private words = { final: '', partial: '' };
  private lastEvent: string | undefined;
  private readonly maxMs: number;
  private timers: number[] = [];
  private unsubscribers: (() => void)[] = [];
  /** Maps epoch stamps (the worker's, Electron's) onto the clock; set when the clock starts. */
  private epoch: EpochMap | null = null;
  private shellStopped = false;
  private recorder: MediaRecorder | null = null;
  private recorderStopped: Promise<void> = Promise.resolve();
  private sampler: SamplerClient | null = null;
  private transcriber: FluidTranscriber | null = null;
  private audioContext: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private mic: MediaStream | null = null;
  private lastPointer: { t: number; x: number; y: number } | null = null;
  private stopping: Promise<FluidStagedClip> | null = null;
  private maxReached = false;
  private torn = false;

  private constructor(
    private readonly deps: SessionDeps,
    private readonly capture: DisplayCapture,
    runtime: ClipRuntime,
    choice: FluidChoice,
  ) {
    this.runtime = runtime;
    this.clipId = runtime.clipId;
    this.chatId = runtime.chatId;
    this.choice = choice;
    this.stream = new MediaStream([capture.video]);
    this.maxMs = (FLUID_DETAILS[choice.quality] ?? FLUID_DETAILS.standard).maxDurationMs;
  }

  /** Acquires the source, creates the clip, and starts every track. */
  static async start(chatId: string, choice: FluidChoice, deps: SessionDeps): Promise<FluidRecording> {
    const capture = await acquireDisplay(choice, deps.bridge);
    const micPromise: Promise<MediaStream | null> = choice.micDeviceId === null
      ? Promise.resolve(null)
      : openMic(choice.micDeviceId).catch(() => null);
    const source = sourceInfo(choice, capture);
    let runtime: ClipRuntime;
    try {
      const clip = await deps.api.create({ chatId, source, detail: choice.quality });
      runtime = new ClipRuntime(deps.api, { clipId: clip.clipId, chatId, source, detail: choice.quality });
    } catch (error) {
      capture.stop();
      void micPromise.then(stream => stream?.getTracks().forEach(track => track.stop()));
      throw new FluidStartError('server', error instanceof Error ? error.message : 'Could not start the recording');
    }
    const recording = new FluidRecording(deps, capture, runtime, choice);
    const mic = await micPromise;
    try {
      await recording.begin(mic);
    } catch (error) {
      await recording.discard().catch(() => undefined);
      throw error instanceof FluidStartError ? error : new FluidStartError('unsupported', error instanceof Error ? error.message : String(error));
    }
    return recording;
  }

  subscribe(listener: (snapshot: FluidLiveSnapshot) => void): () => void {
    this.listeners.add(listener);
    listener(this.snapshot());
    return () => this.listeners.delete(listener);
  }

  onCommand(listener: (command: MinnowFluidCommand) => void): () => void {
    this.commandListeners.add(listener);
    return () => this.commandListeners.delete(listener);
  }

  pause(): void {
    if (this.state !== 'recording') return;
    const at = wallNow();
    const t = this.clock.elapsed(at);
    this.clock.pause(at);
    this.state = 'paused';
    try {
      if (this.recorder?.state === 'recording') this.recorder.pause();
    } catch {
      // The recorder may have died with its source.
    }
    this.sampler?.pause();
    this.transcriber?.pause();
    this.pushEvent({ t, kind: 'pause' });
    this.publish();
  }

  resume(): void {
    if (this.state !== 'paused') return;
    const at = wallNow();
    this.clock.resume(at);
    this.state = 'recording';
    try {
      if (this.recorder?.state === 'paused') this.recorder.resume();
    } catch {
      // As above.
    }
    this.sampler?.resume();
    this.transcriber?.resume();
    this.pushEvent({ t: this.clock.elapsed(at), kind: 'resume' });
    this.publish();
  }

  stop(): Promise<FluidStagedClip> {
    this.stopping ??= this.finish();
    return this.stopping;
  }

  async discard(): Promise<void> {
    if (this.torn) {
      await this.runtime.api.remove(this.clipId).catch(() => undefined);
      this.runtime.release();
      return;
    }
    this.state = 'stopping';
    this.clock.stop(wallNow());
    this.teardown();
    this.transcriber?.close();
    this.runtime.queue.close();
    this.runtime.assetQueue.close();
    await Promise.race([this.runtime.queue.idle(), new Promise(resolve => window.setTimeout(resolve, 2000))]);
    await this.recorderStopped.catch(() => undefined);
    await this.runtime.api.remove(this.clipId).catch(() => undefined);
    this.runtime.release();
  }

  // ── Start ──────────────────────────────────────────────────────────────────

  private async begin(mic: MediaStream | null): Promise<void> {
    this.mic = mic;
    if (this.choice.micDeviceId !== null && !mic) this.notes.push('Microphone unavailable');

    // Audio: one graph for the level meter and the mix the playback video carries.
    const systemAudio = this.capture.systemAudio;
    let mixed: MediaStreamTrack | null = null;
    if (mic || systemAudio) {
      try {
        const context = new AudioContext();
        this.audioContext = context;
        const destination = context.createMediaStreamDestination();
        if (mic) {
          const source = context.createMediaStreamSource(mic);
          const analyser = context.createAnalyser();
          analyser.fftSize = 512;
          analyser.smoothingTimeConstant = 0.72;
          source.connect(analyser);
          source.connect(destination);
          this.analyser = analyser;
        }
        if (systemAudio) context.createMediaStreamSource(new MediaStream([systemAudio])).connect(destination);
        mixed = destination.stream.getAudioTracks()[0] ?? null;
      } catch {
        mixed = mic?.getAudioTracks()[0] ?? null;
      }
    }

    // Playback video.
    const mime = pickVideoMime();
    const tracks = mixed ? [this.capture.video, mixed] : [this.capture.video];
    try {
      const recorder = new MediaRecorder(new MediaStream(tracks), {
        ...(mime ? { mimeType: mime } : {}),
        videoBitsPerSecond: 2_500_000,
        audioBitsPerSecond: 64_000,
      });
      let resolveStopped: () => void = () => undefined;
      this.recorderStopped = new Promise(resolve => {
        resolveStopped = resolve;
      });
      recorder.ondataavailable = (event) => {
        if (event.data.size) this.runtime.video.append(event.data);
      };
      recorder.onstop = () => resolveStopped();
      recorder.onerror = () => {
        this.addNote('The playback video stopped recording');
        resolveStopped();
      };
      this.recorder = recorder;
    } catch {
      this.recorder = null;
      this.addNote('No playback video: this system cannot record WebM');
    }

    // The clock starts with the recorder, so video time and clip time agree.
    const startedAt = wallNow();
    this.clock.start(startedAt);
    this.epoch = new EpochMap(Date.now(), startedAt);
    try {
      this.recorder?.start(2000);
    } catch {
      this.recorder = null;
    }
    this.state = 'recording';

    this.sampler = startSampler(this.capture.video, message => this.onSample(message));

    this.transcriber = new FluidTranscriber(this.choice.micDeviceId ?? '', await loadAudioSettings(), {
      now: () => this.clock.elapsed(wallNow()),
      speaking: () => this.levels.speaking,
      onWords: (words) => {
        this.words = words;
      },
      onNote: note => this.addNote(note),
    });
    void this.transcriber.begin(mic).catch(() => this.addNote('No transcript: speech-to-text could not start'));

    this.startShellSession();
    this.capture.onEnded(() => {
      this.addNote('The source stopped sharing');
      this.emitCommand('stop');
    });

    this.timers.push(window.setInterval(() => this.sampleLevel(), LEVEL_SAMPLE_MS));
    this.timers.push(window.setInterval(() => this.tick(), SNAPSHOT_MS));
    if (this.deps.bridge) this.timers.push(window.setInterval(() => this.updatePill(), PILL_MS));
    this.publish();
  }

  private startShellSession(): void {
    const bridge = this.deps.bridge;
    const ref = this.choice.source;
    if (!bridge || ref.kind === 'tab') return;
    const sessionId = this.clipId;
    this.unsubscribers.push(bridge.onEvents((id, events) => {
      if (id === sessionId) this.onContextEvents(events);
    }));
    this.unsubscribers.push(bridge.onCommand((id, command) => {
      if (id === sessionId) this.emitCommand(command);
    }));
    const stopAccelerator = this.deps.stopAccelerator?.();
    const theme = readTheme();
    void bridge.startSession(sessionId, ref, {
      events: true,
      pointer: this.choice.cursor,
      pill: ref.kind === 'window' || ref.kind === 'screen' || ref.kind === 'region',
      ...(stopAccelerator ? { stopAccelerator } : {}),
      ...(theme ? { theme } : {}),
    }).catch(() => this.addNote('Clicks and page events are not being recorded'));
  }

  // ── While recording ────────────────────────────────────────────────────────

  private onSample(message: SamplerMessage): void {
    switch (message.type) {
      case 'activity': {
        const t = this.clock.toClip(this.fromEpoch(message.at));
        if (t !== null) this.activity.push({ t, area: message.area });
        return;
      }
      case 'candidate': {
        const mapped = this.clock.toClip(this.fromEpoch(message.at), EVENT_SLACK_MS);
        if (mapped === null) return;
        const t = this.runtime.frames.freeTime('frame', mapped);
        const keep = message.reasons.includes('start') || message.reasons.includes('end') || message.reasons.includes('click') ? 2 : message.change;
        this.runtime.frames.add('frame', t, message.blob, keep);
        this.runtime.candidates.push({
          t, w: message.w, h: message.h, reasons: message.reasons, change: message.change,
          ...(message.box ? { box: message.box } : {}), sig: message.sig,
        });
        return;
      }
      case 'lowres': {
        const mapped = this.clock.toClip(this.fromEpoch(message.at), EVENT_SLACK_MS);
        if (mapped === null) return;
        const t = this.runtime.frames.freeTime('lowres', mapped);
        this.runtime.frames.add('lowres', t, message.blob);
        this.runtime.lowres.push({
          t, w: message.w, h: message.h, change: message.change, sig: message.sig,
          ...(message.burst ? { burst: true } : {}),
        });
        return;
      }
      case 'error':
        console.warn('[fluid] sampler:', message.message);
        return;
      default:
        return;
    }
  }

  private fromEpoch(at: number): number {
    return this.epoch ? this.epoch.toWall(at) : at;
  }

  /**
   * A click waits for its element lookup, so it can arrive in a later batch
   * than newer events: each event maps on its own stamp, and the lists are
   * sorted once at Stop.
   */
  private onContextEvents(batch: MinnowFluidContextEvent[]): void {
    const events = [...batch].sort((a, b) => a.at - b.at);
    for (const event of events) {
      const t = this.clock.toClip(this.fromEpoch(event.at), EVENT_SLACK_MS);
      if (t === null) continue;
      if (event.kind === 'pointer') {
        if (!this.choice.cursor) continue;
        const x = Math.min(1, Math.max(0, event.x));
        const y = Math.min(1, Math.max(0, event.y));
        const last = this.lastPointer;
        if (last && (t - last.t < POINTER_MIN_MS || Math.hypot(x - last.x, y - last.y) < POINTER_MIN_MOVE)) continue;
        this.lastPointer = { t, x, y };
        this.runtime.pointer.push({ t, x: Math.round(x * 10000) / 10000, y: Math.round(y * 10000) / 10000 });
        continue;
      }
      if (event.kind === 'click') {
        if (!this.choice.cursor) continue;
        this.sampler?.click(event.at);
        this.pushEvent({
          t, kind: 'click', x: Math.min(1, Math.max(0, event.x)), y: Math.min(1, Math.max(0, event.y)), button: event.button,
          ...(event.target ? { target: event.target } : {}),
        });
        continue;
      }
      if (event.kind === 'console') this.pushEvent({ t, kind: 'console', level: event.level, text: event.text, ...(event.source ? { source: event.source } : {}) });
      else if (event.kind === 'exception') this.pushEvent({ t, kind: 'exception', text: event.text, ...(event.source ? { source: event.source } : {}) });
      else if (event.kind === 'network') this.pushEvent({ t, kind: 'network', method: event.method, url: event.url, status: event.status, ...(event.error ? { error: event.error } : {}) });
      else if (event.kind === 'navigate') this.pushEvent({ t, kind: 'navigate', url: event.url, ...(event.title ? { title: event.title } : {}) });
    }
  }

  private pushEvent(event: FluidEvent): void {
    if (this.runtime.events.length >= MAX_EVENTS) return;
    this.runtime.events.push(event);
    if (event.kind !== 'pause' && event.kind !== 'resume') {
      try {
        this.lastEvent = formatFluidEvent(event) || this.lastEvent;
      } catch {
        // A formatter gap is not worth a broken strip.
      }
    }
  }

  private sampleLevel(): void {
    if (this.state !== 'recording' || !this.analyser) return;
    const level = Math.min(1, readAudioLevel(this.analyser) / 42);
    this.levels.push(this.clock.elapsed(wallNow()), level);
  }

  private tick(): void {
    if (this.state === 'recording' && !this.maxReached && this.clock.elapsed(wallNow()) >= this.maxMs) {
      this.maxReached = true;
      this.addNote('Maximum length reached');
      this.emitCommand('stop');
    }
    this.publish();
  }

  private updatePill(): void {
    if (this.state !== 'recording' && this.state !== 'paused') return;
    this.deps.bridge?.updateSession(this.clipId, {
      elapsedMs: this.clock.elapsed(wallNow()),
      paused: this.state === 'paused',
      level: this.levels.latest,
    });
  }

  private emitCommand(command: MinnowFluidCommand): void {
    for (const listener of this.commandListeners) listener(command);
  }

  private addNote(note: string): void {
    if (!this.notes.includes(note)) this.notes.push(note);
    this.publish();
  }

  private snapshot(): FluidLiveSnapshot {
    const elapsedMs = this.clock.elapsed(wallNow());
    const moments: FluidPip[] = [];
    for (const candidate of this.runtime.candidates) {
      const reasons = candidate.reasons.map(reason => PIP_REASON[reason]).filter((r): r is string => Boolean(r));
      if (reasons.length) moments.push({ t: candidate.t, reasons });
    }
    for (const segment of this.transcriber?.arrivedSegments() ?? []) moments.push({ t: segment.arrivedAt, reasons: ['speech'] });
    return {
      state: this.state,
      elapsedMs,
      maxMs: this.maxMs,
      level: this.levels.latest,
      levels: this.levels.levels.slice(0, Math.ceil(elapsedMs / 100) || 0),
      pips: mergePips(moments),
      bands: detectMotionSpans(this.activity, { durationMs: Math.max(1, elapsedMs) }),
      words: { ...this.words },
      ...(this.lastEvent ? { lastEvent: this.lastEvent } : {}),
      notes: this.notes.slice(),
    };
  }

  private publish(): void {
    if (!this.listeners.size) return;
    const snapshot = this.snapshot();
    for (const listener of this.listeners) listener(snapshot);
  }

  // ── Stop ───────────────────────────────────────────────────────────────────

  private async finish(): Promise<FluidStagedClip> {
    this.state = 'stopping';
    this.publish();
    const stopAt = wallNow();
    const durationMs = this.clock.elapsed(stopAt);
    this.clock.stop(stopAt);
    // The sampler's last frame becomes the `end` candidate, and the shell sends
    // its last batch of events (late clicks included) as its session stops.
    await Promise.all([this.sampler?.flush(), this.stopShellSession()]);

    const bursts = this.levels.finish();
    const runtime = this.runtime;
    runtime.events.sort((a, b) => a.t - b.t);
    runtime.pointer.sort((a, b) => a.t - b.t);
    const size = this.capture.currentSize();
    if (size.width !== runtime.source.width || size.height !== runtime.source.height) {
      runtime.source = { ...runtime.source, width: size.width, height: size.height };
    }
    runtime.durationMs = Math.max(1, durationMs);
    runtime.motion = detectMotionSpans(this.activity, { durationMs: runtime.durationMs });
    const transcriber = this.transcriber;
    const arrived = transcriber?.arrivedSegments() ?? [];
    runtime.segments = arrived.length ? alignSegmentsToBursts(arrived, bursts) : [];
    runtime.transcriptSource = transcriber?.source ?? 'none';
    // Stop the audio recorders before their tracks end, so the last chunk is theirs.
    if (transcriber) {
      const { refined } = transcriber.stop(runtime.durationMs, bursts);
      void refined.then((result) => {
        if (result) runtime.applyRefined(result.segments, result.source);
      }).finally(() => transcriber.close());
    }
    this.teardown();
    runtime.saveManifest();
    return runtime.stage();
  }

  /** Stops the shell's session while still listening, so its final flush lands here. */
  private async stopShellSession(): Promise<void> {
    if (this.shellStopped) return;
    this.shellStopped = true;
    const bridge = this.deps.bridge;
    if (bridge && this.choice.source.kind !== 'tab') {
      let timer = 0;
      await Promise.race([
        bridge.stopSession(this.clipId).catch(() => undefined),
        new Promise<void>((resolve) => {
          timer = window.setTimeout(resolve, SHELL_STOP_WAIT_MS);
        }),
      ]);
      window.clearTimeout(timer);
    }
    for (const unsubscribe of this.unsubscribers) unsubscribe();
    this.unsubscribers = [];
  }

  /** Stops every track, timer, worker and listener. Idempotent. */
  private teardown(): void {
    if (this.torn) return;
    this.torn = true;
    for (const timer of this.timers) window.clearInterval(timer);
    this.timers = [];
    void this.stopShellSession();
    try {
      if (this.recorder && this.recorder.state !== 'inactive') this.recorder.stop();
    } catch {
      // Already stopped with its source.
    }
    this.sampler?.close();
    this.sampler = null;
    this.capture.stop();
    for (const track of this.mic?.getTracks() ?? []) track.stop();
    this.mic = null;
    void this.audioContext?.close().catch(() => undefined);
    this.audioContext = null;
    this.analyser = null;
  }
}
