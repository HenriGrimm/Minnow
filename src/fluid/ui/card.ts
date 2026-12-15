/**
 * The clip card: a stopped recording waiting to send. The filmstrip is exactly
 * what the agent gets; every control on it re-plans instantly.
 */

import {
  FLUID_DETAIL_IDS,
  type FluidDetail,
  type FluidPlan,
  type FluidSegment,
} from '../../lib/fluid-storyboard.mjs';
import type { FluidPlanPreview } from '../types';
import {
  estimateRows,
  fluidReasonKind,
  fluidReasonText,
  formatClipDuration,
  formatClipTime,
  formatFluidTokens,
} from './format';

export interface FluidCardView {
  clipId: string;
  label: string;
  detail?: string;
  durationMs: number;
  quality: FluidDetail;
  /** False: the model reads no images, so the film is shown dimmed and not sent. */
  vision: boolean;
  /** What gets sent: the estimate. */
  plan: FluidPlan;
  /** What the film shows: the plan as a model that reads images gets it. */
  displayPlan: FluidPlan;
  preview: FluidPlanPreview | null;
  segments: FluidSegment[];
  transcriptSource: 'stream' | 'batch' | 'none';
  videoUrl: string | null;
  destination: { local: boolean; label: string } | null;
  status: 'idle' | 'freezing' | 'error';
  error: string | null;
}

export interface FluidCardCallbacks {
  onRemove: () => void;
  onRemoveKeyframe: (t: number) => void;
  onRemoveMotion: (from: number) => void;
  onQuality: (quality: FluidDetail) => void;
  onEditSegment: (index: number, text: string) => void;
  onChangeSource: () => void;
  onSwitchModel: () => void;
}

export interface FluidCardHandle {
  el: HTMLElement;
  update: (view: FluidCardView) => void;
  /** Tiles with their times, for the morph from the strip's pips. */
  tiles: () => { t: number; el: HTMLElement }[];
}

const DETAIL_LABELS: Record<FluidDetail, string> = { glance: 'Glance', standard: 'Standard', detailed: 'Detailed' };
const PLAY_ICON = '<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M2 1.2v7.6L8.6 5z" fill="currentColor"/></svg>';
let tooltipSeq = 0;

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

type FilmItem =
  | { kind: 'keyframe'; index: number; t: number }
  | { kind: 'motion'; index: number; t: number; to: number };

/** Keyframes and motion sheets in time order, as the storyboard lays them out. */
export function filmItems(plan: FluidPlan): FilmItem[] {
  const items: FilmItem[] = [
    ...plan.keyframes.map((frame, index) => ({ kind: 'keyframe' as const, index, t: frame.t })),
    ...plan.motion.map((span, index) => ({ kind: 'motion' as const, index, t: span.from, to: span.to })),
  ];
  return items.sort((a, b) => a.t - b.t || (a.kind === 'keyframe' ? -1 : 1));
}

