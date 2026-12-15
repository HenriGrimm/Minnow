/**
 * The live strip above the textarea while recording: the captured surface, a
 * timer, your words as they land, and a timeline that compresses as the clip
 * grows. It animates only while recording, at most 30 times a second.
 */

import type { FluidChoice, FluidLiveSnapshot, FluidPip } from '../types';
import { formatClipDuration } from './format';

export interface FluidStripOptions {
  choice: FluidChoice;
  stream: MediaStream | null;
  reducedMotion: boolean;
  onPause: () => void;
  onResume: () => void;
  onDiscard: () => void;
  onStop: () => void;
}

export interface FluidStripHandle {
  el: HTMLElement;
  update: (snapshot: FluidLiveSnapshot) => void;
  setProcessing: (processing: boolean) => void;
  /** Pip elements with their times, for the morph into the filmstrip. */
  pips: () => { t: number; el: HTMLElement }[];
  /** Waveform redraws so far (tests check reduced motion draws none). */
  readonly drawCount: number;
  destroy: () => void;
}

const MIN_SPAN_MS = 10_000;
const LEAD_MS = 1_500;
const BAR_PITCH = 4;
const FRAME_MS = 1000 / 30;
const ENDING_MS = 15_000;

const TRASH_ICON = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true"><path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.6 8.5h5.8l.6-8.5"/></svg>';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(className: string, text: string, label?: string): HTMLButtonElement {
  const node = el('button', className, text);
  node.type = 'button';
  if (label) node.setAttribute('aria-label', label);
  return node;
}

export function pipKind(pip: FluidPip): string {
  if (pip.reasons.includes('click')) return 'click';
  if (pip.reasons.includes('start') || pip.reasons.includes('end')) return 'edge';
  if (pip.reasons.includes('change')) return 'scene';
  return 'speech';
}

/** How much clip the timeline shows: at least 10 s, with room ahead of now. */
export function timelineSpan(elapsedMs: number): number {
  return Math.max(MIN_SPAN_MS, elapsedMs + LEAD_MS);
}

