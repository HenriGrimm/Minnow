/**
 * Fluid's composer controller (lazy). One recording at a time across the app;
 * up to three stopped clips staged per chat. The engine owns media, frames and
 * uploads; this module owns what the composer shows and when.
 */

import '../../styles/fluid.css';
import type { MinnowFluidApi } from '../../electron';
import {
  FLUID_MAX_CLIPS_PER_MESSAGE,
  type FluidDetail,
  type FluidMessageRef,
  type FluidPlan,
  type FluidSegment,
} from '../../lib/fluid-storyboard.mjs';
import { isLanProviderBaseUrl } from '../../lib/lan-provider-host.mjs';
import { resolveEffectiveChatModelBinding } from '../../models/selection';
import { isLocalProvider } from '../../providers/provider-host';
import { getCachedProviderList } from '../../providers/store';
import { canSendImagesToModel } from '../../providers/vision-model';
import { findChatById, getActiveChat, sessionState } from '../../state/sessions';
import { scheduleContextUsageRefresh } from '../../ui/context-usage-ring';
import { handleComposerPrimaryAction, syncComposerFromStreamingState } from '../../ui/composer-send';
import { showToast } from '../../ui/toast';
import {
  FluidStartError,
  type FluidChoice,
  type FluidEngine,
  type FluidLiveSnapshot,
  type FluidPlanPreview,
  type FluidPlanRequest,
  type FluidRecordingSession,
  type FluidStagedClip,
} from '../types';
import { FLUID_BUTTON_ID, paintFluidButtonIdle } from './button';
import { createFluidCard, type FluidCardHandle, type FluidCardView } from './card';
import { readFluidChoice, readLastFluidChoice, saveFluidChoice } from './choice-store';
import {
  FLUID_STOP_ACCELERATOR,
  registerFluidComposerController,
  type FluidComposerController,
  type FluidLocalClipPreview,
} from './hooks';
import { openFluidPopover, type FluidPopoverHandle } from './popover';
import { missingSourceNote, resolveFluidSource } from './sources';
import { createFluidStrip, type FluidStripHandle } from './strip';

type LoadedEngine = FluidEngine & { release?: (clipId: string) => void };

export interface FluidControllerDeps {
  loadEngine: () => Promise<LoadedEngine>;
  activeChatId: () => string | null;
  /** A new chat must exist on the server before a clip can point at it. */
  prepareChat: (chatId: string) => Promise<void>;
  vision: (chatId: string) => boolean;
  destination: (chatId: string) => { local: boolean; label: string } | null;
  toast: (message: string) => void;
  /** Staged clips or recording state changed: repaint Send and the ring. */
  composerChanged: () => void;
  /** Run the composer's primary action (send or steer). */
  submit: () => void;
  bridge: () => MinnowFluidApi | undefined;
  reducedMotion: () => boolean;
  openModelPicker: () => void;
}

const LOCAL_DESTINATION = { local: true, label: 'Stays on this machine' };

const defaultDeps: FluidControllerDeps = {
  loadEngine: () => import('../engine/index').then((m) => m.createFluidEngine({ stopAccelerator: () => FLUID_STOP_ACCELERATOR })),
  activeChatId: () => (sessionState ? getActiveChat().id : null),
  prepareChat: async (chatId) => {
    const chat = findChatById(chatId);
    if (!chat) return;
    const { prepareServerChat } = await import('../../chat/server-chat');
    await prepareServerChat(chat);
  },
  vision: (chatId) => {
    const chat = findChatById(chatId);
    if (!chat) return true;
    const { selectValue } = resolveEffectiveChatModelBinding(chat);
    return canSendImagesToModel(selectValue || chat.modelId);
  },
  destination: (chatId) => {
    const chat = findChatById(chatId);
    const list = getCachedProviderList();
    if (!chat || !list) return null;
    const id = resolveEffectiveChatModelBinding(chat).providerId || chat.providerId?.trim() || list.activeProviderId;
    const provider = list.providers.find((row) => row.id === id);
    if (!provider) return id === 'lm-studio-local' ? LOCAL_DESTINATION : null;
    if (isLocalProvider(provider)) return LOCAL_DESTINATION;
    if (isLanProviderBaseUrl(provider.baseUrl)) return { local: true, label: 'Stays on your network' };
    return { local: false, label: `Goes to ${provider.label}` };
  },
  toast: (message) => showToast(message, 'error'),
  composerChanged: () => {
    syncComposerFromStreamingState();
    scheduleContextUsageRefresh();
  },
  submit: () => handleComposerPrimaryAction(),
  bridge: () => (typeof window === 'undefined' ? undefined : window.minnow?.fluid),
  reducedMotion: () => typeof window !== 'undefined' && typeof window.matchMedia === 'function' &&
    window.matchMedia('(prefers-reduced-motion: reduce)').matches,
  openModelPicker: () => {
    const trigger = document.querySelector<HTMLElement>('#codeComposerModelAnchor button, #codeComposerModelAnchor [role="button"]');
    trigger?.focus();
    trigger?.click();
  },
};

