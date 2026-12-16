/**
 * Words for a recording.
 *
 * The recording's mic stream goes to the same listen socket as dictation,
 * asking for word times. Each utterance comes back with the clip time of
 * every word, so the storyboard places words where they were said rather
 * than spreading text over speech bursts. Pause ends the listen session
 * (nothing said while paused is transcribed) and Resume opens the next one;
 * each session's times are offset by the clip time it started at.
 */

import { getVoiceSettingsSync, loadVoiceSettings, type VoiceSettings } from '../../voice/config';
import { ListenSession, type ListenFinal } from '../../voice/input';
import type { FluidSegment, FluidSpeechBurst } from '../../lib/fluid-storyboard.mjs';

export interface ArrivedSegment {
  text: string;
  arrivedAt: number;
}

export interface TranscriberCallbacks {
  /** Clip time now. */
  now: () => number;
  /** True while someone is talking (unused; kept for the session's wiring). */
  speaking?: () => boolean;
  onWords: (words: { final: string; partial: string }) => void;
  onNote: (note: string) => void;
}

/** How long Stop waits for the last words before the card keeps what it has. */
export const FINAL_WORDS_WAIT_MS = 20_000;

export async function loadAudioSettings(): Promise<VoiceSettings['audio'] | null> {
  try {
    return (await loadVoiceSettings()).audio;
  } catch {
    return null;
  }
}

/** Bursts inside `[from, to]`, clipped to it. */
export function burstsWithin(bursts: FluidSpeechBurst[], from: number, to: number): FluidSpeechBurst[] {
  return bursts
    .filter(burst => burst.to > from && burst.from < to)
    .map(burst => ({ from: Math.max(from, burst.from), to: Math.min(to, burst.to) }));
}

/** A listen final in clip time. */
export function finalToSegment(final: ListenFinal, offsetMs: number): FluidSegment {
  const segment: FluidSegment = {
    from: Math.round(offsetMs + final.t0),
    to: Math.round(offsetMs + final.t1),
    text: final.text.trim(),
  };
  if (final.words?.length) segment.words = final.words.map(word => ({ t: Math.round(offsetMs + word.t), w: word.w }));
  return segment;
}

export class FluidTranscriber {
  private readonly callbacks: TranscriberCallbacks;
  private readonly audio: VoiceSettings['audio'] | null;
  private mode: 'off' | 'listening' = 'off';
  private mic: MediaStream | null = null;
  private current: ListenSession | null = null;
  /** Every session started, so Stop can wait for all of their last words. */
  private readonly sessions: ListenSession[] = [];
  private readonly arrived: ArrivedSegment[] = [];
  private readonly heard: FluidSegment[] = [];
  private partial = '';
  private failed = false;
  private noted = false;
  private closed = false;

  constructor(_deviceId: string, audio: VoiceSettings['audio'] | null, callbacks: TranscriberCallbacks) {
    this.audio = audio;
    this.callbacks = callbacks;
  }

  get source(): 'stream' | 'batch' | 'none' {
    return this.mode === 'off' || (this.failed && !this.heard.length) ? 'none' : 'stream';
  }

  /** Starts listening to the recording's mic. */
  async begin(mic: MediaStream | null): Promise<void> {
    if (!mic?.getAudioTracks().length) return;
    const settings = await loadVoiceSettings().catch(() => getVoiceSettingsSync());
    if (this.closed) return;
    if (!settings.dictation.enabled) {
      this.callbacks.onNote('No transcript: dictation is off in Settings → Voice');
      return;
    }
    this.mic = mic;
    this.mode = 'listening';
    this.startSession();
  }

  pause(): void {
    const session = this.current;
    this.current = null;
    if (!session) return;
    // Its last utterance is still transcribed; nothing said from now on is heard.
    void session.stop();
    this.partial = '';
    this.publish();
  }

  resume(): void {
    if (this.mode === 'listening' && !this.current && !this.closed) this.startSession();
  }

  /** Words heard so far, stamped on arrival. */
  arrivedSegments(): ArrivedSegment[] {
    return this.arrived.slice();
  }

  /** Utterances heard so far, in clip time with word times. */
  segments(): FluidSegment[] {
    return this.heard.slice().sort((a, b) => a.from - b.from);
  }

  /**
   * Stops listening. `refined` resolves with every utterance once the last
   * words are in (or after a wait), when any arrived after Stop; else null.
   */
  stop(_durationMs: number, _bursts: FluidSpeechBurst[]): { refined: Promise<{ segments: FluidSegment[]; source: 'stream' | 'batch' } | null> } {
    this.closed = true;
    const heardAtStop = this.heard.length;
    this.current = null;
    const finishing = Promise.all(this.sessions.map(session => session.stop()));
    const refined = (async () => {
      await Promise.race([finishing, new Promise(resolve => setTimeout(resolve, FINAL_WORDS_WAIT_MS))]);
      if (this.heard.length === heardAtStop) return null;
      return { segments: this.segments(), source: 'stream' as const };
    })();
    return { refined };
  }

  close(): void {
    this.closed = true;
    for (const session of this.sessions) session.cancel();
    this.sessions.length = 0;
    this.current = null;
    this.mic = null;
  }

  private startSession(): void {
    const mic = this.mic;
    if (!mic) return;
    const offset = this.callbacks.now();
    const session: ListenSession = new ListenSession({
      purpose: 'fluid',
      timestamps: 'word',
      stream: mic,
      ...(this.audio ? { audio: this.audio } : {}),
      onPartial: (_utterance, text) => {
        if (this.current !== session) return;
        this.partial = text.trim();
        this.publish();
      },
      onFinal: (final) => {
        const segment = finalToSegment(final, offset);
        if (!segment.text) return;
        this.heard.push(segment);
        this.arrived.push({ text: segment.text, arrivedAt: this.callbacks.now() });
        if (this.current === session) this.partial = '';
        this.publish();
      },
      onError: (error) => {
        this.failed = true;
        if (!this.noted) {
          this.noted = true;
          this.callbacks.onNote(`No transcript: ${error.message}`);
        }
      },
    });
    this.current = session;
    this.sessions.push(session);
    void session.start().catch((error: unknown) => {
      if (this.current === session) this.current = null;
      this.failed = true;
      if (!this.noted) {
        this.noted = true;
        this.callbacks.onNote(`No transcript: ${error instanceof Error ? error.message : 'the microphone could not start'}`);
      }
    });
  }

  private publish(): void {
    this.callbacks.onWords({ final: this.heard.map(segment => segment.text).join(' '), partial: this.partial });
  }
}