export function createFluidStrip(options: FluidStripOptions): FluidStripHandle {
  const root = el('div', 'fluid-strip');
  root.setAttribute('role', 'group');
  root.setAttribute('aria-label', 'Fluid recording');
  if (options.reducedMotion) root.dataset.reducedMotion = 'true';

  const live = el('div', 'fluid-strip__live');
  const th = el('div', 'fluid-th');
  const video = el('video');
  video.muted = true;
  video.autoplay = true;
  video.playsInline = true;
  video.setAttribute('aria-hidden', 'true');
  try { if (options.stream) (video as HTMLVideoElement & { srcObject: MediaStream | null }).srcObject = options.stream; } catch { /* no live preview */ }
  th.append(video);
  const dot = el('span', 'fluid-strip__dot', 'REC');
  live.append(th, dot);

  const main = el('div', 'fluid-strip__main');
  const top = el('div', 'fluid-strip__top');
  const timer = el('span', 'fluid-strip__t', '0:00');
  timer.setAttribute('role', 'timer');
  timer.setAttribute('aria-label', 'Recording time');
  const name = el('span', 'fluid-strip__src', options.choice.label);
  name.title = options.choice.detail ?? options.choice.label;
  const left = el('span', 'fluid-strip__left');
  left.hidden = true;
  const actions = el('span', 'fluid-strip__actions');
  const pause = button('fluid-btn-ghost', 'Pause');
  const discard = button('fluid-btn-ghost fluid-btn-danger', '', 'Discard recording');
  discard.innerHTML = TRASH_ICON;
  discard.append(el('span', undefined, 'Discard'));
  const stop = button('fluid-btn-solid', 'Stop');
  stop.title = 'Stop and review (Esc)';
  actions.append(pause, discard, stop);
  top.append(timer, name, left, actions);

  const said = el('div', 'fluid-strip__said');
  said.setAttribute('aria-live', 'polite');
  const placeholder = options.choice.micDeviceId === null
    ? 'No microphone. The agent gets the frames and events.'
    : 'Listening. Point at things and talk.';

  const timeline = el('div', 'fluid-tl');
  timeline.setAttribute('aria-hidden', 'true');
  const bands = el('div', 'fluid-tl__bands');
  const pipLayer = el('div', 'fluid-tl__pips');
  let canvas: HTMLCanvasElement | null = null;
  if (options.reducedMotion) {
    timeline.append(el('div', 'fluid-tl__line'));
  } else {
    canvas = el('canvas', 'fluid-tl__wave');
    timeline.append(canvas);
  }
  timeline.append(bands, pipLayer);

  const ctx = el('div', 'fluid-strip__ctx');
  main.append(top, said, timeline, ctx);
  root.append(live, main);

  let snapshot: FluidLiveSnapshot | null = null;
  let processing = false;
  let frame = 0;
  let lastDraw = 0;
  let drawCount = 0;
  let destroyed = false;
  const pipEls = new Map<number, HTMLElement>();
  const recentEvents: string[] = [];

  pause.addEventListener('click', () => { if (snapshot?.state === 'paused') options.onResume(); else options.onPause(); });
  discard.addEventListener('click', options.onDiscard);
  stop.addEventListener('click', options.onStop);

  const paintSaid = () => {
    said.replaceChildren();
    if (processing) {
      said.classList.add('is-placeholder');
      said.textContent = 'Choosing frames';
      return;
    }
    const final = snapshot?.words.final.trim() ?? '';
    const partial = snapshot?.words.partial.trim() ?? '';
    said.classList.toggle('is-placeholder', !final && !partial);
    if (!final && !partial) { said.textContent = placeholder; return; }
    // Keep the newest words in view: the line clamp shows the first lines.
    const tail = final.length > 180 ? `…${final.slice(-180).replace(/^\S*\s/, '')}` : final;
    if (tail) said.append(document.createTextNode(tail));
    if (partial) said.append(el('span', 'fluid-strip__interim', `${tail ? ' ' : ''}${partial}`));
  };

  const draw = () => {
    frame = 0;
    if (!canvas || !snapshot || destroyed) return;
    const width = canvas.clientWidth || 320;
    const height = canvas.clientHeight || 30;
    const ratio = typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1;
    if (canvas.width !== Math.round(width * ratio)) canvas.width = Math.round(width * ratio);
    if (canvas.height !== Math.round(height * ratio)) canvas.height = Math.round(height * ratio);
    const g = canvas.getContext('2d');
    drawCount++;
    if (!g) return;
    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    g.clearRect(0, 0, width, height);
    g.fillStyle = getComputedStyle(canvas).color || 'currentColor';
    const span = timelineSpan(snapshot.elapsedMs);
    const bars = Math.max(1, Math.floor(width / BAR_PITCH));
    const levels = snapshot.levels;
    const middle = 12 + (height - 12) / 2;
    for (let i = 0; i < bars; i++) {
      const from = (i / bars) * span;
      if (from > snapshot.elapsedMs) break;
      const to = ((i + 1) / bars) * span;
      let peak = 0;
      for (let k = Math.floor(from / 100); k < Math.min(levels.length, Math.ceil(to / 100)); k++) peak = Math.max(peak, levels[k] ?? 0);
      const h = Math.max(1, Math.min(height - 12, peak * (height - 12)));
      g.fillRect(i * BAR_PITCH, middle - h / 2, 2, h);
    }
  };

  const scheduleDraw = () => {
    if (!canvas || frame || destroyed) return;
    const wait = Math.max(0, FRAME_MS - (performance.now() - lastDraw));
    const run = () => {
      frame = requestAnimationFrame(() => { lastDraw = performance.now(); draw(); });
    };
    if (wait > 0) { frame = -1; setTimeout(() => { frame = 0; run(); }, wait); } else run();
  };

  const paintTimeline = (next: FluidLiveSnapshot) => {
    const span = timelineSpan(next.elapsedMs);
    const pct = (t: number) => `${Math.min(100, (t / span) * 100).toFixed(3)}%`;
    const seen = new Set<number>();
    for (const pip of next.pips) {
      seen.add(pip.t);
      let node = pipEls.get(pip.t);
      if (!node) {
        node = el('span', 'fluid-pip');
        node.append(el('i'));
        node.dataset.t = String(pip.t);
        pipEls.set(pip.t, node);
        pipLayer.append(node);
      }
      const kind = pipKind(pip);
      if (node.dataset.kind !== kind) node.dataset.kind = kind;
      const merged = pip.reasons.length > 1;
      if (merged && !node.classList.contains('is-merged')) {
        node.classList.add('is-merged');
        if (!options.reducedMotion) { node.classList.remove('is-bump'); void node.offsetWidth; node.classList.add('is-bump'); }
      }
      node.style.left = pct(pip.t);
    }
    for (const [t, node] of pipEls) {
      if (!seen.has(t)) { node.remove(); pipEls.delete(t); }
    }
    const bandEls = [...bands.children] as HTMLElement[];
    next.bands.forEach((band, index) => {
      let node = bandEls[index];
      if (!node) { node = el('span', 'fluid-band'); bands.append(node); }
      node.style.left = pct(band.from);
      node.style.width = `${Math.max(0.4, ((band.to - band.from) / span) * 100).toFixed(3)}%`;
    });
    for (const extra of bandEls.slice(next.bands.length)) extra.remove();
  };

  const paintContext = (next: FluidLiveSnapshot) => {
    if (next.lastEvent && recentEvents[recentEvents.length - 1] !== next.lastEvent) {
      recentEvents.push(next.lastEvent);
      if (recentEvents.length > 3) recentEvents.shift();
    }
    const rows = [
      ...next.notes.map((note) => ({ text: note, note: true })),
      ...recentEvents.map((text) => ({ text, note: false })),
    ];
    const key = rows.map((row) => row.text).join('\n');
    if (ctx.dataset.key === key) return;
    ctx.dataset.key = key;
    ctx.replaceChildren(...rows.map((row) => {
      const node = el('span', `fluid-ev${row.note ? ' is-note' : ''}${/error|exception|typeerror|\b[45]\d\d\b/i.test(row.text) && !row.note ? ' is-err' : ''}`, row.text);
      node.title = row.text;
      return node;
    }));
  };

  paintSaid();

  return {
    el: root,
    get drawCount() { return drawCount; },
    update(next) {
      if (destroyed) return;
      const previous = snapshot;
      snapshot = next;
      const paused = next.state === 'paused';
      root.dataset.state = next.state;
      dot.textContent = paused ? 'PAUSED' : 'REC';
      pause.textContent = paused ? 'Resume' : 'Pause';
      pause.disabled = next.state === 'starting' || next.state === 'stopping';
      stop.disabled = next.state === 'stopping';
      timer.textContent = formatClipDuration(next.elapsedMs);
      const remaining = next.maxMs - next.elapsedMs;
      left.hidden = remaining > ENDING_MS;
      if (!left.hidden) left.textContent = `${Math.max(0, Math.ceil(remaining / 1000))} s left`;
      root.toggleAttribute('data-ending', remaining <= ENDING_MS);
      if (!processing && (previous?.words.final !== next.words.final || previous?.words.partial !== next.words.partial || !previous)) paintSaid();
      paintTimeline(next);
      paintContext(next);
      // Paused, the waveform holds still: one last frame, then nothing.
      if (next.state === 'recording' || previous?.state !== next.state) scheduleDraw();
    },
    setProcessing(next) {
      processing = next;
      root.classList.toggle('is-processing', next);
      paintSaid();
    },
    pips() {
      return [...pipEls].map(([t, node]) => ({ t, el: node }));
    },
    destroy() {
      destroyed = true;
      if (frame > 0) cancelAnimationFrame(frame);
      try { (video as HTMLVideoElement & { srcObject: MediaStream | null }).srcObject = null; } catch { /* ignore */ }
      root.remove();
    },
  };
}