export function createFluidCard(initial: FluidCardView, callbacks: FluidCardCallbacks): FluidCardHandle {
  let view = initial;
  const root = el('div', 'fluid-card');
  root.setAttribute('role', 'group');
  root.dataset.clipId = view.clipId;

  // ── Head ──
  const head = el('div', 'fluid-card__head');
  const play = button('fluid-card__play', '', 'Play recording');
  play.innerHTML = PLAY_ICON;
  const dur = el('span', 'fluid-card__dur');
  const source = button('fluid-link fluid-card__src', '');
  source.title = 'Change the source for the next recording';
  const tok = el('span', 'fluid-card__tok');
  tok.tabIndex = 0;
  const tokText = el('span');
  const tokPop = el('span', 'fluid-tok-pop');
  tokPop.id = `fluid-tok-${++tooltipSeq}`;
  tokPop.setAttribute('role', 'tooltip');
  tok.setAttribute('aria-describedby', tokPop.id);
  tok.append(tokText, tokPop);
  const remove = button('fluid-card__x', '×', 'Remove recording');
  head.append(play, dur, source, tok, remove);

  const player = el('video', 'fluid-card__player');
  player.controls = true;
  player.preload = 'metadata';
  player.hidden = true;

  const status = el('p', 'fluid-card__status');
  status.setAttribute('role', 'status');
  const film = el('ol', 'fluid-film');
  film.setAttribute('aria-label', 'What the agent sees');
  const said = el('p', 'fluid-card__said');
  said.title = 'Double-click to fix the transcript';
  const warn = el('div', 'fluid-card__warn');
  const warnText = el('span', undefined, "This model can't see images. It gets your words and the event log.");
  const switchModel = button('fluid-link', 'Switch model');
  warn.append(warnText, switchModel);

  const foot = el('div', 'fluid-card__foot');
  const seg = el('div', 'fluid-seg');
  seg.setAttribute('role', 'radiogroup');
  seg.setAttribute('aria-label', 'Detail');
  for (const detail of FLUID_DETAIL_IDS) {
    const option = button('', DETAIL_LABELS[detail]);
    option.dataset.detail = detail;
    option.setAttribute('role', 'radio');
    option.addEventListener('click', () => { if (detail !== view.quality) callbacks.onQuality(detail); });
    seg.append(option);
  }
  const dest = el('span', 'fluid-dest');
  foot.append(seg, dest);
  root.append(head, player, status, film, said, warn, foot);

  play.addEventListener('click', () => {
    if (!view.videoUrl) return;
    if (player.hidden) {
      if (!player.src) player.src = view.videoUrl;
      player.hidden = false;
      play.setAttribute('aria-label', 'Hide player');
      void player.play().catch(() => {});
    } else {
      player.pause();
      player.hidden = true;
      play.setAttribute('aria-label', 'Play recording');
    }
  });
  source.addEventListener('click', callbacks.onChangeSource);
  remove.addEventListener('click', callbacks.onRemove);
  switchModel.addEventListener('click', callbacks.onSwitchModel);

  const editing = () => said.querySelector('[contenteditable="true"]') !== null;

  said.addEventListener('dblclick', (event) => {
    if (view.status === 'freezing') return;
    const span = (event.target as Element | null)?.closest<HTMLElement>('.fluid-said-seg');
    if (!span || span.isContentEditable) return;
    const index = Number(span.dataset.index);
    const original = span.textContent ?? '';
    span.contentEditable = 'true';
    span.focus();
    const range = document.createRange();
    range.selectNodeContents(span);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
    let done = false;
    const finish = (commit: boolean) => {
      if (done) return;
      done = true;
      span.removeAttribute('contenteditable');
      const next = (span.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (commit && next && next !== original.trim()) callbacks.onEditSegment(index, next);
      else span.textContent = original;
    };
    span.addEventListener('blur', () => finish(true), { once: true });
    span.addEventListener('keydown', (key) => {
      if (key.key === 'Enter' && !key.shiftKey) { key.preventDefault(); key.stopPropagation(); finish(true); span.blur(); }
      else if (key.key === 'Escape') { key.preventDefault(); key.stopPropagation(); finish(false); span.blur(); }
    });
  });

  const paintFilm = () => {
    const shown = view.displayPlan;
    const busy = view.status === 'freezing';
    film.classList.toggle('is-dim', !view.vision);
    const items = filmItems(shown);
    film.replaceChildren(...items.map((item) => {
      const li = el('li', 'fluid-frame');
      const th = el('span', 'fluid-th');
      const meta = el('span', 'fluid-frame__meta');
      const k = el('span', 'fluid-k');
      let removeLabel: string;
      if (item.kind === 'keyframe') {
        const frame = shown.keyframes[item.index]!;
        li.dataset.t = String(frame.t);
        const why = fluidReasonText(frame.reasons);
        k.dataset.kind = fluidReasonKind(frame.reasons);
        meta.append(k, document.createTextNode(formatClipTime(frame.t)));
        if (why) meta.append(el('span', 'fluid-frame__why', why));
        li.title = `${formatClipTime(frame.t)} ${why}`.trim();
        const url = view.preview?.keyframes[item.index];
        if (url) { const img = el('img'); img.alt = `Frame at ${formatClipTime(frame.t)}`; img.src = url; th.append(img); }
        removeLabel = `Leave out the frame at ${formatClipTime(frame.t)}`;
      } else {
        const span = shown.motion[item.index]!;
        li.dataset.a = String(span.from);
        li.dataset.b = String(span.to);
        li.dataset.t = String(span.from);
        li.classList.add('fluid-frame--motion');
        th.classList.add('fluid-th--motion');
        k.dataset.kind = 'motion';
        meta.append(k, document.createTextNode(formatClipTime(span.from)), el('span', 'fluid-frame__why', `motion ${((span.to - span.from) / 1000).toFixed(1)} s`));
        li.title = `Motion ${formatClipTime(span.from)} to ${formatClipTime(span.to)}, ${span.frames.length} frames`;
        const url = view.preview?.motion[item.index];
        if (url) { const img = el('img'); img.alt = `Motion from ${formatClipTime(span.from)}`; img.src = url; th.append(img); }
        removeLabel = `Leave out the motion at ${formatClipTime(span.from)}`;
      }
      const x = button('fluid-frame__x', '×', removeLabel);
      x.disabled = busy;
      x.addEventListener('click', () => {
        if (item.kind === 'keyframe') callbacks.onRemoveKeyframe(shown.keyframes[item.index]!.t);
        else callbacks.onRemoveMotion(shown.motion[item.index]!.from);
      });
      li.append(th, meta, x);
      return li;
    }));
    film.hidden = items.length === 0;
  };

  const paintSaid = () => {
    if (editing()) return;
    said.replaceChildren();
    const segments = view.segments.filter((segment) => segment.text.trim());
    said.classList.toggle('is-empty', segments.length === 0);
    if (!segments.length) {
      said.textContent = 'No speech. The agent gets the frames and events only.';
      said.removeAttribute('title');
      return;
    }
    said.title = 'Double-click to fix the transcript';
    view.segments.forEach((segment, index) => {
      if (!segment.text.trim()) return;
      if (said.childNodes.length) said.append(document.createTextNode(' '));
      const span = el('span', 'fluid-said-seg', segment.text.trim());
      span.dataset.index = String(index);
      said.append(span);
    });
  };

  const paint = () => {
    root.dataset.status = view.status;
    root.setAttribute('aria-label', `Recording of ${view.label}, ${formatClipDuration(view.durationMs)}`);
    play.hidden = !view.videoUrl;
    dur.textContent = formatClipDuration(view.durationMs);
    source.textContent = view.label;
    tokText.textContent = formatFluidTokens(view.plan.estimate.total);
    tokPop.replaceChildren(...estimateRows(view.plan).map(({ label, value }) => {
      const row = el('span', 'fluid-tok-pop__row');
      row.append(el('span', undefined, label), el('span', undefined, value));
      return row;
    }), el('hr'), (() => {
      const row = el('span', 'fluid-tok-pop__row');
      row.append(el('span', undefined, 'Same clip as 1 fps video'), el('span', undefined, formatFluidTokens(view.plan.estimate.videoEquivalent)));
      return row;
    })());
    status.hidden = view.status === 'idle';
    status.classList.toggle('is-err', view.status === 'error');
    status.textContent = view.status === 'freezing' ? 'Preparing frames' : view.error ?? '';
    paintFilm();
    paintSaid();
    warn.hidden = view.vision;
    for (const option of seg.querySelectorAll<HTMLButtonElement>('button')) {
      option.setAttribute('aria-checked', String(option.dataset.detail === view.quality));
      option.disabled = view.status === 'freezing';
    }
    dest.hidden = !view.destination;
    dest.classList.toggle('is-local', Boolean(view.destination?.local));
    dest.textContent = view.destination?.label ?? '';
    remove.disabled = view.status === 'freezing';
  };
  paint();

  return {
    el: root,
    update(next) {
      if (next.videoUrl !== view.videoUrl) { player.removeAttribute('src'); player.hidden = true; }
      view = next;
      paint();
    },
    tiles() {
      return [...film.querySelectorAll<HTMLElement>('.fluid-frame')].map((tile) => ({ t: Number(tile.dataset.t), el: tile }));
    },
  };
}
