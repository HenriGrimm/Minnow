/**
 * The source popover: what to record, which mic, and how much detail. It opens
 * on the first press in a chat and on right-click or Shift+click after that.
 */

import type { MinnowFluidApi, MinnowFluidSource, MinnowFluidSourceList } from '../../electron';
import { FLUID_DETAIL_IDS, type FluidDetail } from '../../lib/fluid-storyboard.mjs';
import { markPreviewOccluder, unmarkPreviewOccluder } from '../../ui/preview-occlusion';
import type { FluidChoice, FluidSourceRef } from '../types';
import { formatFluidTokens } from './format';
import { fluidShortcutLabel } from './hooks';
import { defaultFluidChoice, fluidTokensPerMinute, regionLabel, resolveFluidSource, sameSourceRef } from './sources';

export interface FluidPopoverOptions {
  anchor: HTMLElement;
  /** The chat's choice, else the last one used anywhere. */
  initial: FluidChoice | null;
  /** One line under the header, e.g. a remembered window that closed. */
  note?: string;
  listSources: () => Promise<MinnowFluidSourceList | null>;
  bridge?: MinnowFluidApi;
  onRecord: (choice: FluidChoice) => void;
  onClose: () => void;
  /** Tests pin the platform. */
  windows?: boolean;
}

export interface FluidPopoverHandle {
  el: HTMLElement;
  close: () => void;
}

type TabId = 'minnow' | 'windows' | 'screens';
const TAB_LABELS: Record<TabId, string> = { minnow: 'Minnow', windows: 'Windows', screens: 'Screens' };
const DETAIL_LABELS: Record<FluidDetail, string> = { glance: 'Glance', standard: 'Standard', detailed: 'Detailed' };
const NO_MIC = '__none__';
const THUMB_REFRESH_MS = 2000;
const METER_BARS = 10;

const REGION_ICON = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-dasharray="2.4 2" aria-hidden="true"><rect x="2" y="3" width="12" height="10" rx="1.5"/></svg>';
const MIC_ICON = '<svg viewBox="0 0 18 18" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" aria-hidden="true"><rect x="6.25" y="1.75" width="5.5" height="9" rx="2.75"/><path d="M3.5 8.5a5.5 5.5 0 0 0 11 0M9 14v2.25"/></svg>';

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className?: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function tabOf(ref: FluidSourceRef): TabId {
  if (ref.kind === 'preview') return 'minnow';
  if (ref.kind === 'window') return 'windows';
  return 'screens';
}