let deps: FluidControllerDeps = defaultDeps;

// ── State ───────────────────────────────────────────────────────────────────

interface Recording {
  chatId: string;
  choice: FluidChoice;
  phase: 'starting' | 'recording' | 'paused' | 'stopping';
  session: FluidRecordingSession | null;
  snapshot: FluidLiveSnapshot | null;
  strip: FluidStripHandle | null;
  cancelled: boolean;
  sendAfterStop: boolean;
  disposers: (() => void)[];
}

interface StagedEntry {
  chatId: string;
  clip: FluidStagedClip;
  choice: FluidChoice;
  quality: FluidDetail;
  removed: { keyframes: number[]; motion: number[] };
  segments: FluidSegment[];
  segmentsEdited: boolean;
  vision: boolean;
  plan: FluidPlan;
  displayPlan: FluidPlan;
  preview: FluidPlanPreview | null;
  previewSeq: number;
  destination: { local: boolean; label: string } | null;
  frozen: { key: string; storyboard: string } | null;
  status: 'idle' | 'freezing' | 'error';
  error: string | null;
  card: FluidCardHandle;
  disposers: (() => void)[];
  gone: boolean;
}

let engine: LoadedEngine | null = null;
let enginePromise: Promise<LoadedEngine> | null = null;
let recording: Recording | null = null;
let popover: { chatId: string; handle: FluidPopoverHandle } | null = null;
const stagedByChat = new Map<string, StagedEntry[]>();
/** Previews of clips just sent, kept while their object URLs live (30 s). */
const sentPreviews = new Map<string, FluidLocalClipPreview>();
let escapeBound = false;

function loadEngine(): Promise<LoadedEngine> {
  if (engine) return Promise.resolve(engine);
  enginePromise ??= deps.loadEngine().then((loaded) => { engine = loaded; return loaded; }, (error: unknown) => {
    enginePromise = null;
    throw error;
  });
  return enginePromise;
}