function isWindowsPlatform(): boolean {
  return typeof navigator !== 'undefined' && /win/i.test(navigator.platform || navigator.userAgent);
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function makeSwitch(label: string, sub: string | null, checked: boolean, onChange: (value: boolean) => void): HTMLElement {
  const row = el('div', 'fluid-row');
  const text = el('span', 'fluid-row__grow', label);
  if (sub) text.append(el('span', 'fluid-row__sub', sub));
  const sw = el('button', 'fluid-sw');
  sw.type = 'button';
  sw.setAttribute('role', 'switch');
  sw.setAttribute('aria-checked', String(checked));
  sw.setAttribute('aria-label', label);
  sw.addEventListener('click', () => {
    const next = sw.getAttribute('aria-checked') !== 'true';
    sw.setAttribute('aria-checked', String(next));
    onChange(next);
  });
  row.append(text, sw);
  return row;
}

export function openFluidPopover(options: FluidPopoverOptions): FluidPopoverHandle {
  const base = options.initial;
  const state = {
    list: null as MinnowFluidSourceList | null,
    browserOnly: false,
    tab: 'minnow' as TabId,
    selected: null as { ref: FluidSourceRef; label: string; detail?: string } | null,
    micDeviceId: base ? base.micDeviceId : '' as string | null,
    cursor: base?.cursor ?? true,
    systemSound: base?.systemSound ?? false,
    quality: base?.quality ?? 'standard' as FluidDetail,
  };
  let closed = false;
  let thumbTimer: ReturnType<typeof setTimeout> | null = null;
  let meter: { stream: MediaStream; context: AudioContext; frame: number } | null = null;
  let meterSeq = 0;

  const root = el('div', 'fluid-pop');
  root.setAttribute('role', 'dialog');
  root.setAttribute('aria-label', 'Fluid source');
  root.tabIndex = -1;
  if (prefersReducedMotion()) root.dataset.reducedMotion = 'true';

  const head = el('div', 'fluid-pop__head');
  head.append(el('b', undefined, 'Fluid'), el('span', undefined, 'Record what you see and say. Remembered for this chat.'));
  root.append(head);
  if (options.note) {
    const note = el('p', 'fluid-pop__note', options.note);
    note.setAttribute('role', 'status');
    root.append(note);
  }
  const permission = el('div', 'fluid-pop__perm');
  permission.hidden = true;
  const tabs = el('div', 'fluid-tabs');
  tabs.setAttribute('role', 'tablist');
  tabs.setAttribute('aria-label', 'Source kind');
  const sources = el('div', 'fluid-srcs');
  sources.setAttribute('role', 'radiogroup');
  sources.setAttribute('aria-label', 'Sources');
  sources.setAttribute('aria-busy', 'true');
  const region = el('button', 'fluid-region');
  region.type = 'button';
  region.setAttribute('role', 'radio');
  region.setAttribute('aria-checked', 'false');
  region.innerHTML = REGION_ICON;
  region.append(el('span', undefined, 'Select a region'));
  const browserNote = el('p', 'fluid-pop__browser', 'Your browser asks what to share when you press Record.');
  browserNote.hidden = true;
  root.append(permission, tabs, sources, region, browserNote);

  // ── Rows ──
  const rows = el('div', 'fluid-rows');
  const micRow = el('div', 'fluid-row');
  micRow.innerHTML = MIC_ICON;
  const micLabel = el('span', 'fluid-row__grow', 'Microphone');
  const micSelect = el('select', 'fluid-select');
  micSelect.setAttribute('aria-label', 'Microphone');
  const meterEl = el('span', 'fluid-meter');
  meterEl.setAttribute('aria-hidden', 'true');
  for (let i = 0; i < METER_BARS; i++) meterEl.append(el('i'));
  micRow.append(micLabel, micSelect, meterEl);
  rows.append(micRow);
  rows.append(makeSwitch('Show cursor and clicks', 'Marks the pointer on the frames the agent sees', state.cursor, (value) => { state.cursor = value; }));
  const showSystemSound = Boolean(options.bridge) && (options.windows ?? isWindowsPlatform());
  if (showSystemSound) {
    rows.append(makeSwitch('Include system sound', 'Kept in your playback only', state.systemSound, (value) => { state.systemSound = value; }));
  }
  const detailRow = el('div', 'fluid-row');
  const detailText = el('span', 'fluid-row__grow', 'Detail');
  const detailSub = el('span', 'fluid-row__sub');
  detailText.append(detailSub);
  const seg = el('div', 'fluid-seg');
  seg.setAttribute('role', 'radiogroup');
  seg.setAttribute('aria-label', 'Detail');
  const paintDetail = () => {
    detailSub.textContent = `${formatFluidTokens(fluidTokensPerMinute(state.quality))} a minute of recording`;
    for (const button of seg.querySelectorAll<HTMLButtonElement>('button')) {
      button.setAttribute('aria-checked', String(button.dataset.detail === state.quality));
    }
  };
  for (const detail of FLUID_DETAIL_IDS) {
    const button = el('button', undefined, DETAIL_LABELS[detail]);
    button.type = 'button';
    button.dataset.detail = detail;
    button.setAttribute('role', 'radio');
    button.addEventListener('click', () => { state.quality = detail; paintDetail(); });
    seg.append(button);
  }
  detailRow.append(detailText, seg);
  rows.append(detailRow);
  paintDetail();
  root.append(rows);

  const foot = el('div', 'fluid-pop__foot');
  foot.append(el('span', undefined, `${fluidShortcutLabel()} starts and stops`));
  const go = el('button', 'fluid-pop__go', 'Record');
  go.type = 'button';
  foot.append(go);
  root.append(foot);

  // ── Sources ──
  const listFor = (tab: TabId): MinnowFluidSource[] => state.list?.[tab] ?? [];

  const paintSelection = () => {
    for (const tile of sources.querySelectorAll<HTMLElement>('.fluid-src')) {
      const index = Number(tile.dataset.index);
      const source = listFor(state.tab)[index];
      tile.setAttribute('aria-checked', String(Boolean(source && state.selected && sameSourceRef(source.ref, state.selected.ref))));
    }
    region.setAttribute('aria-checked', String(state.selected?.ref.kind === 'region'));
    go.disabled = !state.selected && !state.browserOnly;
  };

  const record = () => {
    if (closed) return;
    const picked = state.browserOnly ? { ref: { kind: 'tab' } as FluidSourceRef, label: 'Shared screen' } : state.selected;
    if (!picked) return;
    const choice: FluidChoice = {
      ...defaultFluidChoice(picked, null),
      micDeviceId: state.micDeviceId,
      cursor: state.cursor,
      systemSound: showSystemSound && state.systemSound,
      quality: state.quality,
    };
    close();
    options.onRecord(choice);
  };

  const paintTiles = () => {
    sources.replaceChildren();
    const list = listFor(state.tab);
    if (!list.length) {
      sources.append(el('p', 'fluid-srcs__empty', state.tab === 'windows' ? 'No windows to record.' : state.tab === 'minnow' ? 'Open a preview to record it.' : 'No screens found.'));
    }
    list.forEach((source, index) => {
      const tile = el('button', 'fluid-src');
      tile.type = 'button';
      tile.dataset.index = String(index);
      tile.setAttribute('role', 'radio');
      const th = el('span', 'fluid-src__th');
      if (source.thumbnailDataUrl) {
        const img = el('img');
        img.alt = '';
        img.src = source.thumbnailDataUrl;
        th.append(img);
      }
      const label = el('span', 'fluid-src__lbl');
      label.append(el('b', undefined, source.label));
      if (source.detail) label.append(el('span', undefined, source.detail));
      tile.append(th, label);
      tile.addEventListener('click', () => { state.selected = source; paintSelection(); });
      tile.addEventListener('dblclick', () => { state.selected = source; record(); });
      sources.append(tile);
    });
    for (const button of tabs.querySelectorAll<HTMLButtonElement>('button')) {
      button.setAttribute('aria-selected', String(button.dataset.tab === state.tab));
      button.tabIndex = button.dataset.tab === state.tab ? 0 : -1;
    }
    paintSelection();
  };

  for (const tab of Object.keys(TAB_LABELS) as TabId[]) {
    const button = el('button', undefined, TAB_LABELS[tab]);
    button.type = 'button';
    button.dataset.tab = tab;
    button.setAttribute('role', 'tab');
    button.addEventListener('click', () => { state.tab = tab; paintTiles(); });
    tabs.append(button);
  }
  tabs.addEventListener('keydown', (event) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    const order = Object.keys(TAB_LABELS) as TabId[];
    const next = order[(order.indexOf(state.tab) + (event.key === 'ArrowRight' ? 1 : order.length - 1)) % order.length]!;
    state.tab = next;
    paintTiles();
    tabs.querySelector<HTMLButtonElement>(`button[data-tab="${next}"]`)?.focus();
    event.preventDefault();
  });

  region.addEventListener('click', async () => {
    if (!options.bridge) return;
    const picked = await options.bridge.pickRegion().catch(() => null);
    if (closed || !picked) return;
    state.selected = { ref: picked, label: regionLabel(picked.rect) };
    paintSelection();
    go.focus();
  });

  const refreshThumbs = async () => {
    thumbTimer = null;
    if (closed || !options.bridge) return;
    const list = listFor(state.tab);
    const tiles = [...sources.querySelectorAll<HTMLElement>('.fluid-src')];
    for (const tile of tiles) {
      if (closed) return;
      const source = list[Number(tile.dataset.index)];
      if (!source) continue;
      const url = await options.bridge.thumbnail(source.ref, { width: 320, height: 200 }).catch(() => null);
      if (!url || closed || !tile.isConnected) continue;
      const th = tile.querySelector('.fluid-src__th');
      let img = th?.querySelector('img');
      if (!img && th) { img = el('img'); img.alt = ''; th.append(img); }
      if (img) img.src = url;
    }
    if (!closed) thumbTimer = setTimeout(() => { void refreshThumbs(); }, THUMB_REFRESH_MS);
  };

  // ── Microphone ──
  const stopMeter = () => {
    meterSeq++;
    if (!meter) return;
    cancelAnimationFrame(meter.frame);
    for (const track of meter.stream.getTracks()) track.stop();
    void meter.context.close().catch(() => {});
    meter = null;
    for (const bar of meterEl.children) bar.classList.remove('is-on');
  };

  const startMeter = async () => {
    stopMeter();
    const seq = meterSeq;
    meterEl.hidden = state.micDeviceId === null;
    delete meterEl.dataset.blocked;
    if (state.micDeviceId === null || typeof navigator.mediaDevices?.getUserMedia !== 'function') return;
    const AudioCtor = typeof AudioContext === 'function' ? AudioContext : null;
    if (!AudioCtor) return;
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: state.micDeviceId ? { deviceId: { exact: state.micDeviceId } } : true,
      });
    } catch {
      if (seq === meterSeq) { meterEl.dataset.blocked = 'true'; micRow.title = 'Microphone unavailable'; }
      return;
    }
    if (seq !== meterSeq || closed) { for (const track of stream.getTracks()) track.stop(); return; }
    void fillMics();
    const context = new AudioCtor();
    const analyser = context.createAnalyser();
    analyser.fftSize = 512;
    context.createMediaStreamSource(stream).connect(analyser);
    const data = new Uint8Array(analyser.fftSize);
    let last = 0;
    const bars = [...meterEl.children];
    const tick = (now: number) => {
      if (!meter || seq !== meterSeq) return;
      meter.frame = requestAnimationFrame(tick);
      if (now - last < 33) return;
      last = now;
      analyser.getByteTimeDomainData(data);
      let sum = 0;
      for (const value of data) { const centered = (value - 128) / 128; sum += centered * centered; }
      const lit = Math.round(Math.min(1, Math.sqrt(sum / data.length) * 4) * METER_BARS);
      bars.forEach((bar, index) => bar.classList.toggle('is-on', index < lit));
    };
    meter = { stream, context, frame: requestAnimationFrame(tick) };
  };

  const fillMics = async () => {
    let devices: MediaDeviceInfo[] = [];
    try { devices = (await navigator.mediaDevices?.enumerateDevices?.()) ?? []; } catch { /* no devices */ }
    if (closed) return;
    const mics = devices.filter((device) => device.kind === 'audioinput' && device.deviceId && device.deviceId !== 'default' && device.deviceId !== 'communications');
    const options: { value: string; label: string }[] = [{ value: '', label: 'Default microphone' }];
    mics.forEach((device, index) => options.push({ value: device.deviceId, label: device.label || `Microphone ${index + 1}` }));
    if (state.micDeviceId && !mics.some((device) => device.deviceId === state.micDeviceId)) {
      options.push({ value: state.micDeviceId, label: 'Saved microphone' });
    }
    options.push({ value: NO_MIC, label: 'No microphone' });
    micSelect.replaceChildren(...options.map(({ value, label }) => {
      const option = el('option', undefined, label);
      option.value = value;
      return option;
    }));
    micSelect.value = state.micDeviceId === null ? NO_MIC : state.micDeviceId;
  };
  micSelect.addEventListener('change', () => {
    state.micDeviceId = micSelect.value === NO_MIC ? null : micSelect.value;
    void startMeter();
  });

  // ── Open / close ──
  const onPointerDown = (event: PointerEvent) => {
    const target = event.target as Node | null;
    if (target && (root.contains(target) || options.anchor.contains(target))) return;
    close();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      options.anchor.focus();
    } else if (event.key === 'Enter' && event.target === root) {
      event.preventDefault();
      record();
    }
  };
  const place = () => {
    const rect = options.anchor.getBoundingClientRect();
    const width = Math.min(396, window.innerWidth - 24);
    const left = Math.max(12, Math.min(rect.right - width, window.innerWidth - width - 12));
    root.style.width = `${width}px`;
    root.style.left = `${left}px`;
    root.style.bottom = `${Math.max(12, window.innerHeight - rect.top + 8)}px`;
  };

  function close(): void {
    if (closed) return;
    closed = true;
    stopMeter();
    if (thumbTimer) clearTimeout(thumbTimer);
    document.removeEventListener('pointerdown', onPointerDown, true);
    window.removeEventListener('resize', place);
    unmarkPreviewOccluder(root);
    root.remove();
    options.anchor.setAttribute('aria-expanded', 'false');
    options.onClose();
  }

  go.addEventListener('click', record);
  root.addEventListener('keydown', onKeyDown);
  document.body.append(root);
  markPreviewOccluder(root, 'menu');
  options.anchor.setAttribute('aria-expanded', 'true');
  place();
  window.addEventListener('resize', place);
  document.addEventListener('pointerdown', onPointerDown, true);
  paintTiles();
  void fillMics();
  void startMeter();

  void options.listSources().then((list) => {
    if (closed) return;
    sources.removeAttribute('aria-busy');
    if (!list) {
      state.browserOnly = true;
      tabs.hidden = true;
      sources.hidden = true;
      region.hidden = true;
      browserNote.hidden = false;
      paintSelection();
      go.focus();
      return;
    }
    state.list = list;
    region.hidden = !options.bridge;
    if (list.screenPermission !== 'granted' && list.screenPermission !== 'unknown') {
      permission.hidden = false;
      permission.replaceChildren(el('span', undefined, 'Minnow needs screen recording permission.'));
      const open = el('button', 'fluid-link', 'Open Settings');
      open.type = 'button';
      open.addEventListener('click', () => { void options.bridge?.openScreenPermissionSettings(); });
      permission.append(open);
    }
    const resolved = base ? resolveFluidSource(base, list) : null;
    if (resolved && resolved.source.kind !== 'tab') {
      state.selected = { ref: resolved.source, label: resolved.label, ...(resolved.detail ? { detail: resolved.detail } : {}) };
      state.tab = tabOf(resolved.source);
    } else {
      const first = list.minnow[0] ?? list.screens[0] ?? list.windows[0] ?? null;
      if (first) { state.selected = first; state.tab = tabOf(first.ref); }
    }
    paintTiles();
    (sources.querySelector<HTMLElement>('.fluid-src[aria-checked="true"]') ?? go).focus();
    thumbTimer = setTimeout(() => { void refreshThumbs(); }, THUMB_REFRESH_MS);
  }).catch(() => {
    if (closed) return;
    sources.removeAttribute('aria-busy');
    sources.replaceChildren(el('p', 'fluid-srcs__empty', 'Could not list sources.'));
  });

  root.focus();
  return { el: root, close };
}