function staged(chatId: string | null): StagedEntry[] {
  return chatId ? stagedByChat.get(chatId) ?? [] : [];
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ── Composer paint ──────────────────────────────────────────────────────────

function trayHost(): HTMLElement | null {
  const composer = document.getElementById('msgInput')?.closest('.input-bar-composer');
  if (!composer) return null;
  let tray = composer.querySelector<HTMLElement>(':scope > .fluid-tray');
  if (!tray) {
    tray = document.createElement('div');
    tray.className = 'fluid-tray';
    tray.hidden = true;
    const row = composer.querySelector(':scope > .input-row');
    if (row) row.before(tray);
    else composer.prepend(tray);
  }
  return tray;
}

function renderTray(): void {
  const tray = trayHost();
  if (!tray) return;
  const chatId = deps.activeChatId();
  const children: HTMLElement[] = [];
  if (recording?.strip && recording.chatId === chatId) children.push(recording.strip.el);
  for (const entry of staged(chatId)) children.push(entry.card.el);
  const current = [...tray.children];
  if (current.length !== children.length || current.some((node, index) => node !== children[index])) {
    tray.replaceChildren(...children);
  }
  tray.hidden = children.length === 0;
}

function paintButton(): void {
  const button = document.getElementById(FLUID_BUTTON_ID);
  if (!(button instanceof HTMLButtonElement)) return;
  const chatId = deps.activeChatId();
  const here = recording && recording.chatId === chatId ? recording : null;
  button.toggleAttribute('data-elsewhere', Boolean(recording && !here));
  button.setAttribute('aria-expanded', String(Boolean(popover)));
  if (!here) {
    paintFluidButtonIdle(button, chatId);
    return;
  }
  button.dataset.state = here.phase === 'paused' ? 'paused' : 'recording';
  const snapshot = here.snapshot;
  const progress = snapshot && snapshot.maxMs > 0 ? Math.min(1, snapshot.elapsedMs / snapshot.maxMs) : 0;
  button.style.setProperty('--fluid-progress', progress.toFixed(4));
  button.toggleAttribute('data-ending', Boolean(snapshot && snapshot.maxMs - snapshot.elapsedMs <= 15_000));
  button.setAttribute('aria-label', 'Stop recording and review');
  button.title = 'Stop and review (Esc)';
}

/** While recording, Send stops and sends and the mic stays out of the way. */
function paintComposerControls(): void {
  const chatId = deps.activeChatId();
  const here = Boolean(recording && recording.chatId === chatId && recording.phase !== 'starting');
  const send = document.getElementById('sendBtn');
  if (send instanceof HTMLButtonElement && here) {
    send.dataset.fluid = 'recording';
    send.disabled = false;
    send.setAttribute('aria-label', 'Stop and send');
    send.title = 'Stop and send (Enter)';
  } else if (send && send.dataset.fluid) {
    delete send.dataset.fluid;
  }
  const mic = document.getElementById('btnComposerMic');
  if (mic instanceof HTMLButtonElement) {
    if (recording && recording.chatId === chatId) {
      if (!mic.disabled) { mic.disabled = true; mic.dataset.fluidDisabled = 'true'; }
    } else if (mic.dataset.fluidDisabled) {
      mic.disabled = false;
      delete mic.dataset.fluidDisabled;
    }
  }
}

function sync(): void {
  const chatId = deps.activeChatId();
  for (const entry of staged(chatId)) {
    const vision = deps.vision(entry.chatId);
    const destination = deps.destination(entry.chatId);
    const visionChanged = vision !== entry.vision;
    if (!visionChanged && destination?.label === entry.destination?.label) continue;
    entry.destination = destination;
    if (visionChanged) {
      entry.vision = vision;
      replan(entry);
      void refreshPreview(entry);
    }
    updateCard(entry);
  }
  renderTray();
  paintButton();
  paintComposerControls();
}

// ── Staged clips ────────────────────────────────────────────────────────────

type PlanInputs = Pick<StagedEntry, 'quality' | 'vision' | 'removed' | 'segments'>;

function request(entry: PlanInputs, vision = entry.vision): FluidPlanRequest {
  return {
    quality: entry.quality,
    vision,
    removed: { keyframes: [...entry.removed.keyframes], motion: [...entry.removed.motion] },
    segments: entry.segments.map((segment) => ({ ...segment })),
  };
}

/** The plan that is sent, and the one the film shows (with pixels even for a text-only model). */
function plansFor(loaded: LoadedEngine, clip: FluidStagedClip, inputs: PlanInputs): { plan: FluidPlan; displayPlan: FluidPlan } {
  const plan = loaded.plan(clip, request(inputs));
  return { plan, displayPlan: inputs.vision ? plan : loaded.plan(clip, request(inputs, true)) };
}

function replan(entry: StagedEntry): void {
  if (!engine) return;
  Object.assign(entry, plansFor(engine, entry.clip, entry));
}

function viewOf(entry: Omit<StagedEntry, 'card'>): FluidCardView {
  return {
    clipId: entry.clip.clipId,
    label: entry.clip.source.label || entry.choice.label,
    ...(entry.clip.source.detail ? { detail: entry.clip.source.detail } : {}),
    durationMs: entry.clip.durationMs,
    quality: entry.quality,
    vision: entry.vision,
    plan: entry.plan,
    displayPlan: entry.displayPlan,
    preview: entry.preview,
    segments: entry.segments,
    transcriptSource: entry.clip.transcriptSource,
    videoUrl: entry.clip.videoUrl,
    destination: entry.destination,
    status: entry.status,
    error: entry.error,
  };
}

function updateCard(entry: StagedEntry): void {
  if (!entry.gone) entry.card.update(viewOf(entry));
}

async function refreshPreview(entry: StagedEntry): Promise<void> {
  if (!engine) return;
  const seq = ++entry.previewSeq;
  try {
    const preview = await engine.preview(entry.clip, entry.displayPlan);
    if (seq !== entry.previewSeq || entry.gone) return;
    entry.preview = preview;
    updateCard(entry);
  } catch {
    // Keep the tiles already drawn; the plan and estimate are still right.
  }
}

/** A card edit: re-plan at once and drop any storyboard frozen for the old plan. */
function edited(entry: StagedEntry): void {
  if (entry.status === 'freezing') return;
  entry.status = 'idle';
  entry.error = null;
  replan(entry);
  updateCard(entry);
  void refreshPreview(entry);
  deps.composerChanged();
}

/** What the optimistic bubble draws: the card's own tiles, in time order. */
function previewOf(entry: StagedEntry): FluidLocalClipPreview {
  const tiles: { t: number; url: string }[] = [];
  entry.displayPlan.keyframes.forEach((frame, index) => {
    const url = entry.preview?.keyframes[index];
    if (url) tiles.push({ t: frame.t, url });
  });
  entry.displayPlan.motion.forEach((span, index) => {
    const url = entry.preview?.motion[index];
    if (url) tiles.push({ t: span.from, url });
  });
  return {
    label: entry.clip.source.label || entry.choice.label,
    durationMs: entry.clip.durationMs,
    tiles: tiles.sort((a, b) => a.t - b.t).map((tile) => tile.url),
    transcript: entry.segments.map((segment) => segment.text.trim()).filter(Boolean).join(' '),
    videoUrl: entry.clip.videoUrl,
  };
}

function removeEntry(entry: StagedEntry, { discard }: { discard: boolean }): void {
  const list = stagedByChat.get(entry.chatId);
  if (!list) return;
  const index = list.indexOf(entry);
  if (index === -1) return;
  list.splice(index, 1);
  if (!list.length) stagedByChat.delete(entry.chatId);
  entry.gone = true;
  for (const dispose of entry.disposers.splice(0)) dispose();
  entry.card.el.remove();
  if (discard) void engine?.discard(entry.clip.clipId).catch(() => {});
  // The optimistic bubble may still show these tiles until the server row lands.
  else {
    setTimeout(() => {
      sentPreviews.delete(entry.clip.clipId);
      engine?.release?.(entry.clip.clipId);
    }, 30_000);
  }
}

function createEntry(loaded: LoadedEngine, chatId: string, clip: FluidStagedClip, choice: FluidChoice): StagedEntry {
  const inputs: PlanInputs = {
    quality: choice.quality,
    vision: deps.vision(chatId),
    removed: { keyframes: [], motion: [] },
    segments: clip.segments.map((segment) => ({ ...segment })),
  };
  // The card's callbacks reach the entry through this binding once it exists.
  let self: StagedEntry | null = null;
  const withEntry = (action: (entry: StagedEntry) => void) => () => { if (self && !self.gone) action(self); };
  const parts = {
    chatId,
    clip,
    choice,
    ...inputs,
    ...plansFor(loaded, clip, inputs),
    segmentsEdited: false,
    preview: null,
    previewSeq: 0,
    destination: deps.destination(chatId),
    frozen: null,
    status: 'idle' as const,
    error: null,
    disposers: [] as (() => void)[],
    gone: false,
  };
  const card = createFluidCard(viewOf(parts), {
    onRemove: withEntry((entry) => {
      removeEntry(entry, { discard: true });
      renderTray();
      deps.composerChanged();
    }),
    onRemoveKeyframe: (t) => withEntry((entry) => { entry.removed.keyframes.push(t); edited(entry); })(),
    onRemoveMotion: (from) => withEntry((entry) => { entry.removed.motion.push(from); edited(entry); })(),
    onQuality: (quality) => withEntry((entry) => {
      entry.quality = quality;
      const remembered = readFluidChoice(chatId);
      if (remembered) saveFluidChoice(chatId, { ...remembered, quality });
      edited(entry);
    })(),
    onEditSegment: (index, text) => withEntry((entry) => {
      const segment = entry.segments[index];
      if (!segment) return;
      entry.segments[index] = { from: segment.from, to: segment.to, text };
      entry.segmentsEdited = true;
      edited(entry);
    })(),
    onChangeSource: () => { void openPopover(chatId); },
    onSwitchModel: () => deps.openModelPicker(),
  });
  const entry: StagedEntry = { ...parts, card };
  self = entry;
  entry.disposers.push(clip.onSegmentsRefined((segments) => {
    if (entry.segmentsEdited || entry.gone) return;
    entry.segments = segments.map((segment) => ({ ...segment }));
    edited(entry);
  }));
  return entry;
}

// ── View transition: pips become the filmstrip ───────────────────────────────

type TransitionDocument = Document & { startViewTransition?: (update: () => void) => { finished: Promise<void> } };

function morph(update: () => void, pips: { t: number; el: HTMLElement }[], entry: StagedEntry): void {
  const doc = document as TransitionDocument;
  if (typeof doc.startViewTransition !== 'function' || deps.reducedMotion() || !pips.length) {
    update();
    return;
  }
  const times = entry.displayPlan.keyframes.map((frame) => frame.t);
  const used = new Set<HTMLElement>();
  times.forEach((t, index) => {
    const pip = pips.filter((candidate) => !used.has(candidate.el))
      .reduce<{ t: number; el: HTMLElement } | null>((best, candidate) =>
        !best || Math.abs(candidate.t - t) < Math.abs(best.t - t) ? candidate : best, null);
    if (!pip) return;
    used.add(pip.el);
    pip.el.style.setProperty('view-transition-name', `fluid-f-${index}`);
  });
  let named: HTMLElement[] = [];
  try {
    const transition = doc.startViewTransition(() => {
      update();
      named = entry.card.tiles().filter((tile) => times.includes(tile.t)).map((tile) => {
        tile.el.style.setProperty('view-transition-name', `fluid-f-${times.indexOf(tile.t)}`);
        return tile.el;
      });
    });
    void transition.finished.finally(() => {
      for (const node of named) node.style.removeProperty('view-transition-name');
    });
  } catch {
    update();
  }
}

// ── Recording ───────────────────────────────────────────────────────────────

function finishRecording(rec: Recording): void {
  for (const dispose of rec.disposers.splice(0)) dispose();
  rec.strip?.destroy();
  if (recording === rec) recording = null;
}

async function stopRecording(chatId: string, sendAfter: boolean): Promise<void> {
  const rec = recording;
  if (!rec || rec.chatId !== chatId) return;
  if (rec.phase === 'starting') { rec.cancelled = true; return; }
  rec.sendAfterStop ||= sendAfter;
  if (rec.phase === 'stopping' || !rec.session) return;
  rec.phase = 'stopping';
  rec.strip?.setProcessing(true);
  paintButton();
  let clip: FluidStagedClip;
  try {
    clip = await rec.session.stop();
  } catch (error) {
    finishRecording(rec);
    sync();
    deps.composerChanged();
    deps.toast(`Could not stop the recording. ${message(error)}`);
    return;
  }
  const entry = createEntry(await loadEngine(), chatId, clip, rec.choice);
  // Give the first tiles a moment so the morph lands on pictures, not blanks.
  await Promise.race([refreshPreview(entry), delay(250)]);
  const pips = rec.strip?.pips() ?? [];
  const visible = deps.activeChatId() === chatId;
  const apply = () => {
    finishRecording(rec);
    const list = stagedByChat.get(chatId) ?? [];
    list.push(entry);
    stagedByChat.set(chatId, list);
    renderTray();
    paintButton();
    paintComposerControls();
  };
  if (visible) morph(apply, pips, entry);
  else apply();
  deps.composerChanged();
  if (rec.sendAfterStop && deps.activeChatId() === chatId) deps.submit();
}

async function discardRecording(chatId: string): Promise<void> {
  const rec = recording;
  if (!rec || rec.chatId !== chatId) return;
  if (rec.phase === 'starting') { rec.cancelled = true; return; }
  if (rec.phase === 'stopping' || !rec.session) return;
  rec.phase = 'stopping';
  try { await rec.session.discard(); } catch { /* the clip is gone either way */ }
  finishRecording(rec);
  sync();
  deps.composerChanged();
}

async function startWithChoice(chatId: string, initial: FluidChoice, fresh = false): Promise<void> {
  if (recording) return;
  const rec: Recording = {
    chatId,
    choice: initial,
    phase: 'starting',
    session: null,
    snapshot: null,
    strip: null,
    cancelled: false,
    sendAfterStop: false,
    disposers: [],
  };
  recording = rec;
  paintButton();
  let choice = initial;
  let session: FluidRecordingSession;
  try {
    const loaded = await loadEngine();
    if (!fresh && choice.source.kind !== 'tab') {
      const list = await loaded.listSources();
      if (list) {
        const resolved = resolveFluidSource(choice, list);
        if (!resolved) {
          finishRecording(rec);
          sync();
          void openPopover(chatId, missingSourceNote(choice));
          return;
        }
        choice = resolved;
        saveFluidChoice(chatId, choice);
      }
    }
    await deps.prepareChat(chatId);
    rec.choice = choice;
    session = await loaded.start(chatId, choice);
  } catch (error) {
    finishRecording(rec);
    sync();
    deps.composerChanged();
    if (error instanceof FluidStartError && (error.code === 'source-missing' || error.code === 'screen-permission')) {
      void openPopover(chatId, error.code === 'source-missing'
        ? missingSourceNote(choice)
        : 'Minnow needs screen recording permission. Open Settings, then record again.');
      return;
    }
    if (error instanceof FluidStartError && error.code === 'denied') return;
    deps.toast(`Could not start recording. ${message(error)}`);
    return;
  }
  if (rec.cancelled || recording !== rec) {
    await session.discard().catch(() => {});
    finishRecording(rec);
    sync();
    deps.composerChanged();
    return;
  }
  rec.session = session;
  rec.phase = 'recording';
  rec.strip = createFluidStrip({
    choice,
    stream: session.stream,
    reducedMotion: deps.reducedMotion(),
    onPause: () => session.pause(),
    onResume: () => session.resume(),
    onDiscard: () => { void discardRecording(chatId); },
    onStop: () => { void stopRecording(chatId, false); },
  });
  rec.disposers.push(session.subscribe((snapshot) => {
    if (recording !== rec) return;
    rec.snapshot = snapshot;
    if (rec.phase !== 'stopping') rec.phase = snapshot.state === 'paused' ? 'paused' : 'recording';
    rec.strip?.update(snapshot);
    paintButton();
    if (rec.phase === 'recording' && snapshot.maxMs > 0 && snapshot.elapsedMs >= snapshot.maxMs) {
      void stopRecording(chatId, false);
    }
  }));
  rec.disposers.push(session.onCommand((command) => {
    if (recording !== rec) return;
    if (command === 'stop') void stopRecording(chatId, false);
    else if (command === 'stop-send') void stopRecording(chatId, true);
    else if (command === 'pause') session.pause();
    else if (command === 'resume') session.resume();
    else if (command === 'discard') void discardRecording(chatId);
  }));
  sync();
  deps.composerChanged();
}

// ── Popover ─────────────────────────────────────────────────────────────────

async function openPopover(chatId: string, note?: string): Promise<void> {
  popover?.handle.close();
  const anchor = document.getElementById(FLUID_BUTTON_ID);
  if (!anchor) return;
  const handle = openFluidPopover({
    anchor,
    initial: readFluidChoice(chatId) ?? readLastFluidChoice(),
    ...(note ? { note } : {}),
    listSources: () => loadEngine().then((loaded) => loaded.listSources()),
    bridge: deps.bridge(),
    onRecord: (choice) => {
      saveFluidChoice(chatId, choice);
      if (deps.activeChatId() !== chatId) { paintButton(); return; }
      void startWithChoice(chatId, choice, true);
    },
    onClose: () => {
      if (popover?.handle === handle) popover = null;
      paintButton();
    },
  });
  popover = { chatId, handle };
  paintButton();
}

// ── Public ──────────────────────────────────────────────────────────────────

export interface FluidPressOptions {
  /** Right-click or Shift+click: change the source first. */
  reopen?: boolean;
  fromShortcut?: boolean;
}

/**
 * The button and the shortcut. First press in a chat opens the popover;
 * later presses record the remembered choice; a press while recording stops.
 */
export async function pressFluid(chatId: string, options: FluidPressOptions = {}): Promise<void> {
  bindEscape();
  if (popover) {
    const sameChat = popover.chatId === chatId;
    popover.handle.close();
    if (sameChat) return;
  }
  if (recording) {
    if (recording.chatId !== chatId) { deps.toast('Fluid is already recording in another chat.'); return; }
    if (!options.reopen) await stopRecording(chatId, false);
    return;
  }
  if (staged(chatId).length >= FLUID_MAX_CLIPS_PER_MESSAGE) {
    deps.toast(`A message can carry ${FLUID_MAX_CLIPS_PER_MESSAGE} recordings. Send or remove one first.`);
    return;
  }
  const choice = readFluidChoice(chatId);
  if (options.reopen || !choice) {
    await openPopover(chatId);
    return;
  }
  await startWithChoice(chatId, choice);
}

/** Esc in the composer stops into the card. It never discards. */
function bindEscape(): void {
  if (escapeBound || typeof document === 'undefined') return;
  escapeBound = true;
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
    const rec = recording;
    if (!rec || rec.chatId !== deps.activeChatId() || rec.phase === 'starting' || rec.phase === 'stopping') return;
    const target = event.target instanceof Element ? event.target : null;
    if (target && target !== document.body && !target.closest('.input-bar, .fluid-tray')) return;
    event.preventDefault();
    void stopRecording(rec.chatId, false);
  });
}

const controller: FluidComposerController = {
  isRecording: (chatId) => Boolean(recording && recording.chatId === chatId && recording.phase !== 'starting'),
  stagedCount: (chatId) => staged(chatId).length,
  stagedTokens: (chatId) => staged(chatId).reduce((sum, entry) => sum + entry.plan.estimate.total, 0),
  pendingRefs: (chatId) => staged(chatId).map((entry) => ({ clipId: entry.clip.clipId, storyboard: entry.frozen?.storyboard ?? '' })),
  async freezeForSend(chatId) {
    const entries = staged(chatId);
    if (!entries.length) return [];
    const loaded = await loadEngine();
    const vision = deps.vision(chatId);
    const refs: FluidMessageRef[] = [];
    for (const entry of entries) {
      if (entry.vision !== vision) { entry.vision = vision; replan(entry); }
      const req = request(entry);
      const key = JSON.stringify(req);
      if (entry.frozen?.key === key) {
        refs.push({ clipId: entry.clip.clipId, storyboard: entry.frozen.storyboard });
        continue;
      }
      entry.status = 'freezing';
      entry.error = null;
      updateCard(entry);
      try {
        const { storyboard } = await loaded.freeze(entry.clip, loaded.plan(entry.clip, req), req);
        entry.frozen = { key, storyboard };
        entry.status = 'idle';
        updateCard(entry);
        refs.push({ clipId: entry.clip.clipId, storyboard });
      } catch (error) {
        entry.status = 'error';
        entry.error = `Could not prepare this recording. ${message(error)}`;
        updateCard(entry);
        throw new Error(`Could not prepare the recording. ${message(error)}`);
      }
    }
    return refs;
  },
  markSent(chatId, clipIds) {
    for (const entry of [...staged(chatId)]) {
      if (!clipIds.includes(entry.clip.clipId)) continue;
      // The pending bubble can re-render before the server row (with its hash) lands.
      sentPreviews.set(entry.clip.clipId, previewOf(entry));
      removeEntry(entry, { discard: false });
    }
    renderTray();
    deps.composerChanged();
  },
  stopAndSend(chatId) {
    void stopRecording(chatId, true);
  },
  localPreview(clipId): FluidLocalClipPreview | null {
    for (const entries of stagedByChat.values()) {
      const entry = entries.find((row) => row.clip.clipId === clipId);
      if (entry) return previewOf(entry);
    }
    return sentPreviews.get(clipId) ?? null;
  },
  sync,
};

registerFluidComposerController(controller);

// ── Tests ───────────────────────────────────────────────────────────────────

export function setFluidControllerDepsForTests(overrides: Partial<FluidControllerDeps> | null): void {
  deps = overrides ? { ...defaultDeps, ...overrides } : defaultDeps;
  engine = null;
  enginePromise = null;
}

export function resetFluidControllerForTests(): void {
  popover?.handle.close();
  popover = null;
  if (recording) finishRecording(recording);
  recording = null;
  for (const entries of stagedByChat.values()) {
    for (const entry of entries) { entry.gone = true; for (const dispose of entry.disposers.splice(0)) dispose(); }
  }
  stagedByChat.clear();
  sentPreviews.clear();
}

export function fluidRecordingStateForTests(): { chatId: string; phase: Recording['phase'] } | null {
  return recording ? { chatId: recording.chatId, phase: recording.phase } : null;
}

export { stopRecording as stopFluidRecordingForTests };
